"""0-token deterministic single-writer merge queue (``riglock land``).

Workflow for each candidate branch/commit:
1. Atomically claim the oldest ``queued`` entry under single-writer SQLite semantics
   (``queued`` -> ``in_progress`` inside ``BEGIN IMMEDIATE``).
2. Validate candidate ref exists and collect changed paths against target branch.
3. Check active Scope Claims and transitive ``symbol_graph`` semantic conflicts (fail-closed).
4. Run memory-isolated speculative merge via ``git merge-tree --write-tree`` against a
   disposable temporary ``GIT_OBJECT_DIRECTORY`` (leaves repository loose object count,
   working tree, index, and refs untouched).
5. Run an incremental gate callback (default: deterministic Python AST check on changed
   candidate blobs; reports ``unverified`` explicitly when no gate is evaluated).
6. On conflict or gate failure, bounce the candidate with a minimal counterexample
   packet (1-shot self-heal payload). On success, refuse advancing a checked-out target
   branch (to prevent index/worktree drift); otherwise land cleanly via compare-and-swap
   ``git update-ref``.
"""

from __future__ import annotations

import ast
import json
import secrets
import subprocess
import tempfile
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
    return claims_mod._shared_repo_root(repo) / ".riglock" / "state.db"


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


def _git(repo: Path, *args: str, extra_env: dict[str, str] | None = None, timeout: float = 30.0) -> subprocess.CompletedProcess[str]:
    env = scrubbed_env(extra=extra_env) if extra_env else scrubbed_env()
    return subprocess.run(
        ["git", "-c", "diff.mnemonicPrefix=false", "-c", "diff.noprefix=false", *args],
        cwd=str(repo),
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
        check=False,
        env=env,
    )


def _resolve_ref(repo: Path, ref: str) -> str | None:
    proc = _git(repo, "rev-parse", "--verify", "--quiet", ref)
    if proc.returncode != 0:
        return None
    sha = proc.stdout.strip()
    return sha if sha else None


def _objects_dir(repo: Path) -> Path | None:
    proc = _git(repo, "rev-parse", "--path-format=absolute", "--git-path", "objects")
    if proc.returncode != 0 or not proc.stdout.strip():
        return None
    path = Path(proc.stdout.strip()).resolve()
    return path if path.is_dir() else None


def _checked_out_branch(repo: Path) -> str | None:
    proc = _git(repo, "symbolic-ref", "--quiet", "--short", "HEAD")
    if proc.returncode != 0:
        return None
    name = proc.stdout.strip()
    return name if name else None


def _changed_paths(repo: Path, target_sha: str, candidate_sha: str) -> list[str]:
    proc = _git(repo, "diff", "--name-only", f"{target_sha}...{candidate_sha}")
    if proc.returncode != 0:
        return []
    return sorted({line.strip().replace("\\", "/") for line in proc.stdout.splitlines() if line.strip()})


def _speculative_merge_tree(
    repo: Path,
    target_sha: str,
    candidate_sha: str,
    *,
    isolated_objects: bool = True,
) -> dict[str, Any]:
    """Run ``git merge-tree --write-tree`` without mutating working tree, index, refs, or repo objects."""
    real_obj_dir = _objects_dir(repo) if isolated_objects else None
    if real_obj_dir is not None:
        with tempfile.TemporaryDirectory(prefix="riglock-mt-") as tmp_obj:
            proc = _git(
                repo,
                "merge-tree",
                "--write-tree",
                "--name-only",
                target_sha,
                candidate_sha,
                extra_env={
                    "GIT_OBJECT_DIRECTORY": tmp_obj,
                    "GIT_ALTERNATE_OBJECT_DIRECTORIES": str(real_obj_dir),
                },
            )
    else:
        proc = _git(repo, "merge-tree", "--write-tree", "--name-only", target_sha, candidate_sha)

    lines = [line.strip() for line in (proc.stdout or "").splitlines() if line.strip()]
    if proc.returncode == 0:
        tree_sha = lines[0] if lines else ""
        return {"ok": True, "tree_sha": tree_sha, "conflict_files": [], "detail": ""}
    tree_sha = (
        lines[0]
        if lines and len(lines[0]) >= 40 and all(c in "0123456789abcdef" for c in lines[0].lower())
        else ""
    )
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


def default_tree_gate(
    repo: Path,
    candidate_sha: str,
    tree_sha: str,
    changed_paths: list[str],
) -> dict[str, Any]:
    """Deterministic zero-token gate checking Python syntax of changed candidate blobs."""
    violations: list[dict[str, Any]] = []
    checked_files: list[str] = []
    for rel in changed_paths:
        if not rel.endswith(".py"):
            continue
        show = _git(repo, "show", f"{candidate_sha}:{rel}")
        if show.returncode != 0:
            # File may have been deleted in candidate.
            continue
        checked_files.append(rel)
        try:
            ast.parse(show.stdout, filename=rel)
        except SyntaxError as exc:
            violations.append(
                {
                    "code": "SYNTAX_ERROR",
                    "file": rel,
                    "line": int(exc.lineno or 0),
                    "message": str(exc.msg),
                }
            )
    return {
        "status": "fail" if violations else "pass",
        "evaluated": True,
        "gate_name": "default_tree_gate",
        "checked_files": checked_files,
        "violations": violations,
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
    rebase_required: bool = False,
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
        "rebase_required": bool(rebase_required),
        "retry_budget": 1,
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
    """Read-only speculative merge check (never modifies branches, working tree, or repo objects)."""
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

    merge_res = _speculative_merge_tree(repo_path, target_sha, candidate_sha, isolated_objects=True)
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
                rebase_required=True,
                next_action="Rebase candidate onto current target branch and resolve listed conflict_files.",
            ),
        }

    # Never fabricate gate=pass when no gate was actually evaluated.
    if gate_fn is None:
        gate_result: dict[str, Any] = {
            "status": "unverified",
            "evaluated": False,
            "violations": [],
        }
    else:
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


def _claim_next_entry(store: StateStore, *, ts: float) -> dict[str, Any] | None:
    """Atomically claim the oldest ``queued`` row by transitioning it to ``in_progress``."""
    conn = store._connect()
    try:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute(
            f"SELECT seq, entry_id, candidate_ref, target_branch, owner, issue_or_pr, status, result_json, enqueued_at, updated_at "
            f"FROM {LAND_QUEUE_TABLE} WHERE status = 'queued' ORDER BY seq ASC LIMIT 1"
        ).fetchone()
        if row is None:
            conn.execute("ROLLBACK")
            return None
        entry_id = str(row["entry_id"])
        cur = conn.execute(
            f"UPDATE {LAND_QUEUE_TABLE} SET status = 'in_progress', updated_at = ? "
            f"WHERE entry_id = ? AND status = 'queued'",
            (ts, entry_id),
        )
        if cur.rowcount != 1:
            conn.execute("ROLLBACK")
            return None
        conn.execute("COMMIT")
        return {
            "seq": int(row["seq"]),
            "entry_id": entry_id,
            "candidate_ref": str(row["candidate_ref"]),
            "target_branch": str(row["target_branch"]),
            "owner": str(row["owner"]),
            "issue_or_pr": str(row["issue_or_pr"]),
            "status": "in_progress",
            "enqueued_at": float(row["enqueued_at"]),
        }
    except Exception:
        if conn.in_transaction:
            conn.execute("ROLLBACK")
        raise
    finally:
        conn.close()


def _finalize_entry(
    store: StateStore,
    entry_id: str,
    status: str,
    result: dict[str, Any],
    *,
    ts: float,
) -> bool:
    """Transition an ``in_progress`` entry to its terminal status (never overwrites ``landed``)."""
    conn = store._connect()
    try:
        conn.execute("BEGIN IMMEDIATE")
        cur = conn.execute(
            f"UPDATE {LAND_QUEUE_TABLE} SET status = ?, result_json = ?, updated_at = ? "
            f"WHERE entry_id = ? AND status = 'in_progress'",
            (status, json.dumps(result, ensure_ascii=False, separators=(",", ":")), ts, entry_id),
        )
        conn.execute("COMMIT")
        return cur.rowcount == 1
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
    """Process the oldest queued candidate under atomic single-writer semantics.

    - ``dry_run=True`` leaves the entry ``queued`` so the next normal run still processes it.
    - Concurrent callers atomically claim distinct FIFO rows; a row already ``landed`` can never
      be overwritten to ``bounced``.
    - Refuses to advance a currently checked-out target branch so index/worktree stay clean.
    """
    repo_path = Path(repo).expanduser().resolve()
    resolved_db = db_path if db_path is not None else _db_path(repo_path)
    store = StateStore(resolved_db)
    _ensure_table(store)
    ts = time.time() if now is None else float(now)

    if dry_run:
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
        # Preserve queued status so the following normal `land run` processes this item.
        return {**check, "entry_id": item["entry_id"], "dry_run": True}

    claimed_item = _claim_next_entry(store, ts=ts)
    if claimed_item is None:
        return {"schema": LAND_SCHEMA, "status": "empty", "entry": None}
    item = claimed_item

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
        _finalize_entry(store, item["entry_id"], final_status, check, ts=ts)
        return {**check, "entry_id": item["entry_id"]}

    # Refuse advancing a target branch that is currently checked out to avoid dirty index/worktree drift.
    short_target = item["target_branch"].removeprefix("refs/heads/")
    checked_out = _checked_out_branch(repo_path)
    if checked_out is not None and checked_out == short_target:
        bounced = {
            **check,
            "status": "bounced",
            "code": "TARGET_CHECKED_OUT",
            "entry_id": item["entry_id"],
            "bounce_packet": _build_bounce_packet(
                candidate_ref=item["candidate_ref"],
                candidate_sha=check["candidate_sha"],
                target_branch=item["target_branch"],
                target_sha=check["target_sha"],
                reason=f"Target branch {short_target!r} is currently checked out; refusing bare ref advance to avoid dirty index/worktree drift.",
                code="TARGET_CHECKED_OUT",
                next_action="Detach HEAD or switch away from target branch before running riglock land run.",
            ),
        }
        _finalize_entry(store, item["entry_id"], "bounced", bounced, ts=ts)
        return bounced

    # Recompute merge tree into the real object store right before creating the merge commit.
    real_merge = _speculative_merge_tree(repo_path, check["target_sha"], check["candidate_sha"], isolated_objects=False)
    if not real_merge["ok"]:
        bounced = {
            **check,
            "status": "bounced",
            "code": "MERGE_CONFLICT",
            "entry_id": item["entry_id"],
            "bounce_packet": _build_bounce_packet(
                candidate_ref=item["candidate_ref"],
                candidate_sha=check["candidate_sha"],
                target_branch=item["target_branch"],
                target_sha=check["target_sha"],
                reason=real_merge["detail"] or "Merge-tree reported conflicts.",
                code="MERGE_CONFLICT",
                conflict_files=real_merge["conflict_files"],
                rebase_required=True,
                next_action="Rebase candidate onto current target branch and resolve listed conflict_files.",
            ),
        }
        _finalize_entry(store, item["entry_id"], "bounced", bounced, ts=ts)
        return bounced

    merge_msg = f"riglock land: merge {item['candidate_ref']} into {item['target_branch']}"
    if item["issue_or_pr"]:
        merge_msg += f" ({item['issue_or_pr']})"
    new_commit = _create_merge_commit(
        repo_path,
        tree_sha=real_merge["tree_sha"],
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
        _finalize_entry(store, item["entry_id"], "error", err_result, ts=ts)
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
                rebase_required=True,
                next_action="Re-enqueue candidate to merge against the updated target branch.",
            ),
        }
        _finalize_entry(store, item["entry_id"], "bounced", bounced, ts=ts)
        return bounced

    landed = {
        **check,
        "status": "landed",
        "code": "LANDED",
        "entry_id": item["entry_id"],
        "merge_commit": new_commit,
    }
    _finalize_entry(store, item["entry_id"], "landed", landed, ts=ts)
    return landed
