"""Read-only staged gate snapshot command (`riglock snapshot`, schema `riglock-snapshot-v1`)."""

from __future__ import annotations

import argparse
import hashlib
import json
import sqlite3
import struct
import subprocess
import time
from collections.abc import Iterator
from contextlib import closing, contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from riglock.events import _check_root, _verified
from riglock.harnesses import git_gate, tree_index
from riglock.policy import failure_packs
from riglock.policy.env import scrubbed_env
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


def _read_policy_fingerprint(repo: Path) -> tuple[dict[str, Any], str, str | None]:
    """Read staged/worktree policy and pack state digest without writing anything."""
    pack_digest = failure_packs.pack_state_digest(repo)
    try:
        policy = git_gate._staged_policy(repo)
    except git_gate.GateError as exc:
        return {}, "", str(exc)
    raw_blob = json.dumps({"policy": policy, "pack_digest": pack_digest}, sort_keys=True, separators=(",", ":"))
    digest = hashlib.sha256(raw_blob.encode("utf-8")).hexdigest()
    return policy, digest, None


def _read_fingerprints(repo: Path) -> tuple[dict[str, Any] | None, str | None]:
    """Capture (head, unborn_head, index_generation, raw_diff, staged_fp, policy, policy_fp)."""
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
    policy, policy_fp, policy_err = _read_policy_fingerprint(repo)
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
    }, None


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


def _wal_checksum(data: bytes, s0: int, s1: int, big_endian: bool) -> tuple[int, int]:
    fmt = ">II" if big_endian else "<II"
    for off in range(0, len(data), 8):
        x0, x1 = struct.unpack_from(fmt, data, off)
        s0 = (s0 + x0 + s1) & 0xFFFFFFFF
        s1 = (s1 + x1 + s0) & 0xFFFFFFFF
    return s0, s1


def _overlay_wal_bytes(db_bytes: bytearray, wal_bytes: bytes) -> None:
    """Apply committed SQLite WAL frames onto an in-memory DB buffer without disk writes."""
    if len(wal_bytes) < 32 or len(db_bytes) < 100:
        return
    magic, _fmt, page_size, _ckpt, salt1, salt2, ck0, ck1 = struct.unpack_from(">IIIIIIII", wal_bytes, 0)
    if magic not in (0x377F0682, 0x377F0683) or page_size < 512:
        return
    raw_db_pg = struct.unpack_from(">H", db_bytes, 16)[0]
    db_page_size = 65536 if raw_db_pg == 1 else raw_db_pg
    if db_page_size != page_size:
        return
    big_endian = magic == 0x377F0683
    s0, s1 = _wal_checksum(wal_bytes[:24], 0, 0, big_endian)
    if (s0, s1) != (ck0, ck1):
        return
    pending: dict[int, bytes] = {}
    committed: dict[int, bytes] = {}
    committed_pages = len(db_bytes) // page_size
    off = 32
    frame_len = 24 + page_size
    while off + frame_len <= len(wal_bytes):
        pgno, db_size, fs1, fs2, fck0, fck1 = struct.unpack_from(">IIIIII", wal_bytes, off)
        if (fs1, fs2) != (salt1, salt2):
            break
        s0, s1 = _wal_checksum(wal_bytes[off : off + 8], s0, s1, big_endian)
        page_data = wal_bytes[off + 24 : off + frame_len]
        s0, s1 = _wal_checksum(page_data, s0, s1, big_endian)
        if (s0, s1) != (fck0, fck1):
            break
        if pgno >= 1:
            pending[pgno] = page_data
        if db_size > 0:
            committed.update(pending)
            pending.clear()
            committed_pages = db_size
        off += frame_len
    if committed:
        needed = committed_pages * page_size
        if len(db_bytes) < needed:
            db_bytes.extend(b"\x00" * (needed - len(db_bytes)))
        elif len(db_bytes) > needed:
            del db_bytes[needed:]
        for pgno, page_data in committed.items():
            start = (pgno - 1) * page_size
            if start + page_size <= len(db_bytes):
                db_bytes[start : start + page_size] = page_data


@contextmanager
def _open_state_zero_write(db_path: Path) -> Iterator[sqlite3.Connection]:
    """Open state.db (including live WAL frames) strictly in memory / immutable RO with zero writes."""
    target = db_path.resolve()
    wal = target.with_name(target.name + "-wal")
    if not wal.exists():
        original = target.stat()
        with closing(sqlite3.connect(f"{target.as_uri()}?mode=ro&immutable=1", uri=True)) as conn:
            conn.row_factory = sqlite3.Row
            yield conn
            if wal.exists() or target.stat().st_mtime_ns != original.st_mtime_ns:
                raise sqlite3.DatabaseError("state changed during read")
        return

    db_before = target.stat()
    wal_before = wal.stat()
    db_bytes = bytearray(target.read_bytes())
    wal_bytes = wal.read_bytes()
    db_after = target.stat()
    wal_after = wal.stat()
    for old, new in ((db_before, db_after), (wal_before, wal_after)):
        if (old.st_ino, old.st_size, old.st_mtime_ns) != (new.st_ino, new.st_size, new.st_mtime_ns):
            raise sqlite3.DatabaseError("state changed during read")

    _overlay_wal_bytes(db_bytes, wal_bytes)
    if len(db_bytes) >= 100 and db_bytes[18] == 2 and db_bytes[19] == 2:
        db_bytes[18] = 1
        db_bytes[19] = 1
    with closing(sqlite3.connect(":memory:")) as conn:
        deserialize = getattr(conn, "deserialize", None)
        if deserialize is None:
            raise sqlite3.OperationalError("In-memory WAL read requires Python 3.11+")
        conn.row_factory = sqlite3.Row
        deserialize(bytes(db_bytes))
        yield conn


def _collect_coordination_details(repo: Path) -> dict[str, Any]:
    """Read-only active scope_claims and queued land_queue counts with zero temp or sidecar writes."""
    observed_at = _utc_now()
    try:
        shared_root = claims._shared_repo_root(repo)
        db_path = shared_root / ".riglock" / "state.db"
        if not db_path.is_file():
            return {
                "observed_at": observed_at,
                "source_status": "missing",
                "active_claims": None,
                "queued_land": None,
                "error": None,
            }
        now_ts = time.time()
        with _open_state_zero_write(db_path) as conn:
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
    except (sqlite3.Error, OSError, ValueError) as exc:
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
    staged_count = len(eval_res["staged_files"])
    checked_count = len(eval_res["checked_files"])
    violations: list[dict[str, Any]] = eval_res["violations"]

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
    if not _fingerprints_match(before, after):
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
