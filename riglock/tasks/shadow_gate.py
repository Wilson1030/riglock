"""0-Token Shadow Gate historical replay incubator and promotion gate.

Replays candidate rules or Failure Packs read-only against historical git
commits using ``git log`` and ``git show`` (never modifying the working tree).

Promotion from ``shadow`` to ``enforce`` requires empirical ``FP == 0%``
across at least one replayed commit, unless overridden by a valid signed
policy ticket.
"""

from __future__ import annotations

import subprocess
import time
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any

from riglock import dispatch
from riglock.policy.env import scrubbed_env
from riglock.tasks import failure_packs

SHADOW_SCHEMA = "riglock-shadow-replay-v1"
MAX_BLOB_BYTES = 512 * 1024


def _run_git(repo: Path, *args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["git", "-c", "diff.mnemonicPrefix=false", "-c", "diff.noprefix=false", *args],
        cwd=str(repo),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
        env=scrubbed_env(),
    )


def _list_commits(repo: Path, max_commits: int) -> list[str]:
    limit = max(1, int(max_commits))
    proc = _run_git(repo, "log", "--no-merges", f"-n{limit}", "--format=%H")
    if proc.returncode != 0:
        return []
    return [line.strip() for line in proc.stdout.splitlines() if line.strip()]


def _commit_files(repo: Path, commit_sha: str) -> list[str]:
    proc = _run_git(
        repo,
        "diff-tree",
        "--no-commit-id",
        "--name-only",
        "-r",
        "--root",
        "-z",
        "--diff-filter=AM",
        commit_sha,
    )
    if proc.returncode != 0:
        return []
    files = [entry.replace("\\", "/") for entry in proc.stdout.split("\x00") if entry]
    return sorted(set(files))


def _read_blob_text(repo: Path, commit_sha: str, rel_path: str) -> str | None:
    proc = subprocess.run(
        ["git", "show", f"{commit_sha}:{rel_path}"],
        cwd=str(repo),
        capture_output=True,
        check=False,
        env=scrubbed_env(),
    )
    if proc.returncode != 0 or len(proc.stdout) > MAX_BLOB_BYTES:
        return None
    if b"\x00" in proc.stdout:
        return None
    return proc.stdout.decode("utf-8", errors="replace").replace("\r\n", "\n")


def replay_rules(
    repo: str | Path,
    rules: Sequence[Mapping[str, Any]],
    *,
    rule_set_id: str = "custom",
    max_commits: int = 20,
    known_bad_commits: set[str] | frozenset[str] = frozenset(),
) -> dict[str, Any]:
    """Replay *rules* read-only over historical git commits and compute FP rate."""
    root = Path(repo).expanduser().resolve()
    commits = _list_commits(root, max_commits=max_commits)
    bad_set = {c.strip() for c in known_bad_commits if c.strip()}

    violations: list[dict[str, Any]] = []
    flagged_clean_commits: set[str] = set()
    flagged_bad_commits: set[str] = set()
    files_scanned = 0

    for sha in commits:
        commit_paths = _commit_files(root, sha)
        for rel_path in commit_paths:
            text = _read_blob_text(root, sha, rel_path)
            if text is None:
                continue
            files_scanned += 1
            hits = failure_packs.evaluate_rules_on_text(rules, rel_path, text)
            for hit in hits:
                entry = dict(hit)
                entry["commit"] = sha
                violations.append(entry)
                if sha in bad_set:
                    flagged_bad_commits.add(sha)
                else:
                    flagged_clean_commits.add(sha)

    commits_scanned = len(commits)
    false_positives = len(flagged_clean_commits)
    clean_total = sum(1 for sha in commits if sha not in bad_set)
    if commits_scanned == 0:
        fp_rate = 1.0
        promotable = False
        reason = "no_history"
    elif clean_total == 0:
        fp_rate = 0.0
        promotable = len(flagged_bad_commits) > 0
        reason = "ok" if promotable else "no_clean_commits"
    else:
        fp_rate = round(false_positives / clean_total, 6)
        promotable = fp_rate == 0.0
        reason = "ok" if promotable else "false_positives_detected"

    return {
        "schema": SHADOW_SCHEMA,
        "id": str(rule_set_id),
        "commits_scanned": commits_scanned,
        "clean_commits_evaluated": clean_total,
        "files_scanned": files_scanned,
        "true_positives": len(flagged_bad_commits),
        "false_positives": false_positives,
        "fp_rate": fp_rate,
        "promotable": promotable,
        "reason": reason,
        "violations": violations,
    }


def replay_pack(
    repo: str | Path,
    pack_id: str,
    *,
    max_commits: int = 20,
    known_bad_commits: set[str] | frozenset[str] = frozenset(),
) -> dict[str, Any]:
    """Replay a built-in Failure Pack read-only over historical git commits."""
    pack = failure_packs.get_pack(pack_id)
    report = replay_rules(
        repo,
        pack["rules"],
        rule_set_id=pack["pack_id"],
        max_commits=max_commits,
        known_bad_commits=known_bad_commits,
    )
    report["pack_id"] = pack["pack_id"]
    return report


def _verify_override_ticket(
    override_ticket: Mapping[str, Any] | None,
    *,
    target_id: str,
    key_file: Path | str | None,
    repo_root: Path | None,
) -> tuple[bool, str]:
    if not isinstance(override_ticket, Mapping):
        return False, "No signed override ticket provided."
    sig = override_ticket.get("hmac_sha256")
    if not isinstance(sig, str) or not sig.strip():
        return False, "Override ticket missing hmac_sha256 signature."
    if str(override_ticket.get("target_id") or "") != target_id:
        return False, f"Override ticket target_id does not match {target_id!r}."
    reason = str(override_ticket.get("reason") or "").strip()
    if not reason:
        return False, "Override ticket requires a non-empty reason."
    nonce = str(override_ticket.get("nonce") or "").strip()
    if not nonce:
        return False, "Override ticket requires a non-empty nonce."
    expires_at = override_ticket.get("expires_at")
    if isinstance(expires_at, (int, float)) and expires_at < time.time():
        return False, "Override ticket has expired."

    key_path = dispatch.resolve_hmac_key_file(key_file)
    unsigned = {k: v for k, v in override_ticket.items() if k != "hmac_sha256"}
    try:
        valid = dispatch.verify_record(unsigned, sig, key_file=key_path, repo_root=repo_root, kind="shadow_override")
    except dispatch.DispatchError as exc:
        return False, f"Override ticket HMAC verification failed: {exc}"
    if not valid:
        return False, "Override ticket HMAC signature invalid."
    return True, "signed_override"


def evaluate_promotion(
    replay_report: Mapping[str, Any],
    *,
    override_ticket: Mapping[str, Any] | None = None,
    key_file: Path | str | None = None,
    repo_root: Path | str | None = None,
) -> dict[str, Any]:
    """Fail-closed gate deciding if a shadow rule/pack may promote to ``enforce``."""
    target_id = str(replay_report.get("pack_id") or replay_report.get("id") or "")
    commits_scanned = int(replay_report.get("commits_scanned") or 0)
    raw_fp = replay_report.get("fp_rate")
    fp_rate = float(raw_fp) if raw_fp is not None else 1.0
    promotable = bool(replay_report.get("promotable"))

    if commits_scanned > 0 and fp_rate == 0.0 and promotable:
        return {
            "allowed": True,
            "mode": "enforce",
            "reason": "fp_rate_zero",
            "target_id": target_id,
            "fp_rate": fp_rate,
        }

    resolved_repo = Path(repo_root).expanduser().resolve() if repo_root is not None else None
    ok, ov_reason = _verify_override_ticket(
        override_ticket, target_id=target_id, key_file=key_file, repo_root=resolved_repo
    )
    if ok:
        return {
            "allowed": True,
            "mode": "enforce",
            "reason": ov_reason,
            "target_id": target_id,
            "fp_rate": fp_rate,
        }

    return {
        "allowed": False,
        "mode": "shadow",
        "reason": f"promotion_blocked: fp_rate={fp_rate}, commits_scanned={commits_scanned} ({ov_reason})",
        "target_id": target_id,
        "fp_rate": fp_rate,
    }


def enable_pack(
    repo: str | Path,
    pack_id: str,
    *,
    max_commits: int = 20,
    replay_report: Mapping[str, Any] | None = None,
    override_ticket: Mapping[str, Any] | None = None,
    key_file: Path | str | None = None,
) -> dict[str, Any]:
    """Promote *pack_id* to ``enforce`` only if Shadow Gate replay passes (FP == 0%)."""
    root = Path(repo).expanduser().resolve()
    pack = failure_packs.get_pack(pack_id)
    pid = pack["pack_id"]
    report = dict(replay_report) if replay_report is not None else replay_pack(root, pid, max_commits=max_commits)
    decision = evaluate_promotion(report, override_ticket=override_ticket, key_file=key_file, repo_root=root)
    if decision["allowed"]:
        state = failure_packs.load_pack_state(root)
        state[pid] = "enforce"
        failure_packs.save_pack_state(root, state)
    return {
        "pack_id": pid,
        "promoted": bool(decision["allowed"]),
        "mode": decision["mode"],
        "reason": decision["reason"],
        "replay": report,
    }
