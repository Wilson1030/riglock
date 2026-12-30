"""Dual-mode Orchestrator Bridge SPI, 3-level zero-config self-discovery,
and portable Bot SOUL/Skill mount bundle exporter.

Strict compliance guardrails:
- NEVER reads ~/.claude, ~/.codex, browser cookies, or subscription tokens.
- NEVER rotates accounts or drives consumer subscription CLIs.
- Mode A supports only public Orca CLI, official paid API endpoints, or local Ollama.
- Mode B never performs network calls or spawns vendor CLIs; it prepares a deterministic
  dispatch packet so closed Bot hosts execute using their own native subagent tools.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Protocol, runtime_checkable

from riglock.detect import API_KEY_ENV_VARS, detect_api_keys
from riglock.dispatch_policy import build_handoff_capsule, model_family, write_handoff_capsule
from riglock.policy.env import scrubbed_env
from riglock.solver import TIER_EFFORT, TIER_ROLES, TIERS
from riglock.storage.store import StateStore

LOGICAL_TIERS: tuple[str, ...] = tuple(t.removeprefix("TIER_") for t in TIERS)

_TIER_CANONICAL: dict[str, str] = {
    name.removeprefix("TIER_"): name for name in TIERS
}
_TIER_CANONICAL.update({name: name for name in TIERS})

HOST_PROFILES_TABLE = "host_profiles"
BRIDGE_SCHEMA = "riglock-bridge-packet-v1"
HOST_PROFILE_SCHEMA = "riglock-host-profile-v1"
MOUNT_BUNDLE_SCHEMA = "riglock-bot-mount-v1"

# Explicit allowlist of Mode A driver kinds (zero consumer subscription CLI drivers).
ALLOWED_MODE_A_DRIVERS: frozenset[str] = frozenset({"orca", "official_api", "ollama"})
FORBIDDEN_DRIVER_PATTERNS: tuple[str, ...] = (
    "claude",
    "codex",
    "cursor",
    "cookie",
    "oauth",
    "subscription",
)

# Built-in Level-1 host fingerprints (matched strictly against clientInfo.name).
_KNOWN_HOST_ALIASES: tuple[tuple[str, str], ...] = (
    ("orca", "orca"),
    ("rex", "rex"),
    ("openbot", "openbot"),
    ("openclaw", "openclaw"),
    ("openmanus", "openmanus"),
    ("manus", "openmanus"),
    ("zed", "zed"),
    ("vscode", "vscode"),
    ("vs code", "vscode"),
    ("generic", "generic"),
)


class BridgeError(RuntimeError):
    """Structured error raised by Bridge SPI validation or dispatch."""

    def __init__(self, code: str, message: str, **extra: Any) -> None:
        super().__init__(message)
        self.code = code
        self.extra = extra


def normalize_tier(tier: str) -> str:
    """Normalize a logical tier name (e.g. ``BUILD`` or ``TIER_BUILD``) to canonical ``TIER_*``."""
    raw = str(tier or "").strip().upper()
    canonical = _TIER_CANONICAL.get(raw)
    if canonical is None:
        raise BridgeError(
            "INVALID_TIER",
            f"Unknown logical tier {tier!r}. Expected one of: {', '.join(LOGICAL_TIERS)}.",
            valid_tiers=list(LOGICAL_TIERS),
        )
    return canonical


def logical_tier_name(tier: str) -> str:
    """Return short logical tier name (e.g. ``BUILD``) without ``TIER_`` prefix."""
    return normalize_tier(tier).removeprefix("TIER_")


# ---------------------------------------------------------------------------
# WorkerDriver SPI (Mode A)
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class DispatchRequest:
    """Standard request passed to a Mode A WorkerDriver."""

    task_id: str
    tier: str
    mapped_model: str
    effort: str
    worktree: str
    spec_file: str
    handoff_capsule: Mapping[str, Any]
    timeout_sec: float = 300.0
    metadata: Mapping[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class DispatchResult:
    """Standard result returned by a Mode A WorkerDriver."""

    ok: bool
    driver: str
    task_id: str
    dispatch_id: str = ""
    status: str = "completed"
    output: str = ""
    error: str = ""
    raw: Mapping[str, Any] = field(default_factory=dict)


@runtime_checkable
class WorkerDriver(Protocol):
    """Minimal SPI implemented by active Mode A orchestrator drivers."""

    @property
    def driver_kind(self) -> str: ...

    def validate_config(self) -> None: ...

    def dispatch(self, request: DispatchRequest) -> DispatchResult: ...


def _assert_safe_driver_name(name: str) -> None:
    low = str(name or "").strip().lower()
    if low not in ALLOWED_MODE_A_DRIVERS:
        raise BridgeError(
            "FORBIDDEN_DRIVER",
            f"Driver {name!r} is not in the allowed Mode A set {sorted(ALLOWED_MODE_A_DRIVERS)}.",
        )


def _assert_no_forbidden_executable(executable: str) -> None:
    base = Path(str(executable or "")).name.lower()
    for pat in FORBIDDEN_DRIVER_PATTERNS:
        if pat in base:
            raise BridgeError(
                "COMPLIANCE_VIOLATION",
                f"Refusing to invoke disallowed executable {executable!r} (matched {pat!r}).",
            )


class OrcaCLIDriver:
    """Mode A driver invoking the public ``orca`` CLI orchestration surface."""

    driver_kind = "orca"

    def __init__(
        self,
        *,
        executable: str = "orca",
        runner: Callable[..., subprocess.CompletedProcess[str]] | None = None,
    ) -> None:
        self.executable = executable
        self._runner = runner or subprocess.run

    def validate_config(self) -> None:
        _assert_safe_driver_name(self.driver_kind)
        _assert_no_forbidden_executable(self.executable)
        if not self.executable or not self.executable.strip():
            raise BridgeError("INVALID_DRIVER_CONFIG", "Orca executable path must be non-empty.")

    def dispatch(self, request: DispatchRequest) -> DispatchResult:
        self.validate_config()
        canonical_tier = normalize_tier(request.tier)
        if not request.worktree or not request.spec_file:
            raise BridgeError("INVALID_DISPATCH_REQUEST", "worktree and spec_file are required.")
        argv = [
            self.executable,
            "orchestration",
            "worker-start",
            "--spec",
            str(request.spec_file),
            "--worktree",
            str(request.worktree),
            "--model",
            str(request.mapped_model),
            "--effort",
            str(request.effort),
            "--json",
        ]
        try:
            proc = self._runner(
                argv,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=max(1.0, float(request.timeout_sec)),
                check=False,
                env=scrubbed_env(),
            )
        except (OSError, subprocess.TimeoutExpired) as exc:
            return DispatchResult(
                ok=False,
                driver=self.driver_kind,
                task_id=request.task_id,
                status="error",
                error=str(exc),
                raw={"tier": canonical_tier},
            )
        if proc.returncode != 0:
            return DispatchResult(
                ok=False,
                driver=self.driver_kind,
                task_id=request.task_id,
                status="failed",
                output=(proc.stdout or "").strip(),
                error=(proc.stderr or proc.stdout or f"exit {proc.returncode}").strip(),
                raw={"exit_code": proc.returncode, "tier": canonical_tier},
            )
        parsed: dict[str, Any] = {}
        raw_out = (proc.stdout or "").strip()
        if raw_out:
            try:
                loaded = json.loads(raw_out)
                if isinstance(loaded, dict):
                    parsed = loaded
            except json.JSONDecodeError:
                parsed = {}
        return DispatchResult(
            ok=True,
            driver=self.driver_kind,
            task_id=request.task_id,
            dispatch_id=str(parsed.get("dispatch_id") or parsed.get("dispatchId") or ""),
            status=str(parsed.get("status") or "dispatched"),
            output=raw_out,
            raw=parsed,
        )


class OfficialAPIDriver:
    """Mode A abstraction for official paid API providers (presence-only key check)."""

    driver_kind = "official_api"

    def __init__(
        self,
        *,
        provider: str,
        api_key_env: str,
        endpoint: str = "",
        transport: Callable[[DispatchRequest], DispatchResult] | None = None,
        env: Mapping[str, str] | None = None,
    ) -> None:
        self.provider = str(provider or "").strip().lower()
        self.api_key_env = str(api_key_env or "").strip()
        self.endpoint = str(endpoint or "").strip()
        self._transport = transport
        self._env = env

    def validate_config(self) -> None:
        _assert_safe_driver_name(self.driver_kind)
        if not self.provider:
            raise BridgeError("INVALID_DRIVER_CONFIG", "OfficialAPIDriver requires a provider name.")
        if self.api_key_env not in API_KEY_ENV_VARS:
            raise BridgeError(
                "UNSUPPORTED_API_KEY_ENV",
                f"api_key_env {self.api_key_env!r} must be in known official env names: {API_KEY_ENV_VARS}.",
            )
        source = os.environ if self._env is None else self._env
        if self.api_key_env not in source:
            raise BridgeError(
                "MISSING_API_KEY_PRESENCE",
                f"Environment variable {self.api_key_env} is not present (value was not read).",
            )

    def dispatch(self, request: DispatchRequest) -> DispatchResult:
        self.validate_config()
        if self._transport is None:
            raise BridgeError(
                "NO_TRANSPORT_CONFIGURED",
                "OfficialAPIDriver requires an explicit transport callable; RigLock kernel never makes implicit network calls.",
            )
        return self._transport(request)


class OllamaDriver:
    """Mode A driver targeting a local Ollama daemon (loopback-only URL validation)."""

    driver_kind = "ollama"

    def __init__(
        self,
        *,
        base_url: str = "http://127.0.0.1:11434",
        transport: Callable[[DispatchRequest], DispatchResult] | None = None,
    ) -> None:
        self.base_url = str(base_url or "").strip().rstrip("/")
        self._transport = transport

    def validate_config(self) -> None:
        _assert_safe_driver_name(self.driver_kind)
        if not re.fullmatch(r"https?://(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:/.*)?", self.base_url):
            raise BridgeError(
                "NON_LOOPBACK_OLLAMA_URL",
                f"OllamaDriver only permits loopback URLs; got {self.base_url!r}.",
            )

    def dispatch(self, request: DispatchRequest) -> DispatchResult:
        self.validate_config()
        if self._transport is None:
            raise BridgeError(
                "NO_TRANSPORT_CONFIGURED",
                "OllamaDriver requires an explicit transport callable; RigLock kernel never makes implicit network calls.",
            )
        return self._transport(request)


def create_mode_a_driver(kind: str, **kwargs: Any) -> WorkerDriver:
    """Factory returning a validated Mode A driver or failing closed."""
    norm = str(kind or "").strip().lower()
    _assert_safe_driver_name(norm)
    driver: WorkerDriver
    if norm == "orca":
        driver = OrcaCLIDriver(**kwargs)
    elif norm == "official_api":
        driver = OfficialAPIDriver(**kwargs)
    elif norm == "ollama":
        driver = OllamaDriver(**kwargs)
    else:  # pragma: no cover - guarded by _assert_safe_driver_name
        raise BridgeError("FORBIDDEN_DRIVER", f"Unsupported driver: {kind!r}")
    driver.validate_config()
    return driver


# ---------------------------------------------------------------------------
# Host profile storage in StateStore (SQLite WAL)
# ---------------------------------------------------------------------------


def _ensure_host_profiles_table(store: StateStore) -> None:
    conn = store._connect()
    try:
        conn.execute(
            f"""
            CREATE TABLE IF NOT EXISTS {HOST_PROFILES_TABLE} (
                host_name TEXT PRIMARY KEY,
                profile_json TEXT NOT NULL,
                updated_at REAL NOT NULL
            )
            """
        )
    finally:
        conn.close()


def save_host_profile(store: StateStore, profile: Mapping[str, Any]) -> dict[str, Any]:
    """Persist a host profile dict in SQLite WAL state store."""
    import time

    _ensure_host_profiles_table(store)
    host_name = str(profile.get("host_name") or "").strip().lower()
    if not host_name:
        raise BridgeError("INVALID_HOST_NAME", "host_name must be a non-empty string.")
    record = dict(profile)
    record["schema"] = HOST_PROFILE_SCHEMA
    record["host_name"] = host_name
    payload = json.dumps(record, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    conn = store._connect()
    try:
        conn.execute("BEGIN IMMEDIATE")
        conn.execute(
            f"INSERT OR REPLACE INTO {HOST_PROFILES_TABLE} (host_name, profile_json, updated_at) VALUES (?, ?, ?)",
            (host_name, payload, time.time()),
        )
        conn.execute("COMMIT")
    except Exception:
        if conn.in_transaction:
            conn.execute("ROLLBACK")
        raise
    finally:
        conn.close()
    return record


def load_host_profile(store: StateStore, host_name: str) -> dict[str, Any] | None:
    """Load a persisted host profile by normalized name, or None."""
    _ensure_host_profiles_table(store)
    key = str(host_name or "").strip().lower()
    if not key:
        return None
    conn = store._connect()
    try:
        row = conn.execute(
            f"SELECT profile_json FROM {HOST_PROFILES_TABLE} WHERE host_name = ?",
            (key,),
        ).fetchone()
    finally:
        conn.close()
    if row is None:
        return None
    loaded = json.loads(str(row["profile_json"]))
    return loaded if isinstance(loaded, dict) else None


def list_host_profiles(store: StateStore) -> list[dict[str, Any]]:
    """Return all persisted host profiles sorted by host_name."""
    _ensure_host_profiles_table(store)
    conn = store._connect()
    try:
        rows = conn.execute(
            f"SELECT profile_json FROM {HOST_PROFILES_TABLE} ORDER BY host_name"
        ).fetchall()
    finally:
        conn.close()
    out: list[dict[str, Any]] = []
    for row in rows:
        try:
            loaded = json.loads(str(row["profile_json"]))
            if isinstance(loaded, dict):
                out.append(loaded)
        except json.JSONDecodeError:
            continue
    return out


# ---------------------------------------------------------------------------
# 3-Level Zero-Config Self-Discovery & 0-Token Rule Scorer
# ---------------------------------------------------------------------------


def _score_model_descriptor(item: Mapping[str, Any] | str) -> dict[str, Any]:
    """Compute 0-token heuristic capability scores for a host-declared model/subagent."""
    if isinstance(item, str):
        name = item.strip()
        caps: dict[str, Any] = {}
    else:
        name = str(item.get("model") or item.get("name") or item.get("id") or "").strip()
        caps = dict(item.get("capabilities") or {}) if isinstance(item.get("capabilities"), Mapping) else {}
        if "effort" in item and "effort" not in caps:
            caps["effort"] = item["effort"]
        if "tier_hint" in item and "tier_hint" not in caps:
            caps["tier_hint"] = item["tier_hint"]
    low = name.lower()
    fam = model_family(name)

    strength = 50
    speed = 50
    search = 0
    if any(k in low for k in ("opus", "o3", "o1", "pro", "ultra", "gpt-5", "gpt-6", "r1", "reasoner", "heavy")):
        strength += 35
        speed -= 15
    elif any(k in low for k in ("sonnet", "codex", "medium", "plus", "chat", "hydrogen", "helium")):
        strength += 18
        speed += 5
    elif any(k in low for k in ("haiku", "mini", "nano", "flash", "lite", "small", "tiny", "fast")):
        strength -= 10
        speed += 35
    if any(k in low for k in ("grok", "search", "web", "perplexity", "sonar")) or caps.get("web_search"):
        search = 40
    if isinstance(caps.get("strength"), (int, float)):
        strength = int(caps["strength"])
    if isinstance(caps.get("speed"), (int, float)):
        speed = int(caps["speed"])

    return {
        "name": name,
        "family": fam,
        "strength": strength,
        "speed": speed,
        "search": search,
        "effort": str(caps.get("effort") or "").strip().lower(),
        "tier_hint": str(caps.get("tier_hint") or "").strip().upper(),
    }


def score_models_to_tiers(
    models: Sequence[Mapping[str, Any] | str],
    *,
    can_select_model: bool = True,
) -> dict[str, Any]:
    """Deterministically map host-declared models to the 8 logical RigLock tiers (0 tokens).

    Handles Level 3 graceful collapse when only 1 model exists or ``can_select_model`` is False.
    """
    scored = [_score_model_descriptor(m) for m in models]
    scored = [s for s in scored if s["name"]]
    if not scored:
        scored = [_score_model_descriptor("default")]

    distinct_names = sorted({s["name"] for s in scored})
    collapsed = (not can_select_model) or len(distinct_names) == 1

    if collapsed:
        chosen = scored[0]
        mapping = {
            tier: {
                "model": chosen["name"],
                "family": chosen["family"],
                "effort": chosen["effort"] or TIER_EFFORT[tier],
                "role": TIER_ROLES[tier],
            }
            for tier in TIERS
        }
        return {
            "tier_mode": "collapsed",
            "audit_orthogonality": "same_family",
            "tiers": mapping,
        }

    by_strength = sorted(scored, key=lambda s: (-s["strength"], -s["speed"], s["name"]))
    by_speed = sorted(scored, key=lambda s: (-s["speed"], -s["strength"], s["name"]))
    by_search = sorted(scored, key=lambda s: (-s["search"], -s["strength"], s["name"]))

    builder = by_strength[min(1, len(by_strength) - 1)]
    # Prefer distinct vendor family for VERIFY / AUDIT when available.
    orthogonal_candidates = [
        s for s in by_strength if s["family"] != builder["family"] and s["family"] != "unknown"
    ]
    auditor = orthogonal_candidates[0] if orthogonal_candidates else by_strength[0]
    verifier = (
        orthogonal_candidates[min(1, len(orthogonal_candidates) - 1)]
        if orthogonal_candidates
        else by_strength[0]
    )

    defaults: dict[str, dict[str, Any]] = {
        "TIER_ORCHESTRATE": by_strength[0],
        "TIER_RECON": by_speed[0],
        "TIER_BUILD_LIGHT": by_speed[0],
        "TIER_BUILD": builder,
        "TIER_CORE": by_strength[0],
        "TIER_VERIFY": verifier,
        "TIER_AUDIT": auditor,
        "TIER_RESEARCH_EXTERNAL": by_search[0],
    }

    # Respect explicit tier_hint declarations if provided by the host.
    for entry in scored:
        hint = entry["tier_hint"]
        if hint in _TIER_CANONICAL:
            defaults[_TIER_CANONICAL[hint]] = entry

    b_fam = defaults["TIER_BUILD"]["family"]
    a_fam = defaults["TIER_AUDIT"]["family"]
    orthogonality = (
        "orthogonal"
        if b_fam != "unknown" and a_fam != "unknown" and b_fam != a_fam
        else "same_family"
    )

    mapping = {
        tier: {
            "model": defaults[tier]["name"],
            "family": defaults[tier]["family"],
            "effort": defaults[tier]["effort"] or TIER_EFFORT[tier],
            "role": TIER_ROLES[tier],
        }
        for tier in TIERS
    }
    return {
        "tier_mode": "multi_tier",
        "audit_orthogonality": orthogonality,
        "tiers": mapping,
    }


def _match_known_host(client_name: str) -> str | None:
    low = str(client_name or "").strip().lower()
    if not low:
        return None
    for needle, host in _KNOWN_HOST_ALIASES:
        if needle in low:
            return host
    return None


def discover_host_level1(
    client_info_name: str = "",
    *,
    env: Mapping[str, str] | None = None,
    store: StateStore | None = None,
) -> dict[str, Any]:
    """Level 1 zero-config self-discovery using MCP clientInfo.name and presence-only env booleans.

    NEVER reads secret values, credential files, ~/.claude, ~/.codex, or browser cookies.
    """
    matched_host = _match_known_host(client_info_name)
    key_presence = detect_api_keys(env=env)
    present_keys = sorted(k for k, v in key_presence.items() if v)
    persisted = load_host_profile(store, matched_host) if (store is not None and matched_host) else None
    if persisted is None and store is not None and client_info_name.strip():
        persisted = load_host_profile(store, client_info_name.strip().lower())

    if persisted is not None:
        return {
            "level": 2,
            "host_name": persisted["host_name"],
            "matched": True,
            "mode": persisted.get("mode", "mode_b"),
            "tier_mode": persisted.get("tier_mode", "collapsed"),
            "audit_orthogonality": persisted.get("audit_orthogonality", "same_family"),
            "api_key_presence": key_presence,
            "present_key_names": present_keys,
            "needs_registration": False,
            "profile": persisted,
        }

    if matched_host is not None:
        mode = "mode_a" if matched_host == "orca" else "mode_b"
        return {
            "level": 1,
            "host_name": matched_host,
            "matched": True,
            "mode": mode,
            "tier_mode": "multi_tier" if len(present_keys) >= 2 else "collapsed",
            "audit_orthogonality": "orthogonal" if len(present_keys) >= 2 else "same_family",
            "api_key_presence": key_presence,
            "present_key_names": present_keys,
            "needs_registration": False,
            "profile": None,
        }

    return {
        "level": 3,
        "host_name": str(client_info_name or "unknown").strip().lower() or "unknown",
        "matched": False,
        "mode": "mode_b",
        "tier_mode": "collapsed",
        "audit_orthogonality": "same_family",
        "api_key_presence": key_presence,
        "present_key_names": present_keys,
        "needs_registration": True,
        "registration_hint": "Call riglock_register_host with available model/subagent names to enable 8-tier routing.",
        "profile": None,
    }


def register_host(
    store: StateStore,
    host_name: str,
    models: Sequence[Mapping[str, Any] | str] = (),
    *,
    capabilities: Mapping[str, Any] | None = None,
    mode: str = "mode_b",
) -> dict[str, Any]:
    """Level 2 host self-registration: score models -> 8 tiers and persist to StateStore."""
    clean_name = str(host_name or "").strip().lower()
    if not clean_name:
        raise BridgeError("INVALID_HOST_NAME", "host_name is required.")
    caps = dict(capabilities or {})
    can_select = bool(caps.get("can_select_model", True))
    can_resume = bool(caps.get("can_resume", False))
    native_worktree = bool(caps.get("native_worktree", False))
    scored = score_models_to_tiers(models, can_select_model=can_select)
    profile: dict[str, Any] = {
        "schema": HOST_PROFILE_SCHEMA,
        "host_name": clean_name,
        "mode": "mode_a" if str(mode).lower() == "mode_a" else "mode_b",
        "capabilities": {
            "can_select_model": can_select,
            "can_resume": can_resume,
            "native_worktree": native_worktree,
        },
        "models": [
            str(m if isinstance(m, str) else (m.get("model") or m.get("name") or m.get("id") or "")).strip()
            for m in models
        ],
        "tier_mode": scored["tier_mode"],
        "audit_orthogonality": scored["audit_orthogonality"],
        "tiers": scored["tiers"],
    }
    saved = save_host_profile(store, profile)
    return {"status": "ok", "profile": saved}


def set_host_tier(
    store: StateStore,
    host_name: str,
    tier: str,
    model: str,
    *,
    effort: str = "",
) -> dict[str, Any]:
    """Override a single logical tier mapping for a registered host profile."""
    clean_name = str(host_name or "").strip().lower()
    if not clean_name:
        raise BridgeError("INVALID_HOST_NAME", "host_name is required.")
    canonical_tier = normalize_tier(tier)
    clean_model = str(model or "").strip()
    if not clean_model:
        raise BridgeError("INVALID_MODEL", "model must be a non-empty string.")

    profile = load_host_profile(store, clean_name)
    if profile is None:
        base = score_models_to_tiers([clean_model], can_select_model=True)
        profile = {
            "schema": HOST_PROFILE_SCHEMA,
            "host_name": clean_name,
            "mode": "mode_b",
            "capabilities": {"can_select_model": True, "can_resume": False, "native_worktree": False},
            "models": [clean_model],
            "tier_mode": base["tier_mode"],
            "audit_orthogonality": base["audit_orthogonality"],
            "tiers": base["tiers"],
        }

    tiers_map = dict(profile.get("tiers") or {})
    tiers_map[canonical_tier] = {
        "model": clean_model,
        "family": model_family(clean_model),
        "effort": str(effort or TIER_EFFORT[canonical_tier]).strip().lower(),
        "role": TIER_ROLES[canonical_tier],
    }
    profile["tiers"] = tiers_map

    # Recompute tier_mode and audit_orthogonality after override.
    unique_models = {
        str(entry.get("model") or "")
        for entry in tiers_map.values()
        if isinstance(entry, Mapping) and entry.get("model")
    }
    profile["tier_mode"] = "multi_tier" if len(unique_models) > 1 else "collapsed"
    b_fam = str((tiers_map.get("TIER_BUILD") or {}).get("family") or "unknown")
    a_fam = str((tiers_map.get("TIER_AUDIT") or {}).get("family") or "unknown")
    profile["audit_orthogonality"] = (
        "orthogonal" if b_fam != "unknown" and a_fam != "unknown" and b_fam != a_fam else "same_family"
    )
    saved = save_host_profile(store, profile)
    return {
        "status": "ok",
        "host_name": clean_name,
        "tier": canonical_tier,
        "entry": saved["tiers"][canonical_tier],
        "tier_mode": saved["tier_mode"],
        "audit_orthogonality": saved["audit_orthogonality"],
    }


# ---------------------------------------------------------------------------
# Mode B: Host-Native Dispatch Packet + isolated git worktree fallback
# ---------------------------------------------------------------------------


def _git(repo: Path, *args: str, check: bool = False) -> subprocess.CompletedProcess[str]:
    proc = subprocess.run(
        ["git", *args],
        cwd=str(repo),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
        env=scrubbed_env(),
    )
    if check and proc.returncode != 0:
        raise BridgeError("GIT_FAILED", f"git {' '.join(args)} failed: {(proc.stderr or proc.stdout).strip()}")
    return proc


def _resolve_or_create_worktree(
    repo: Path,
    task_id: str,
    *,
    worktree_dir: Path | None = None,
    create_worktree: bool = True,
) -> Path:
    """Resolve an existing isolated git worktree or create one as Mode B fallback."""
    safe_id = re.sub(r"[^A-Za-z0-9._-]+", "-", str(task_id).strip()).strip("-") or "task"
    target = (
        worktree_dir.expanduser().resolve()
        if worktree_dir is not None
        else (repo.parent / f".riglock-wt-{safe_id}").resolve()
    )
    if target.exists() and (target / ".git").exists():
        return target
    if not create_worktree:
        return repo.resolve()
    branch = f"riglock/{safe_id}"
    # If branch exists, attach worktree without recreating branch.
    branch_exists = _git(repo, "show-ref", "--verify", f"refs/heads/{branch}").returncode == 0
    if branch_exists:
        _git(repo, "worktree", "add", str(target), branch, check=True)
    else:
        _git(repo, "worktree", "add", "-b", branch, str(target), "HEAD", check=True)
    return target


def build_dispatch_packet(
    repo: str | Path,
    *,
    task_id: str,
    tier: str = "BUILD",
    goal: str,
    allowed_paths: Sequence[str] = (),
    verify_commands: Sequence[str] = (),
    risk: str = "standard",
    host_name: str = "",
    store: StateStore | None = None,
    worktree_dir: str | Path | None = None,
    create_worktree: bool = True,
    output_dir: str | Path | None = None,
    notes: Sequence[str] = (),
) -> dict[str, Any]:
    """Build a deterministic Mode B Host-Native Dispatch Packet.

    Returns ``{schema, task_id, worktree, tier, mapped_model, effort, spec_file,
    handoff_capsule, handoff_capsule_path, tier_mode, audit_orthogonality, allowed_paths}``.
    """
    repo_path = Path(repo).expanduser().resolve()
    canonical_tier = normalize_tier(tier)
    short_tier = logical_tier_name(canonical_tier)
    clean_task_id = str(task_id or "").strip()
    if not clean_task_id:
        raise BridgeError("MISSING_TASK_ID", "task_id is required.")

    profile = load_host_profile(store, host_name) if (store is not None and host_name) else None
    if profile is not None:
        tiers_map = profile.get("tiers") or {}
        entry = tiers_map.get(canonical_tier) or {}
        mapped_model = str(entry.get("model") or "default")
        effort = str(entry.get("effort") or TIER_EFFORT[canonical_tier])
        tier_mode = str(profile.get("tier_mode") or "collapsed")
        audit_orthogonality = str(profile.get("audit_orthogonality") or "same_family")
    else:
        mapped_model = "default"
        effort = TIER_EFFORT[canonical_tier]
        tier_mode = "collapsed"
        audit_orthogonality = "same_family"

    wt_path = _resolve_or_create_worktree(
        repo_path,
        clean_task_id,
        worktree_dir=Path(worktree_dir) if worktree_dir is not None else None,
        create_worktree=create_worktree,
    )

    head_sha = _git(wt_path, "rev-parse", "HEAD").stdout.strip() or "0" * 40
    norm_paths = sorted(str(p).replace("\\", "/") for p in allowed_paths)

    capsule = build_handoff_capsule(
        task_id=clean_task_id,
        repo_root=wt_path.as_posix(),
        head_sha=head_sha,
        goal=goal,
        allowed_paths=norm_paths,
        verify_commands=verify_commands,
        risk=risk,
        builder_family=mapped_model,
        required_auditor_orthogonality=(str(risk).lower() == "high" and audit_orthogonality == "orthogonal"),
        notes=notes,
    )

    pkt_dir = (
        Path(output_dir).expanduser().resolve()
        if output_dir is not None
        else (repo_path / ".riglock" / "dispatch" / clean_task_id)
    )
    pkt_dir.mkdir(parents=True, exist_ok=True)
    spec_path = pkt_dir / "spec.md"
    capsule_path = pkt_dir / "handoff_capsule.json"

    scope_lines = "\n".join(f"- `{p}`" for p in norm_paths) if norm_paths else "- (unrestricted — declare before commit)"
    cmd_lines = "\n".join(f"- `{c}`" for c in verify_commands) if verify_commands else "- `riglock check`"
    spec_content = (
        f"# Task Spec: {clean_task_id}\n\n"
        f"- **Tier**: `{canonical_tier}` (`{short_tier}`)\n"
        f"- **Mapped Model / Effort**: `{mapped_model}` / `{effort}`\n"
        f"- **Tier Mode**: `{tier_mode}`\n"
        f"- **Audit Orthogonality**: `{audit_orthogonality}`\n"
        f"- **Risk**: `{str(risk).lower()}`\n"
        f"- **Base HEAD**: `{head_sha}`\n"
        f"- **Worktree**: `{wt_path.as_posix()}`\n\n"
        f"## Goal\n{str(goal).strip()}\n\n"
        f"## Locked Scope\n{scope_lines}\n\n"
        f"## Verification Commands\n{cmd_lines}\n\n"
        f"## Completion\n"
        f"Execute inside the isolated worktree above, stay strictly inside Locked Scope, "
        f"and return changes to `riglock gate` for deterministic verification.\n"
    )
    spec_path.write_text(spec_content, encoding="utf-8", newline="\n")
    write_handoff_capsule(capsule_path, capsule)

    return {
        "schema": BRIDGE_SCHEMA,
        "task_id": clean_task_id,
        "worktree": wt_path.as_posix(),
        "tier": canonical_tier,
        "logical_tier": short_tier,
        "mapped_model": mapped_model,
        "effort": effort,
        "spec_file": spec_path.as_posix(),
        "handoff_capsule_path": capsule_path.as_posix(),
        "handoff_capsule": capsule,
        "tier_mode": tier_mode,
        "audit_orthogonality": audit_orthogonality,
        "allowed_paths": norm_paths,
        "risk": str(risk).lower(),
    }


# ---------------------------------------------------------------------------
# Portable Bot SOUL / Skill Mount Bundle
# ---------------------------------------------------------------------------


def build_bot_mount_bundle(
    *,
    host_name: str = "generic",
    repo_root: str = ".",
) -> dict[str, Any]:
    """Generate a portable SOUL.md + SKILL.md + MCP config snippet for any Bot host."""
    clean_host = str(host_name or "generic").strip().lower()
    posix_repo = str(repo_root or ".").replace("\\", "/")
    soul_md = (
        f"# RigLock Chief of Staff Overlay ({clean_host})\n\n"
        "You are operating with RigLock mounted as your deterministic control plane.\n"
        "- Register your available model/subagent names once via `riglock_register_host`.\n"
        "- Before editing code, acquire a scope claim via `riglock_claim_scope`.\n"
        "- Dispatch bounded tasks using Mode B packets (`worktree`, `spec_file`, `handoff_capsule`).\n"
        "- Verify every change through `verify_change` / `riglock check` before landing via `riglock_land_check`.\n"
        "- Never bypass scope locks, tests, or signed policy tickets.\n"
    )
    skill_md = (
        "---\n"
        "name: riglock-control-plane\n"
        "description: Deterministic worktree isolation, 8-tier routing, scope claims, and gate verification via RigLock MCP.\n"
        "---\n\n"
        "# RigLock Control Plane Skill\n\n"
        "1. On first connect, call `riglock_register_host` with your host name and available models.\n"
        "2. Before writing files, call `riglock_claim_scope` with `(owner, issue_or_pr, paths, ttl_sec)`.\n"
        "3. Execute the task inside the assigned isolated `git worktree`.\n"
        "4. Call `verify_change` and resolve any reported minimal counterexample.\n"
        "5. Before merging to `main`, call `riglock_land_check` to verify conflict-free speculative merge.\n"
    )
    mcp_config = {
        "mcpServers": {
            "riglock": {
                "command": "riglock",
                "args": ["mcp", "--repo", posix_repo],
            }
        }
    }
    return {
        "schema": MOUNT_BUNDLE_SCHEMA,
        "host_name": clean_host,
        "files": {
            "SOUL.riglock.md": soul_md,
            "skills/riglock-control-plane/SKILL.md": skill_md,
            "mcp.riglock.json": json.dumps(mcp_config, indent=2, sort_keys=True) + "\n",
        },
    }


def export_bot_mount_bundle(
    target_dir: str | Path,
    *,
    host_name: str = "generic",
    repo_root: str = ".",
) -> dict[str, Any]:
    """Write the portable Bot SOUL/Skill/MCP mount bundle to *target_dir* with LF newlines."""
    dest = Path(target_dir).expanduser().resolve()
    bundle = build_bot_mount_bundle(host_name=host_name, repo_root=repo_root)
    written: list[str] = []
    for rel, content in sorted(bundle["files"].items()):
        path = dest / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8", newline="\n")
        written.append(path.as_posix())
    return {
        "schema": MOUNT_BUNDLE_SCHEMA,
        "host_name": bundle["host_name"],
        "target_dir": dest.as_posix(),
        "written": written,
    }
