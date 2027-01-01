"""Read-only staged gate snapshot command (`riglock snapshot`, schema `riglock-snapshot-v1`)."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import sqlite3
import subprocess
import time
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from riglock.events import _check_root, _verified
from riglock.harnesses import git_gate, tree_index
from riglock.policy import failure_packs
from riglock.policy.env import scrubbed_env
from riglock.storage.store import open_sqlite_zero_write
from riglock.tasks import claims

SNAPSHOT_SCHEMA = "riglock-snapshot-v1"
MAX_VIOLATIONS = 10
_LEDGER_SENTINELS = (
    "events.jsonl",
    "failures.jsonl",
    "head.mac",
    "events.lock",
    "events.key",
    "initialized",
)


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def exit_code_for_snapshot_status(status: str) -> int:
    """Exit-code contract: 0 = idle|pass, 1 = fail, 2 = stale|unavailable."""
    if status in ("idle", "pass"):
        return 0
    if status == "fail":
        return 1
    return 2


def _git_readonly(repo: Path, *args: str, timeout: float = 10.0) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["git", *args],
        cwd=str(repo),
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
        check=False,
        env=scrubbed_env(),
    )


def _read_head_state(repo: Path) -> tuple[str | None, bool, str | None]:
    """Return (head_sha, unborn_head, error_reason)."""
    top = _git_readonly(repo, "rev-parse", "--show-toplevel")
    if top.returncode != 0:
        detail = (top.stderr or top.stdout).strip() or "Not a git repository"
        return None, False, detail
    top_text = top.stdout.rstrip("\r\n")
    if not top_text:
        return None, False, "Unable to resolve git repository toplevel"
    top_resolved = Path(top_text).resolve()
    repo_resolved = repo.resolve()
    if os.path.normcase(str(top_resolved)) != os.path.normcase(str(repo_resolved)):
        return None, False, f"Requested path is not the git repository root (toplevel: {top_resolved})"
    head_proc = _git_readonly(repo, "rev-parse", "--verify", "HEAD")
    if head_proc.returncode == 0:
        sha = head_proc.stdout.strip()
        if sha:
            return sha, False, None
    sym = _git_readonly(repo, "symbolic-ref", "--quiet", "HEAD")
    if sym.returncode == 0 and sym.stdout.strip():
        return None, True, None
    err = (head_proc.stderr or head_proc.stdout).strip()
    if "needed a single revision" in err.lower() or "ambiguous argument 'head'" in err.lower():
        return None, True, None
    return None, False, err or "Unable to resolve HEAD"


def _read_policy_fingerprint(repo: Path) -> tuple[dict[str, Any], str, str, str | None]:
    """Read staged/worktree policy and pack state digest without writing anything."""
    _enforced, pack_digest = failure_packs.snapshot_pack_state(repo)
    if pack_digest == "unreadable":
        return {}, "", pack_digest, "Failure pack configuration (.riglock/packs.json) is unreadable or invalid JSON."
    try:
        policy = git_gate._staged_policy(repo)
    except (git_gate.GateError, OSError, subprocess.SubprocessError, ValueError) as exc:
        return {}, "", pack_digest, str(exc)
    raw_blob = json.dumps({"policy": policy, "pack_digest": pack_digest}, sort_keys=True, separators=(",", ":"))
    digest = hashlib.sha256(raw_blob.encode("utf-8")).hexdigest()
    return policy, digest, pack_digest, None


def _count_raw_staged_paths(raw_meta: str) -> int:
    """Count all staged paths from raw git diff metadata, including pure deletions."""
    if not raw_meta:
        return 0
    entries = raw_meta.split("\0")
    return sum(1 for meta, name in zip(entries[::2], entries[1::2]) if meta.strip() and name)


def _read_fingerprints(repo: Path) -> tuple[dict[str, Any] | None, str | None]:
    """Capture (head, unborn_head, index_generation, raw_diff, staged_fp, policy, policy_fp, pack_digest)."""
    try:
        head, unborn_head, head_err = _read_head_state(repo)
        if head_err is not None:
            return None, head_err
        gen = tree_index.index_generation(repo)
        diff_proc = _git_readonly(repo, *tree_index.DIFF_ARGS)
        if diff_proc.returncode != 0:
            detail = (diff_proc.stderr or diff_proc.stdout).strip() or "Failed to read staged git diff"
            return None, detail
        snapshot_text = diff_proc.stdout
        raw_meta, _, cached_diff = snapshot_text.partition("\0\0")
        staged_fp = hashlib.sha256(snapshot_text.encode("utf-8", "surrogateescape")).hexdigest()
        policy, policy_fp, pack_digest, policy_err = _read_policy_fingerprint(repo)
        if policy_err is not None:
            return None, policy_err
        return {
            "head": head,
            "unborn_head": unborn_head,
            "index_generation": gen,
            "raw_meta": raw_meta,
            "cached_diff": cached_diff,
            "staged_fingerprint": staged_fp,
            "policy": policy,
            "policy_fingerprint": policy_fp,
            "pack_digest": pack_digest,
        }, None
    except (OSError, subprocess.SubprocessError, git_gate.GateError, ValueError) as exc:
        return None, str(exc)


def _fingerprints_match(before: dict[str, Any], after: dict[str, Any]) -> bool:
    keys = ("head", "unborn_head", "index_generation", "staged_fingerprint", "policy_fingerprint")
    return all(before[k] == after[k] for k in keys)


def _format_violation(raw: dict[str, Any]) -> dict[str, Any]:
    item: dict[str, Any] = {
        "rule": str(raw.get("rule_id") or "CHECK_FAILED"),
    }
    raw_path = str(raw.get("file") or "").replace("\\", "/").strip()
    if raw_path and raw_path != "." and not raw_path.startswith("/") and ".." not in raw_path.split("/"):
        item["path"] = raw_path
    try:
        line_num = int(raw.get("line") or 0)
    except (TypeError, ValueError):
        line_num = 0
    if line_num > 0:
        item["line"] = line_num
    item["message"] = str(raw.get("reason") or raw.get("detail") or raw.get("fix_hint") or item["rule"])
    item["fix_hint"] = str(raw.get("fix_hint") or "")
    return item


@contextmanager
def _open_state_zero_write(db_path: Path, *, allowed_root: Path | None = None) -> Iterator[sqlite3.Connection]:
    """Open state.db (including live WAL frames) strictly in memory / immutable RO with zero writes."""
    with open_sqlite_zero_write(db_path, allowed_root=allowed_root) as conn:
        yield conn


def _collect_coordination_details(repo: Path) -> dict[str, Any]:
    """Read-only active scope_claims and queued land_queue counts with zero temp or sidecar writes."""
    observed_at = _utc_now()
    try:
        shared_root = claims._shared_repo_root(repo).resolve()
        riglock_dir = shared_root / ".riglock"
        if not riglock_dir.exists() and not riglock_dir.is_symlink():
            return {
                "observed_at": observed_at,
                "source_status": "missing",
                "active_claims": None,
                "queued_land": None,
                "error": None,
            }
        is_junction = bool(getattr(riglock_dir, "is_junction", lambda: False)())
        if riglock_dir.is_symlink() or is_junction:
            raise sqlite3.DatabaseError("Refusing symlink or junction .riglock directory.")
        riglock_resolved = riglock_dir.resolve()
        try:
            riglock_resolved.relative_to(shared_root)
        except ValueError as exc:
            raise sqlite3.DatabaseError(".riglock directory escapes shared repository root.") from exc
        if not riglock_resolved.is_dir():
            raise sqlite3.DatabaseError(".riglock path is not a directory.")
        db_path = riglock_dir / "state.db"
        if not db_path.exists() and not db_path.is_symlink():
            return {
                "observed_at": observed_at,
                "source_status": "missing",
                "active_claims": None,
                "queued_land": None,
                "error": None,
            }
        now_ts = time.time()
        with _open_state_zero_write(db_path, allowed_root=shared_root) as conn:
            tables = {
                str(row[0])
                for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
            }
            active_claims = 0
            queued_land = 0
            if "scope_claims" in tables:
                row = conn.execute(
                    "SELECT COUNT(*) FROM scope_claims WHERE status = 'active' AND expires_at > ?",
                    (now_ts,),
                ).fetchone()
                active_claims = int(row[0]) if row else 0
            if "land_queue" in tables:
                row = conn.execute(
                    "SELECT COUNT(*) FROM land_queue WHERE status = 'queued'",
                ).fetchone()
                queued_land = int(row[0]) if row else 0
        source_status = "ok" if (active_claims > 0 or queued_land > 0) else "empty"
        return {
            "observed_at": observed_at,
            "source_status": source_status,
            "active_claims": active_claims,
            "queued_land": queued_land,
            "error": None,
        }
    except (sqlite3.Error, OSError, subprocess.SubprocessError, ValueError) as exc:
        return {
            "observed_at": observed_at,
            "source_status": "error",
            "active_claims": None,
            "queued_land": None,
            "error": str(exc),
        }


def _collect_ledger_details(repo: Path) -> dict[str, Any]:
    """Single verified read of events ledger distinguishing missing/empty/ok/unverified/error."""
    observed_at = _utc_now()
    try:
        root = _check_root(repo)
        present = {name for name in _LEDGER_SENTINELS if (root / name).exists()}
        if not present:
            return {
                "observed_at": observed_at,
                "source_status": "missing",
                "ledger_verified": None,
                "event_count": 0,
                "error": None,
            }
        required = ("events.key", "events.jsonl", "failures.jsonl", "head.mac")
        if any(name in present for name in ("events.jsonl", "failures.jsonl", "head.mac")):
            missing = [name for name in required if name not in present]
            if missing:
                return {
                    "observed_at": observed_at,
                    "source_status": "unverified",
                    "ledger_verified": False,
                    "event_count": None,
                    "error": f"Missing required signed ledger component(s): {', '.join(missing)}.",
                }
        events, _rows, _prev = _verified(repo)
        count = len(events)
        return {
            "observed_at": observed_at,
            "source_status": "ok" if count > 0 else "empty",
            "ledger_verified": True,
            "event_count": count,
            "error": None,
        }
    except (ValueError, KeyError, TypeError, json.JSONDecodeError, FileNotFoundError) as exc:
        return {
            "observed_at": observed_at,
            "source_status": "unverified",
            "ledger_verified": False,
            "event_count": None,
            "error": str(exc),
        }
    except (OSError, sqlite3.Error) as exc:
        return {
            "observed_at": observed_at,
            "source_status": "error",
            "ledger_verified": False,
            "event_count": None,
            "error": str(exc),
        }


def _base_payload(
    repo_root: str,
    observed_at: str,
    *,
    head: str | None = None,
    unborn_head: bool = False,
    staged_fingerprint: str | None = None,
    policy_fingerprint: str | None = None,
    staged_files: int = 0,
    checked_files: int = 0,
    status: str = "unavailable",
    violations: list[dict[str, Any]] | None = None,
    unavailable_reason: str | None = None,
    include_details: bool = False,
    repo_path: Path | None = None,
) -> dict[str, Any]:
    formatted = [_format_violation(v) for v in (violations or [])]
    payload: dict[str, Any] = {
        "schema": SNAPSHOT_SCHEMA,
        "repo_root": repo_root,
        "observed_at": observed_at,
        "head": head,
        "unborn_head": unborn_head,
        "staged_fingerprint": staged_fingerprint,
        "policy_fingerprint": policy_fingerprint,
        "scope": "staged",
        "staged_files": staged_files,
        "checked_files": checked_files,
        "status": status,
        "violation_count": len(formatted),
        "violations": formatted[:MAX_VIOLATIONS],
        "remaining_violations": max(0, len(formatted) - MAX_VIOLATIONS),
        "unavailable_reason": unavailable_reason,
    }
    if include_details and repo_path is not None:
        payload["coordination"] = _collect_coordination_details(repo_path)
        payload["ledger"] = _collect_ledger_details(repo_path)
    return payload


def collect_snapshot(repo: str | Path, *, details: bool = False) -> dict[str, Any]:
    """Collect a strictly read-only staged snapshot with before/after fingerprint verification."""
    observed_at = _utc_now()
    try:
        repo_path = Path(repo).expanduser().resolve()
    except OSError as exc:
        return _base_payload(
            str(repo), observed_at, status="unavailable", unavailable_reason=str(exc)
        )
    repo_root = str(repo_path)
    if not repo_path.is_dir():
        return _base_payload(
            repo_root,
            observed_at,
            status="unavailable",
            unavailable_reason=f"Repository directory does not exist: {repo_root}",
            include_details=details,
            repo_path=repo_path,
        )

    before, before_err = _read_fingerprints(repo_path)
    if before is None:
        return _base_payload(
            repo_root,
            observed_at,
            status="unavailable",
            unavailable_reason=before_err or "Unable to read staged state",
            include_details=details,
            repo_path=repo_path,
        )

    raw_meta: str = before["raw_meta"]
    cached_diff: str = before["cached_diff"]
    policy: dict[str, Any] = before["policy"]

    if not raw_meta:
        # Must verify before/after fingerprints even on the empty-diff early-return path.
        after, after_err = _read_fingerprints(repo_path)
        if after is None:
            return _base_payload(
                repo_root,
                observed_at,
                head=before["head"],
                unborn_head=before["unborn_head"],
                staged_fingerprint=before["staged_fingerprint"],
                policy_fingerprint=before["policy_fingerprint"],
                status="unavailable",
                unavailable_reason=after_err or "Unable to verify staged state",
                include_details=details,
                repo_path=repo_path,
            )
        if not _fingerprints_match(before, after):
            return _base_payload(
                repo_root,
                observed_at,
                head=after["head"],
                unborn_head=after["unborn_head"],
                staged_fingerprint=after["staged_fingerprint"],
                policy_fingerprint=after["policy_fingerprint"],
                status="stale",
                unavailable_reason="Repository state changed during snapshot verification.",
                include_details=details,
                repo_path=repo_path,
            )
        return _base_payload(
            repo_root,
            observed_at,
            head=before["head"],
            unborn_head=before["unborn_head"],
            staged_fingerprint=before["staged_fingerprint"],
            policy_fingerprint=before["policy_fingerprint"],
            staged_files=0,
            checked_files=0,
            status="idle",
            unavailable_reason=None,
            include_details=details,
            repo_path=repo_path,
        )

    try:
        # Pure in-memory staged evaluation only: never materialize checkout-index temp directories.
        eval_res = git_gate.evaluate_staged_read_only(
            repo_path, raw_meta, cached_diff, policy, run_toolchain=False
        )
    except (git_gate.GateError, OSError, subprocess.SubprocessError, ValueError) as exc:
        return _base_payload(
            repo_root,
            observed_at,
            head=before["head"],
            unborn_head=before["unborn_head"],
            staged_fingerprint=before["staged_fingerprint"],
            policy_fingerprint=before["policy_fingerprint"],
            status="unavailable",
            unavailable_reason=str(exc),
            include_details=details,
            repo_path=repo_path,
        )

    after, after_err = _read_fingerprints(repo_path)
    staged_count = max(_count_raw_staged_paths(raw_meta), len(eval_res["staged_files"]))
    checked_count = len(eval_res["checked_files"])
    violations: list[dict[str, Any]] = eval_res["violations"]
    eval_pack_digest = str(eval_res.get("pack_digest") or "")

    if eval_pack_digest == "unreadable":
        return _base_payload(
            repo_root,
            observed_at,
            head=before["head"],
            unborn_head=before["unborn_head"],
            staged_fingerprint=before["staged_fingerprint"],
            policy_fingerprint=before["policy_fingerprint"],
            staged_files=staged_count,
            checked_files=checked_count,
            status="unavailable",
            unavailable_reason="Failure pack configuration (.riglock/packs.json) is unreadable or invalid JSON.",
            include_details=details,
            repo_path=repo_path,
        )

    if after is None:
        return _base_payload(
            repo_root,
            observed_at,
            head=before["head"],
            unborn_head=before["unborn_head"],
            staged_fingerprint=before["staged_fingerprint"],
            policy_fingerprint=before["policy_fingerprint"],
            staged_files=staged_count,
            checked_files=checked_count,
            status="unavailable",
            unavailable_reason=after_err or "Unable to verify staged state after evaluation.",
            include_details=details,
            repo_path=repo_path,
        )
    if (
        not _fingerprints_match(before, after)
        or eval_pack_digest != before.get("pack_digest")
        or eval_pack_digest != after.get("pack_digest")
    ):
        return _base_payload(
            repo_root,
            observed_at,
            head=after["head"],
            unborn_head=after["unborn_head"],
            staged_fingerprint=after["staged_fingerprint"],
            policy_fingerprint=after["policy_fingerprint"],
            staged_files=staged_count,
            checked_files=checked_count,
            status="stale",
            unavailable_reason="HEAD, staged index, or policy changed during snapshot evaluation.",
            include_details=details,
            repo_path=repo_path,
        )

    if violations:
        status = "fail"
        reason: str | None = None
    elif checked_count == 0:
        status = "unavailable"
        reason = (
            f"Non-empty staged diff ({staged_count} file(s)) has 0 applicable checks "
            "in scope 'staged'; not reported as pass."
        )
    else:
        status = "pass"
        reason = None

    return _base_payload(
        repo_root,
        observed_at,
        head=before["head"],
        unborn_head=before["unborn_head"],
        staged_fingerprint=before["staged_fingerprint"],
        policy_fingerprint=before["policy_fingerprint"],
        staged_files=staged_count,
        checked_files=checked_count,
        status=status,
        violations=violations,
        unavailable_reason=reason,
        include_details=details,
        repo_path=repo_path,
    )


def run_snapshot(args: argparse.Namespace) -> int:
    """Execute `riglock snapshot` and return exit code per contract."""
    payload = collect_snapshot(args.repo, details=bool(getattr(args, "details", False)))
    if getattr(args, "json", False):
        print(json.dumps(payload, indent=2, ensure_ascii=False))
    else:
        status = payload["status"].upper()
        head_label = "unborn" if payload["unborn_head"] else (payload["head"] or "unknown")[:12]
        print(
            f"RigLock snapshot: {status} | scope={payload['scope']} | "
            f"staged={payload['staged_files']} checked={payload['checked_files']} | "
            f"violations={payload['violation_count']} | head={head_label}"
        )
        if payload.get("unavailable_reason"):
            print(f"Reason: {payload['unavailable_reason']}")
        for v in payload["violations"]:
            loc = f"{v['path']}:{v['line']}" if "path" in v and "line" in v else v.get("path", "")
            prefix = f"[{v['rule']}] {loc} - " if loc else f"[{v['rule']}] "
            print(f"{prefix}{v['fix_hint'] or v['message']}")
    return exit_code_for_snapshot_status(str(payload["status"]))
