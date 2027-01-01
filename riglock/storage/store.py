"""Single-file SQLite WAL state store with atomic TTL lease locks and legacy migration.

Zero external dependencies (stdlib ``sqlite3`` only). Designed so Stage 1+ tables
(``tree_index``, ``symbol_graph``, ``provider_cooldown``) can live in the same DB.
"""

from __future__ import annotations

import json
import os
import shutil
import sqlite3
import struct
import tempfile
import time
from collections.abc import Iterator, Mapping
from contextlib import closing, contextmanager
from pathlib import Path
from typing import Any

DEFAULT_TTL_SEC = 60.0
BUSY_TIMEOUT_MS = 5000
MAX_ZERO_WRITE_DB_BYTES = 32 * 1024 * 1024
MAX_ZERO_WRITE_WAL_BYTES = 32 * 1024 * 1024
MAX_ZERO_WRITE_EXPANDED_BYTES = 64 * 1024 * 1024


def _wal_checksum(data: bytes, s0: int, s1: int, big_endian: bool) -> tuple[int, int]:
    fmt = ">II" if big_endian else "<II"
    for off in range(0, len(data), 8):
        x0, x1 = struct.unpack_from(fmt, data, off)
        s0 = (s0 + x0 + s1) & 0xFFFFFFFF
        s1 = (s1 + x1 + s0) & 0xFFFFFFFF
    return s0, s1


def _overlay_wal_bytes(
    db_bytes: bytearray,
    wal_bytes: bytes,
    *,
    max_expanded_bytes: int = MAX_ZERO_WRITE_EXPANDED_BYTES,
) -> bool:
    """Apply committed SQLite WAL frames onto an in-memory DB buffer without disk writes.

    Returns True if at least one committed transaction frame was overlaid, False if the WAL
    is valid/empty with zero committed frames. Raises sqlite3.DatabaseError on corrupt headers
    or bounded-size violations instead of silently serving stale main DB contents.
    """
    if len(wal_bytes) == 0:
        return False
    if len(wal_bytes) < 32 or len(db_bytes) < 100:
        raise sqlite3.DatabaseError("Corrupted or truncated SQLite WAL/DB header.")
    magic, _fmt, page_size, _ckpt, salt1, salt2, ck0, ck1 = struct.unpack_from(">IIIIIIII", wal_bytes, 0)
    if magic not in (0x377F0682, 0x377F0683):
        raise sqlite3.DatabaseError("Invalid SQLite WAL magic.")
    if page_size < 512 or page_size > 65536 or (page_size & (page_size - 1)) != 0:
        raise sqlite3.DatabaseError(f"Invalid SQLite WAL page size: {page_size}.")
    raw_db_pg = struct.unpack_from(">H", db_bytes, 16)[0]
    db_page_size = 65536 if raw_db_pg == 1 else raw_db_pg
    if db_page_size != page_size:
        raise sqlite3.DatabaseError("SQLite WAL page size does not match main database.")
    big_endian = magic == 0x377F0683
    s0, s1 = _wal_checksum(wal_bytes[:24], 0, 0, big_endian)
    if (s0, s1) != (ck0, ck1):
        raise sqlite3.DatabaseError("SQLite WAL header checksum mismatch.")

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
            if db_size > max_expanded_bytes // page_size:
                raise sqlite3.DatabaseError("SQLite WAL expanded database exceeds size bound.")
            committed.update(pending)
            pending.clear()
            committed_pages = db_size
        off += frame_len

    if not committed:
        return False

    needed = committed_pages * page_size
    if needed > max_expanded_bytes:
        raise sqlite3.DatabaseError("SQLite WAL expanded database exceeds size bound.")
    if len(db_bytes) < needed:
        db_bytes.extend(b"\x00" * (needed - len(db_bytes)))
    elif len(db_bytes) > needed:
        del db_bytes[needed:]
    for pgno, page_data in committed.items():
        start = (pgno - 1) * page_size
        if start + page_size <= len(db_bytes):
            db_bytes[start : start + page_size] = page_data
    return True


def _ensure_contained_regular_file(path: Path, allowed_root: Path) -> Path:
    is_junction = bool(getattr(path, "is_junction", lambda: False)())
    if path.is_symlink() or is_junction:
        raise sqlite3.DatabaseError(f"Refusing symlink/junction SQLite file: {path.name}")
    parent = path.parent
    parent_is_junction = bool(getattr(parent, "is_junction", lambda: False)())
    if parent.is_symlink() or parent_is_junction:
        raise sqlite3.DatabaseError(f"Refusing symlink/junction SQLite parent directory: {parent.name}")
    root_resolved = allowed_root.resolve()
    resolved = path.resolve()
    try:
        resolved.relative_to(root_resolved)
    except ValueError as exc:
        raise sqlite3.DatabaseError(f"SQLite file escapes allowed directory: {path.name}") from exc
    if not resolved.is_file():
        raise sqlite3.DatabaseError(f"SQLite path is not a regular file: {path.name}")
    return resolved


def _verify_stat_unchanged(
    target: Path,
    db_before: os.stat_result,
    wal_candidate: Path,
    wal_before: os.stat_result | None,
) -> None:
    try:
        db_after = target.stat()
    except OSError as exc:
        raise sqlite3.DatabaseError("state changed during read") from exc
    if (db_before.st_ino, db_before.st_size, db_before.st_mtime_ns) != (
        db_after.st_ino, db_after.st_size, db_after.st_mtime_ns
    ):
        raise sqlite3.DatabaseError("state changed during read")
    if wal_before is None:
        if wal_candidate.exists() or wal_candidate.is_symlink():
            raise sqlite3.DatabaseError("state changed during read")
        return
    try:
        wal_after = wal_candidate.stat()
    except OSError as exc:
        raise sqlite3.DatabaseError("state changed during read") from exc
    if (wal_before.st_ino, wal_before.st_size, wal_before.st_mtime_ns) != (
        wal_after.st_ino, wal_after.st_size, wal_after.st_mtime_ns
    ):
        raise sqlite3.DatabaseError("state changed during read")


@contextmanager
def open_sqlite_zero_write(
    db_path: Path,
    *,
    allowed_root: Path | None = None,
    max_db_bytes: int = MAX_ZERO_WRITE_DB_BYTES,
    max_wal_bytes: int = MAX_ZERO_WRITE_WAL_BYTES,
    max_expanded_bytes: int = MAX_ZERO_WRITE_EXPANDED_BYTES,
) -> Iterator[sqlite3.Connection]:
    """Open a SQLite DB (including live WAL frames) with strictly zero disk writes.

    Never creates temp files, directories, or `-shm` sidecars. Validates containment under
    *allowed_root*, file/expansion bounds, and WAL header integrity.
    """
    root_dir = (allowed_root if allowed_root is not None else db_path.parent).resolve()
    target = _ensure_contained_regular_file(db_path, root_dir)
    wal_candidate = target.with_name(target.name + "-wal")
    wal_exists = wal_candidate.exists() or wal_candidate.is_symlink()
    if wal_exists:
        wal = _ensure_contained_regular_file(wal_candidate, root_dir)
        wal_before = wal.stat()
    else:
        wal = wal_candidate
        wal_before = None

    db_before = target.stat()
    if db_before.st_size > max_db_bytes:
        raise sqlite3.DatabaseError("SQLite database exceeds zero-write size bound.")
    if wal_before is not None and wal_before.st_size > max_wal_bytes:
        raise sqlite3.DatabaseError("SQLite WAL file exceeds zero-write size bound.")

    if wal_before is None or wal_before.st_size == 0:
        with closing(sqlite3.connect(f"{target.as_uri()}?mode=ro&immutable=1", uri=True)) as conn:
            conn.row_factory = sqlite3.Row
            yield conn
            _verify_stat_unchanged(target, db_before, wal_candidate, wal_before)
        return

    db_bytes = bytearray(target.read_bytes())
    wal_bytes = wal.read_bytes()
    _verify_stat_unchanged(target, db_before, wal_candidate, wal_before)

    has_committed = _overlay_wal_bytes(db_bytes, wal_bytes, max_expanded_bytes=max_expanded_bytes)
    if not has_committed:
        with closing(sqlite3.connect(":memory:")) as mem_conn:
            deserialize = getattr(mem_conn, "deserialize", None)
            if deserialize is not None:
                if len(db_bytes) >= 100 and db_bytes[18] == 2 and db_bytes[19] == 2:
                    db_bytes[18] = 1
                    db_bytes[19] = 1
                mem_conn.row_factory = sqlite3.Row
                deserialize(bytes(db_bytes))
                yield mem_conn
                return
        # Python 3.10 fallback without sqlite3.Connection.deserialize: apply post-yield stat checks.
        with closing(sqlite3.connect(f"{target.as_uri()}?mode=ro&immutable=1", uri=True)) as conn:
            conn.row_factory = sqlite3.Row
            yield conn
            _verify_stat_unchanged(target, db_before, wal_candidate, wal_before)
        return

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


@contextmanager
def read_state(target: Path) -> Iterator[sqlite3.Connection]:
    """Keep SQLite sidecars off the source, including shared-memory writes."""  # // CHANGED
    target = target.resolve()
    wal = target.with_name(target.name + "-wal")
    original = target.stat()
    if not wal.exists():
        with closing(sqlite3.connect(f"{target.as_uri()}?mode=ro&immutable=1", uri=True)) as conn:
            conn.row_factory = sqlite3.Row
            yield conn
            if wal.exists() or target.stat().st_mtime_ns != original.st_mtime_ns:
                raise sqlite3.DatabaseError("state changed during read")
        return

    # immutable ignores pending WAL frames. Recover them only on a private copy.
    with tempfile.TemporaryDirectory() as tmp:
        snapshot = Path(tmp) / "state.db"
        before = (original, wal.stat())
        shutil.copyfile(target, snapshot)
        shutil.copyfile(wal, snapshot.with_name("state.db-wal"))
        for path, old in zip((target, wal), before):
            new = path.stat()
            if (old.st_ino, old.st_size, old.st_mtime_ns) != (new.st_ino, new.st_size, new.st_mtime_ns):
                raise sqlite3.DatabaseError("state changed during snapshot")
        with closing(sqlite3.connect(snapshot)) as conn:
            conn.row_factory = sqlite3.Row
            yield conn


class LeaseContentionError(RuntimeError):
    """Structured error raised when an active, unexpired lease blocks acquisition."""

    def __init__(
        self,
        scope: str,
        *,
        owner_id: str,
        host_pid: int,
        expires_at: float,
    ) -> None:
        super().__init__(
            f"Lease '{scope}' is currently held by owner '{owner_id}' (pid {host_pid}) "
            f"until {expires_at:.3f}."
        )
        self.scope = scope
        self.owner_id = owner_id
        self.host_pid = host_pid
        self.expires_at = expires_at


class StateStore:
    """Atomic WAL-mode SQLite persistence for task state, TTL leases, and auth nonces."""

    def __init__(self, db_path: str | Path) -> None:
        self.db_path = Path(db_path).expanduser().resolve()
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._init_schema()

    def _connect(self) -> sqlite3.Connection:
        conn = None  # // CHANGED
        try:
            conn = sqlite3.connect(
                str(self.db_path),
                timeout=BUSY_TIMEOUT_MS / 1000.0,
                isolation_level=None,
            )
            conn.row_factory = sqlite3.Row
            conn.execute(f"PRAGMA busy_timeout={BUSY_TIMEOUT_MS}")
            # // CHANGED Concurrent first opens can bypass SQLite's busy handler on WAL promotion.
            deadline = time.monotonic() + BUSY_TIMEOUT_MS / 1000.0
            while True:
                try:
                    conn.execute("PRAGMA journal_mode=WAL")
                    break
                except sqlite3.OperationalError as exc:
                    if "locked" not in str(exc).lower() or time.monotonic() >= deadline:
                        raise
                    time.sleep(0.01)
            conn.execute("PRAGMA foreign_keys=ON")
            return conn
        except sqlite3.OperationalError as exc:
            if conn is not None:
                conn.close()
            raise LeaseContentionError(
                str(self.db_path),
                owner_id="sqlite-busy",
                host_pid=0,
                expires_at=0.0,
            ) from exc

    def _init_schema(self) -> None:
        conn = self._connect()
        try:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS leases (
                    scope TEXT PRIMARY KEY,
                    owner_id TEXT NOT NULL,
                    host_pid INTEGER NOT NULL,
                    acquired_at REAL NOT NULL,
                    ttl_sec REAL NOT NULL,
                    heartbeat_at REAL NOT NULL
                );
                CREATE TABLE IF NOT EXISTS tasks (
                    task_id TEXT PRIMARY KEY,
                    repo_path TEXT NOT NULL,
                    state_json TEXT NOT NULL,
                    updated_at REAL NOT NULL
                );
                CREATE TABLE IF NOT EXISTS migrations (
                    source_path TEXT PRIMARY KEY,
                    imported_at REAL NOT NULL
                );
                CREATE TABLE IF NOT EXISTS used_nonces (
                    nonce TEXT PRIMARY KEY,
                    consumed_at REAL NOT NULL
                );
                """
            )
        except sqlite3.OperationalError as exc:
            raise LeaseContentionError(
                str(self.db_path),
                owner_id="sqlite-busy",
                host_pid=0,
                expires_at=0.0,
            ) from exc
        finally:
            conn.close()

    # --- TTL leases ----------------------------------------------------
    def acquire_lease(
        self,
        scope: str,
        owner_id: str,
        *,
        host_pid: int | None = None,
        ttl_sec: float = DEFAULT_TTL_SEC,
        now: float | None = None,
    ) -> dict[str, Any]:
        """Atomically acquire a lease, reclaiming expired leases automatically."""
        ttl = max(0.001, float(ttl_sec))
        pid = int(host_pid) if host_pid is not None else os.getpid()
        conn: sqlite3.Connection | None = None
        try:
            conn = self._connect()
            conn.execute("BEGIN IMMEDIATE")
            ts = time.time() if now is None else float(now)  # // CHANGED Exclude writer wait from TTL.
            row = conn.execute(
                "SELECT scope, owner_id, host_pid, acquired_at, ttl_sec, heartbeat_at "
                "FROM leases WHERE scope = ?",
                (scope,),
            ).fetchone()
            if row is not None:
                existing_owner = str(row["owner_id"])
                expires_at = float(row["heartbeat_at"]) + float(row["ttl_sec"])
                if existing_owner != owner_id and ts <= expires_at:
                    conn.execute("ROLLBACK")
                    raise LeaseContentionError(
                        scope,
                        owner_id=existing_owner,
                        host_pid=int(row["host_pid"]),
                        expires_at=expires_at,
                    )
            conn.execute(
                "INSERT OR REPLACE INTO leases "
                "(scope, owner_id, host_pid, acquired_at, ttl_sec, heartbeat_at) "
                "VALUES (?, ?, ?, ?, ?, ?)",
                (scope, owner_id, pid, ts, ttl, ts),
            )
            conn.execute("COMMIT")
        except sqlite3.OperationalError as exc:
            if conn is not None and conn.in_transaction:
                conn.execute("ROLLBACK")
            raise LeaseContentionError(
                scope,
                owner_id="sqlite-busy",
                host_pid=0,
                expires_at=0.0,
            ) from exc
        except Exception:
            if conn is not None and conn.in_transaction:
                conn.execute("ROLLBACK")
            raise
        finally:
            if conn is not None:
                conn.close()
        return {
            "scope": scope,
            "owner_id": owner_id,
            "host_pid": pid,
            "acquired_at": ts,
            "ttl_sec": ttl,
            "heartbeat_at": ts,
        }

    def renew_lease(
        self,
        scope: str,
        owner_id: str,
        *,
        ttl_sec: float | None = None,
        now: float | None = None,
        _connection: sqlite3.Connection | None = None,  # // CHANGED
    ) -> dict[str, Any]:
        """Renew heartbeat (and optionally TTL) for an actively owned lease."""
        conn = _connection if _connection is not None else self._connect()
        try:
            conn.execute("BEGIN IMMEDIATE")
            ts = time.time() if now is None else float(now)  # // CHANGED Exclude writer wait from TTL.
            row = conn.execute(
                "SELECT scope, owner_id, host_pid, acquired_at, ttl_sec, heartbeat_at "
                "FROM leases WHERE scope = ?",
                (scope,),
            ).fetchone()
            if row is None or str(row["owner_id"]) != owner_id:
                conn.execute("ROLLBACK")
                raise LeaseContentionError(
                    scope,
                    owner_id=str(row["owner_id"]) if row is not None else "",
                    host_pid=int(row["host_pid"]) if row is not None else 0,
                    expires_at=(float(row["heartbeat_at"]) + float(row["ttl_sec"])) if row is not None else 0.0,
                )
            new_ttl = max(0.001, float(ttl_sec)) if ttl_sec is not None else float(row["ttl_sec"])
            conn.execute(
                "UPDATE leases SET heartbeat_at = ?, ttl_sec = ? WHERE scope = ? AND owner_id = ?",
                (ts, new_ttl, scope, owner_id),
            )
            conn.execute("COMMIT")
            result = {
                "scope": scope,
                "owner_id": owner_id,
                "host_pid": int(row["host_pid"]),
                "acquired_at": float(row["acquired_at"]),
                "ttl_sec": new_ttl,
                "heartbeat_at": ts,
            }
        except sqlite3.OperationalError as exc:
            if conn.in_transaction:
                conn.execute("ROLLBACK")
            raise LeaseContentionError(
                scope,
                owner_id="sqlite-busy",
                host_pid=0,
                expires_at=0.0,
            ) from exc
        except Exception:
            if conn.in_transaction:
                conn.execute("ROLLBACK")
            raise
        finally:
            if _connection is None:  # // CHANGED The heartbeat owns its connection.
                conn.close()
        return result

    def release_lease(self, scope: str, owner_id: str) -> bool:
        """Release a lease owned by ``owner_id``; returns True if a row was deleted."""
        conn = self._connect()
        try:
            conn.execute("BEGIN IMMEDIATE")
            cur = conn.execute(
                "DELETE FROM leases WHERE scope = ? AND owner_id = ?",
                (scope, owner_id),
            )
            conn.execute("COMMIT")
            return cur.rowcount > 0
        except sqlite3.OperationalError as exc:  # // CHANGED
            if conn.in_transaction:
                conn.execute("ROLLBACK")
            if "locked" not in str(exc).lower() and "busy" not in str(exc).lower():
                raise
            raise LeaseContentionError(
                scope, owner_id="sqlite-busy", host_pid=0, expires_at=0.0,
            ) from exc
        except Exception:
            if conn.in_transaction:
                conn.execute("ROLLBACK")
            raise
        finally:
            conn.close()

    def get_lease(self, scope: str, *, now: float | None = None) -> dict[str, Any] | None:
        """Return active lease row for ``scope``, or None if absent/expired."""
        ts = time.time() if now is None else float(now)
        conn = self._connect()
        try:
            row = conn.execute(
                "SELECT scope, owner_id, host_pid, acquired_at, ttl_sec, heartbeat_at "
                "FROM leases WHERE scope = ?",
                (scope,),
            ).fetchone()
        finally:
            conn.close()
        if row is None:
            return None
        expires_at = float(row["heartbeat_at"]) + float(row["ttl_sec"])
        if ts > expires_at:
            return None
        return {
            "scope": str(row["scope"]),
            "owner_id": str(row["owner_id"]),
            "host_pid": int(row["host_pid"]),
            "acquired_at": float(row["acquired_at"]),
            "ttl_sec": float(row["ttl_sec"]),
            "heartbeat_at": float(row["heartbeat_at"]),
        }

    # --- task state persistence ----------------------------------------
    @staticmethod
    def _check_fence(conn: sqlite3.Connection, scope: str | None, owner: str | None, now: float | None) -> None:
        # // CHANGED: Read the lease only after acquiring the SQLite writer lock.
        if scope is None and owner is None:
            return
        row = conn.execute(
            "SELECT owner_id, host_pid, heartbeat_at + ttl_sec FROM leases WHERE scope = ?", (scope,),
        ).fetchone()
        if not row or row[0] != owner or (time.time() if now is None else now) > row[2]:
            raise LeaseContentionError(
                scope or "", owner_id=row[0] if row else "", host_pid=row[1] if row else 0,
                expires_at=row[2] if row else 0.0,
            )

    def put_task(
        self, task_id: str, repo_path: str | Path, state: Mapping[str, Any], *,
        fence_scope: str | None = None, fence_owner_id: str | None = None, now: float | None = None,
    ) -> None:
        """Upsert serialized task state atomically."""
        payload = json.dumps(dict(state), ensure_ascii=False, separators=(",", ":"))
        ts = time.time()
        conn = self._connect()
        try:
            conn.execute("BEGIN IMMEDIATE")
            self._check_fence(conn, fence_scope, fence_owner_id, now)  # // CHANGED
            conn.execute(
                "INSERT OR REPLACE INTO tasks (task_id, repo_path, state_json, updated_at) "
                "VALUES (?, ?, ?, ?)",
                (task_id, str(Path(repo_path).resolve()), payload, ts),
            )
            conn.execute("COMMIT")
        except sqlite3.OperationalError as exc:
            if conn.in_transaction:
                conn.execute("ROLLBACK")
            raise LeaseContentionError(
                "tasks",
                owner_id="sqlite-busy",
                host_pid=0,
                expires_at=0.0,
            ) from exc
        except Exception:
            if conn.in_transaction:
                conn.execute("ROLLBACK")
            raise
        finally:
            conn.close()

    def get_task(self, task_id: str) -> dict[str, Any] | None:
        """Load task state dict by ``task_id``, or None if absent."""
        conn = self._connect()
        try:
            row = conn.execute(
                "SELECT state_json FROM tasks WHERE task_id = ?",
                (task_id,),
            ).fetchone()
        finally:
            conn.close()
        if row is None:
            return None
        data = json.loads(str(row["state_json"]))
        return data if isinstance(data, dict) else None

    def list_tasks(self, *, repo_path: str | Path | None = None) -> list[dict[str, Any]]:
        """List all persisted task state dicts, optionally scoped to ``repo_path``."""
        conn = self._connect()
        try:
            if repo_path is not None:
                rows = conn.execute(
                    "SELECT state_json FROM tasks WHERE repo_path = ? ORDER BY task_id",
                    (str(Path(repo_path).resolve()),),
                ).fetchall()
            else:
                rows = conn.execute(
                    "SELECT state_json FROM tasks ORDER BY task_id"
                ).fetchall()
        finally:
            conn.close()
        results: list[dict[str, Any]] = []
        for row in rows:
            try:
                data = json.loads(str(row["state_json"]))
            except json.JSONDecodeError:
                continue
            if isinstance(data, dict) and data.get("task_id"):
                results.append(data)
        return results

    def migrate_legacy_state_dir(
        self, legacy_dir: Path, *, repo_path: str | Path | None = None,
        fence_scope: str | None = None, fence_owner_id: str | None = None, now: float | None = None,
    ) -> int:
        """One-time read-only import of legacy ``*/state.json`` files (never deletes sources)."""
        if not legacy_dir.is_dir():
            return 0
        imported = 0
        ts = time.time()
        conn = self._connect()
        try:
            for src in sorted(legacy_dir.glob("*/state.json")):
                src_key = str(src.resolve())
                already = conn.execute(
                    "SELECT 1 FROM migrations WHERE source_path = ?",
                    (src_key,),
                ).fetchone()
                if already is not None:
                    continue
                try:
                    raw = json.loads(src.read_text(encoding="utf-8"))
                except (OSError, json.JSONDecodeError):
                    continue
                if not isinstance(raw, dict) or not raw.get("task_id"):
                    continue
                task_id = str(raw["task_id"])
                repo_str = str(Path(repo_path).resolve()) if repo_path is not None else str(raw.get("repo_root") or "")
                conn.execute("BEGIN IMMEDIATE")
                self._check_fence(conn, fence_scope, fence_owner_id, now)  # // CHANGED
                existing = conn.execute(
                    "SELECT 1 FROM tasks WHERE task_id = ?",
                    (task_id,),
                ).fetchone()
                if existing is None:
                    conn.execute(
                        "INSERT INTO tasks (task_id, repo_path, state_json, updated_at) "
                        "VALUES (?, ?, ?, ?)",
                        (task_id, repo_str, json.dumps(raw, ensure_ascii=False, separators=(",", ":")), ts),
                    )
                    imported += 1
                conn.execute(
                    "INSERT OR REPLACE INTO migrations (source_path, imported_at) VALUES (?, ?)",
                    (src_key, ts),
                )
                conn.execute("COMMIT")
        except sqlite3.OperationalError as exc:  # // CHANGED
            if conn.in_transaction:
                conn.execute("ROLLBACK")
            if "locked" not in str(exc).lower() and "busy" not in str(exc).lower():
                raise
            raise LeaseContentionError(
                str(self.db_path), owner_id="sqlite-busy", host_pid=0, expires_at=0.0,
            ) from exc
        except Exception:
            if conn.in_transaction:
                conn.execute("ROLLBACK")
            raise
        finally:
            conn.close()
        return imported

    # --- single-use authorization nonces -------------------------------
    def is_nonce_consumed(self, nonce: str) -> bool:
        """Return True if ``nonce`` was already consumed."""
        conn = self._connect()
        try:
            row = conn.execute(
                "SELECT 1 FROM used_nonces WHERE nonce = ?",
                (nonce,),
            ).fetchone()
            return row is not None
        finally:
            conn.close()

    def consume_nonce(self, nonce: str) -> bool:
        """Atomically mark ``nonce`` as consumed; returns False if already consumed."""
        ts = time.time()
        conn = self._connect()
        try:
            conn.execute("BEGIN IMMEDIATE")
            cur = conn.execute(
                "INSERT OR IGNORE INTO used_nonces (nonce, consumed_at) VALUES (?, ?)",
                (nonce, ts),
            )
            conn.execute("COMMIT")
            return cur.rowcount > 0
        except sqlite3.OperationalError as exc:
            if conn.in_transaction:
                conn.execute("ROLLBACK")
            raise LeaseContentionError(
                "used_nonces",
                owner_id="sqlite-busy",
                host_pid=0,
                expires_at=0.0,
            ) from exc
        except Exception:
            if conn.in_transaction:
                conn.execute("ROLLBACK")
            raise
        finally:
            conn.close()
