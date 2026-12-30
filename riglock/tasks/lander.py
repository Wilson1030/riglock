"""0-token deterministic single-writer merge queue (``riglock land``).

Workflow for each candidate branch/commit:
1. Validate candidate ref exists and collect changed paths against target branch.
2. Check active Scope Claims and ``symbol_graph`` semantic conflicts (fail-closed).
3. Run memory-only speculative merge via ``git merge-tree --write-tree <target> <candidate>``
   (zero working-tree mutation, zero pollution of ``main``).
4. Optionally run an incremental gate/proof callback.
5. On conflict or gate failure, bounce the candidate with a minimal counterexample
   packet (1-shot self-heal payload). On success, land cleanly or report ready-to-land
   in check/dry-run mode.
"""

from __future__ import annotations

import json
import secrets
import subprocess
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any

from riglock.policy.env import scrubbed_env
from riglock.storage.store import StateStore
import riglock.tasks.claims as claims_mod

LAND_QUEUE_TABLE = "land_queue"
LAND_SCHEMA = "riglock-land-v1"
BOUNCE_SCHEMA = "riglock-bounce-packet-v1"


class LandError(RuntimeError):
    """Structured error raised by the single-writer merge queue."""

    def __init__(self, code: str, message: str, **extra: Any) -> None:
        super().__init__(message)
        self.code = code
        self.extra = extra


def _db_path(repo: Path) -> Path:
    return repo / ".riglock" / "state.db"


def _ensure_table(store: StateStore) -> None:
    conn = store._connect()
    try:
        conn.execute(
            f"""
            CREATE TABLE IF NOT EXISTS {LAND_QUEUE_TABLE} (
                seq INTEGER PRIMARY KEY AUTOINCREMENT,
                entry_id TEXT UNIQUE NOT NULL,
                candidate_ref TEXT NOT NULL,
                target_branch TEXT NOT NULL,
                owner TEXT NOT NULL,
                issue_or_pr TEXT NOT NULL,
                status TEXT NOT NULL,
                result_json TEXT NOT NULL,
                enqueued_at REAL NOT NULL,
                updated_at REAL NOT NULL
            )
            """
        )
    finally:
        conn.close()


def _git(repo: Path, *args: str) -> subprocess.CompletedProcess[str]:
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


def _resolve_ref(repo: Path, ref: str) -> str | None:
    proc = _git(repo, "rev-parse", "--verify", "--quiet", ref)
    if proc.returncode != 0:
        return None
    sha = proc.stdout.strip()
    return sha if sha else None


def _changed_paths(repo: Path, target_sha: str, candidate_sha: str) -> list[str]:
    proc = _git(repo, "diff", "--name-only", f"{target_sha}...{candidate_sha}")
    if proc.returncode != 0:
        return []
    return sorted({line.strip().replace("\\", "/") for line in proc.stdout.splitlines() if line.strip()})


def _speculative_merge_tree(repo: Path, target_sha: str, candidate_sha: str) -> dict[str, Any]:
    """Run memory-only ``git merge-tree --write-tree`` without touching the working tree or refs."""
    proc = _git(repo, "merge-tree", "--write-tree", "--name-only", target_sha, candidate_sha)
    lines = [line.strip() for line in (proc.stdout or "").splitlines() if line.strip()]
    if proc.returncode == 0:
        tree_sha = lines[0] if lines else ""
        return {"ok": True, "tree_sha": tree_sha, "conflict_files": [], "detail": ""}
    # Extract conflict paths from merge-tree output.
    tree_sha = lines[0] if lines and len(lines[0]) >= 40 and all(c in "0123456789abcdef" for c in lines[0].lower()) else ""
    rest = lines[1:] if tree_sha else lines
    conflict_files = sorted(
        {
            line.replace("\\", "/")
            for line in rest
            if not line.startswith(("CONFLICT", "Auto-merging")) and line
        }
    )
    detail = "\n".join(lines[1:] if tree_sha else lines) or (proc.stderr or "").strip()
    return {
        "ok": False,
        "tree_sha": tree_sha,
        "conflict_files": conflict_files,
        "detail": detail,
    }


def _build_bounce_packet(
    *,
    candidate_ref: str,
    candidate_sha: str,
    target_branch: str,
    target_sha: str,
    reason: str,
    code: str,
    conflict_files: list[str] | None = None,
    claim_conflicts: list[dict[str, Any]] | None = None,
    gate_violations: list[Any] | None = None,
    next_action: str = "",
) -> dict[str, Any]:
    """Build a minimal 1-shot self-heal counterexample packet."""
    return {
        "schema": BOUNCE_SCHEMA,
        "code": code,
        "candidate_ref": candidate_ref,
        "candidate_sha": candidate_sha,
        "target_branch": target_branch,
        "target_sha": target_sha,
        "reason": reason,
        "conflict_files": list(conflict_files or []),
        "claim_conflicts": list(claim_conflicts or []),
        "gate_violations": list(gate_violations or []),
        "next_action": next_action,
    }


def check_candidate(
    repo: str | Path,
    candidate_ref: str,
    *,
    target_branch: str = "main",
    owner: str = "",
    issue_or_pr: str = "",
    check_claims: bool = True,
    check_semantic: bool = True,
    gate_fn: Callable[[Path, str, str, list[str]], dict[str, Any]] | None = None,
    now: float | None = None,
    db_path: Path | None = None,
) -> dict[str, Any]:
    """Read-only speculative merge check (never modifies branches or working tree)."""
    repo_path = Path(repo).expanduser().resolve()
    target_sha = _resolve_ref(repo_path, target_branch)
    if target_sha is None:
        return {
            "schema": LAND_SCHEMA,
            "status": "error",
            "code": "TARGET_REF_NOT_FOUND",
            "target_branch": target_branch,
            "candidate_ref": candidate_ref,
            "bounce_packet": _build_bounce_packet(
                candidate_ref=candidate_ref,
                candidate_sha="",
                target_branch=target_branch,
                target_sha="",
                reason=f"Target branch {target_branch!r} not found.",
                code="TARGET_REF_NOT_FOUND",
                next_action="Verify target branch exists before running riglock land.",
            ),
        }

    candidate_sha = _resolve_ref(repo_path, candidate_ref)
    if candidate_sha is None:
        return {
            "schema": LAND_SCHEMA,
            "status": "error",
            "code": "CANDIDATE_REF_NOT_FOUND",
            "target_branch": target_branch,
            "target_sha": target_sha,
            "candidate_ref": candidate_ref,
            "bounce_packet": _build_bounce_packet(
                candidate_ref=candidate_ref,
                candidate_sha="",
                target_branch=target_branch,
                target_sha=target_sha,
                reason=f"Candidate ref {candidate_ref!r} not found.",
                code="CANDIDATE_REF_NOT_FOUND",
                next_action="Verify candidate branch/commit SHA exists.",
            ),
        }

    changed = _changed_paths(repo_path, target_sha, candidate_sha)

    if check_claims and changed:
        claim_res = claims_mod.check_claim_conflicts(
            repo_path,
            changed,
            owner=owner,
            issue_or_pr=issue_or_pr,
            check_semantic=check_semantic,
            now=now,
            db_path=db_path,
        )
        if claim_res.get("status") == "conflict":
            conflicts = list(claim_res.get("conflicts") or [])
            return {
                "schema": LAND_SCHEMA,
                "status": "bounced",
                "code": "SCOPE_CLAIM_CONFLICT",
                "target_branch": target_branch,
                "target_sha": target_sha,
                "candidate_ref": candidate_ref,
                "candidate_sha": candidate_sha,
                "changed_paths": changed,
                "bounce_packet": _build_bounce_packet(
                    candidate_ref=candidate_ref,
                    candidate_sha=candidate_sha,
                    target_branch=target_branch,
                    target_sha=target_sha,
                    reason="Candidate overlaps an active scope claim or shared symbol-graph impact closure.",
                    code="SCOPE_CLAIM_CONFLICT",
                    claim_conflicts=conflicts,
                    next_action="Wait for conflicting claim to release or coordinate scope before retrying.",
                ),
            }

    merge_res = _speculative_merge_tree(repo_path, target_sha, candidate_sha)
    if not merge_res["ok"]:
        return {
            "schema": LAND_SCHEMA,
            "status": "bounced",
            "code": "MERGE_CONFLICT",
            "target_branch": target_branch,
            "target_sha": target_sha,
            "candidate_ref": candidate_ref,
            "candidate_sha": candidate_sha,
            "changed_paths": changed,
            "bounce_packet": _build_bounce_packet(
                candidate_ref=candidate_ref,
                candidate_sha=candidate_sha,
                target_branch=target_branch,
                target_sha=target_sha,
                reason=merge_res["detail"] or "Speculative merge-tree reported conflicts.",
                code="MERGE_CONFLICT",
                conflict_files=merge_res["conflict_files"],
                next_action="Rebase candidate onto current target branch and resolve listed conflict_files.",
            ),
        }

    gate_result: dict[str, Any] = {"status": "pass", "violations": []}
    if gate_fn is not None:
        gate_result = dict(gate_fn(repo_path, candidate_sha, merge_res["tree_sha"], changed))
        if gate_result.get("status") not in ("pass", "ok"):
            return {
                "schema": LAND_SCHEMA,
                "status": "bounced",
                "code": "GATE_FAILED",
                "target_branch": target_branch,
                "target_sha": target_sha,
                "candidate_ref": candidate_ref,
                "candidate_sha": candidate_sha,
                "tree_sha": merge_res["tree_sha"],
                "changed_paths": changed,
                "gate": gate_result,
                "bounce_packet": _build_bounce_packet(
                    candidate_ref=candidate_ref,
                    candidate_sha=candidate_sha,
                    target_branch=target_branch,
                    target_sha=target_sha,
                    reason="Incremental gate verification failed on speculative merge result.",
                    code="GATE_FAILED",
                    gate_violations=list(gate_result.get("violations") or []),
                    next_action="Fix listed gate violations in candidate branch and resubmit to riglock land.",
                ),
            }

    return {
        "schema": LAND_SCHEMA,
        "status": "ready",
        "code": "OK",
        "target_branch": target_branch,
        "target_sha": target_sha,
        "candidate_ref": candidate_ref,
        "candidate_sha": candidate_sha,
        "tree_sha": merge_res["tree_sha"],
        "changed_paths": changed,
        "gate": gate_result,
        "bounce_packet": None,
    }


def enqueue_candidate(
    repo: str | Path,
    candidate_ref: str,
    *,
    target_branch: str = "main",
    owner: str = "",
    issue_or_pr: str = "",
    now: float | None = None,
    db_path: Path | None = None,
) -> dict[str, Any]:
    """Append a candidate branch/commit to the single-writer SQLite merge queue."""
    repo_path = Path(repo).expanduser().resolve()
    clean_ref = str(candidate_ref or "").strip()
    if not clean_ref:
        raise LandError("EMPTY_CANDIDATE", "candidate_ref is required.")
    ts = time.time() if now is None else float(now)
    entry_id = f"land-{secrets.token_hex(6)}"
    store = StateStore(db_path if db_path is not None else _db_path(repo_path))
    _ensure_table(store)
    conn = store._connect()
    try:
        conn.execute("BEGIN IMMEDIATE")
        conn.execute(
            f"INSERT INTO {LAND_QUEUE_TABLE} "
            "(entry_id, candidate_ref, target_branch, owner, issue_or_pr, status, result_json, enqueued_at, updated_at) "
            "VALUES (?, ?, ?, ?, ?, 'queued', '{}', ?, ?)",
            (entry_id, clean_ref, str(target_branch or "main"), str(owner), str(issue_or_pr), ts, ts),
        )
        conn.execute("COMMIT")
    except Exception:
        if conn.in_transaction:
            conn.execute("ROLLBACK")
        raise
    finally:
        conn.close()
    return {
        "schema": LAND_SCHEMA,
        "status": "queued",
        "entry_id": entry_id,
        "candidate_ref": clean_ref,
        "target_branch": str(target_branch or "main"),
        "owner": str(owner),
        "issue_or_pr": str(issue_or_pr),
        "enqueued_at": ts,
    }


def list_queue(
    repo: str | Path,
    *,
    status_filter: str | None = None,
    db_path: Path | None = None,
) -> list[dict[str, Any]]:
    """Return merge queue entries in deterministic FIFO sequence order."""
    repo_path = Path(repo).expanduser().resolve()
    store = StateStore(db_path if db_path is not None else _db_path(repo_path))
    _ensure_table(store)
    conn = store._connect()
    try:
        if status_filter:
            rows = conn.execute(
                f"SELECT seq, entry_id, candidate_ref, target_branch, owner, issue_or_pr, status, result_json, enqueued_at, updated_at "
                f"FROM {LAND_QUEUE_TABLE} WHERE status = ? ORDER BY seq ASC",
                (status_filter,),
            ).fetchall()
        else:
            rows = conn.execute(
                f"SELECT seq, entry_id, candidate_ref, target_branch, owner, issue_or_pr, status, result_json, enqueued_at, updated_at "
                f"FROM {LAND_QUEUE_TABLE} ORDER BY seq ASC"
            ).fetchall()
    finally:
        conn.close()
    out: list[dict[str, Any]] = []
    for row in rows:
        try:
            res = json.loads(str(row["result_json"]))
        except json.JSONDecodeError:
            res = {}
        out.append(
            {
                "seq": int(row["seq"]),
                "entry_id": str(row["entry_id"]),
                "candidate_ref": str(row["candidate_ref"]),
                "target_branch": str(row["target_branch"]),
                "owner": str(row["owner"]),
                "issue_or_pr": str(row["issue_or_pr"]),
                "status": str(row["status"]),
                "result": res if isinstance(res, dict) else {},
                "enqueued_at": float(row["enqueued_at"]),
                "updated_at": float(row["updated_at"]),
            }
        )
    return out


def _update_entry(
    store: StateStore,
    entry_id: str,
    status: str,
    result: dict[str, Any],
    *,
    ts: float,
) -> None:
    conn = store._connect()
    try:
        conn.execute("BEGIN IMMEDIATE")
        conn.execute(
            f"UPDATE {LAND_QUEUE_TABLE} SET status = ?, result_json = ?, updated_at = ? WHERE entry_id = ?",
            (status, json.dumps(result, ensure_ascii=False, separators=(",", ":")), ts, entry_id),
        )
        conn.execute("COMMIT")
    except Exception:
        if conn.in_transaction:
            conn.execute("ROLLBACK")
        raise
    finally:
        conn.close()


def _create_merge_commit(
    repo: Path,
    *,
    tree_sha: str,
    parent_target: str,
    parent_candidate: str,
    message: str,
) -> str | None:
    proc = _git(repo, "commit-tree", tree_sha, "-p", parent_target, "-p", parent_candidate, "-m", message)
    if proc.returncode != 0:
        return None
    sha = proc.stdout.strip()
    return sha if sha else None


def process_next(
    repo: str | Path,
    *,
    dry_run: bool = False,
    check_claims: bool = True,
    check_semantic: bool = True,
    gate_fn: Callable[[Path, str, str, list[str]], dict[str, Any]] | None = None,
    now: float | None = None,
    db_path: Path | None = None,
) -> dict[str, Any]:
    """Process the oldest queued candidate under single-writer semantics.

    On conflict or gate failure, marks entry ``bounced`` and never updates the target branch.
    On success (and when ``dry_run=False``), advances the target ref via atomic compare-and-swap
    ``git update-ref refs/heads/<target> <new_commit> <old_target_sha>``.
    """
    repo_path = Path(repo).expanduser().resolve()
    resolved_db = db_path if db_path is not None else _db_path(repo_path)
    store = StateStore(resolved_db)
    _ensure_table(store)
    ts = time.time() if now is None else float(now)

    queued = list_queue(repo_path, status_filter="queued", db_path=resolved_db)
    if not queued:
        return {"schema": LAND_SCHEMA, "status": "empty", "entry": None}

    item = queued[0]
    check = check_candidate(
        repo_path,
        item["candidate_ref"],
        target_branch=item["target_branch"],
        owner=item["owner"],
        issue_or_pr=item["issue_or_pr"],
        check_claims=check_claims,
        check_semantic=check_semantic,
        gate_fn=gate_fn,
        now=ts,
        db_path=resolved_db,
    )
    if check["status"] != "ready":
        final_status = "bounced" if check["status"] == "bounced" else "error"
        _update_entry(store, item["entry_id"], final_status, check, ts=ts)
        return {**check, "entry_id": item["entry_id"]}

    if dry_run:
        _update_entry(store, item["entry_id"], "ready", check, ts=ts)
        return {**check, "entry_id": item["entry_id"], "dry_run": True}

    merge_msg = f"riglock land: merge {item['candidate_ref']} into {item['target_branch']}"
    if item["issue_or_pr"]:
        merge_msg += f" ({item['issue_or_pr']})"
    new_commit = _create_merge_commit(
        repo_path,
        tree_sha=check["tree_sha"],
        parent_target=check["target_sha"],
        parent_candidate=check["candidate_sha"],
        message=merge_msg,
    )
    if new_commit is None:
        err_result = {
            **check,
            "status": "error",
            "code": "COMMIT_TREE_FAILED",
            "entry_id": item["entry_id"],
        }
        _update_entry(store, item["entry_id"], "error", err_result, ts=ts)
        return err_result

    target_ref = item["target_branch"]
    if not target_ref.startswith("refs/"):
        target_ref = f"refs/heads/{target_ref}"
    upd = _git(repo_path, "update-ref", target_ref, new_commit, check["target_sha"])
    if upd.returncode != 0:
        bounced = {
            **check,
            "status": "bounced",
            "code": "TARGET_MOVED",
            "entry_id": item["entry_id"],
            "bounce_packet": _build_bounce_packet(
                candidate_ref=item["candidate_ref"],
                candidate_sha=check["candidate_sha"],
                target_branch=item["target_branch"],
                target_sha=check["target_sha"],
                reason="Target branch moved concurrently during atomic compare-and-swap update-ref.",
                code="TARGET_MOVED",
                next_action="Re-enqueue candidate to merge against the updated target branch.",
            ),
        }
        _update_entry(store, item["entry_id"], "bounced", bounced, ts=ts)
        return bounced

    landed = {
        **check,
        "status": "landed",
        "code": "LANDED",
        "entry_id": item["entry_id"],
        "merge_commit": new_commit,
    }
    _update_entry(store, item["entry_id"], "landed", landed, ts=ts)
    return landed
