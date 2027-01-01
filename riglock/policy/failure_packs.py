"""Built-in deterministic Failure Packs for RigLock Stage 2 (v0.5).

Pure standard-library rule packs that evaluate files, staged git index blobs,
or historical git commits deterministically with zero LLM tokens.

Lives in ``riglock.policy`` so both ``riglock.harnesses`` and ``riglock.tasks``
can share pack definitions, state loading, and evaluation without violating
architecture layer boundaries.

Initial 4 packs:
- ``python-pytest``
- ``ts-react``
- ``rust-cli``
- ``windows-git``
"""

from __future__ import annotations

import fnmatch
import hashlib
import json
import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any


@dataclass(frozen=True)
class PackRule:
    """Single deterministic regex-based check inside a Failure Pack."""

    rule_id: str
    pattern: str
    message: str
    file_globs: tuple[str, ...]
    exclude_globs: tuple[str, ...] = ()
    multiline: bool = False
    severity: str = "error"

    def to_dict(self) -> dict[str, Any]:
        return {
            "rule_id": self.rule_id,
            "pattern": self.pattern,
            "message": self.message,
            "file_globs": list(self.file_globs),
            "exclude_globs": list(self.exclude_globs),
            "multiline": self.multiline,
            "severity": self.severity,
        }


@dataclass(frozen=True)
class FailurePack:
    """Immutable definition of a built-in Failure Pack."""

    pack_id: str
    title: str
    description: str
    default_mode: str
    rules: tuple[PackRule, ...]

    def to_dict(self) -> dict[str, Any]:
        return {
            "pack_id": self.pack_id,
            "title": self.title,
            "description": self.description,
            "default_mode": self.default_mode,
            "rules": [r.to_dict() for r in self.rules],
        }


BUILTIN_PACKS: dict[str, FailurePack] = {
    "python-pytest": FailurePack(
        pack_id="python-pytest",
        title="Python / Pytest Guardrails",
        description="Detects swallowed exceptions, unconditional skips, and mutable default arguments.",
        default_mode="shadow",
        rules=(
            PackRule(
                rule_id="PY_BARE_EXCEPT_PASS",
                pattern=r"except(?:\s+Exception)?\s*:\s*\n[ \t]+(?:pass|\.\.\.)\s*$",
                message="Swallowed exception (`except: pass` or `except Exception: pass`) hides failures.",
                file_globs=("*.py",),
                multiline=True,
            ),
            PackRule(
                rule_id="PY_UNCONDITIONAL_SKIP",
                pattern=r"@pytest\.mark\.skip\s*(?:\(\s*\))?\s*$|\bpytest\.skip\s*\(",
                message="Unconditional pytest skip weakens test verification.",
                file_globs=("test_*.py", "*_test.py", "tests/*.py", "tests/**/*.py"),
                multiline=True,
            ),
            PackRule(
                rule_id="PY_MUTABLE_DEFAULT_ARG",
                pattern=r"^[ \t]*def\s+[A-Za-z_]\w*\s*\([^)]*=\s*(?:\[\]|\{\})\s*[,)]",
                message="Mutable default argument (`[]` or `{}`) leaks state across calls.",
                file_globs=("*.py",),
                multiline=True,
            ),
        ),
    ),
    "ts-react": FailurePack(
        pack_id="ts-react",
        title="TypeScript / React Guardrails",
        description="Detects XSS sinks, skipped JS/TS tests, and async useEffect callbacks.",
        default_mode="shadow",
        rules=(
            PackRule(
                rule_id="TS_DANGEROUS_HTML",
                pattern=r"\bdangerouslySetInnerHTML\b",
                message="Use of dangerouslySetInnerHTML introduces XSS risk without sanitization.",
                file_globs=("*.tsx", "*.jsx", "*.ts", "*.js"),
            ),
            PackRule(
                rule_id="TS_SKIPPED_TEST",
                pattern=r"\b(?:test|it|describe)\.skip\s*\(|\bx(?:it|test|describe)\s*\(",
                message="Skipped JS/TS test silently reduces regression coverage.",
                file_globs=("*.test.ts", "*.test.tsx", "*.spec.ts", "*.spec.tsx", "*.test.js", "*.spec.js"),
            ),
            PackRule(
                rule_id="TS_ASYNC_USE_EFFECT",
                pattern=r"\buseEffect\s*\(\s*async\s*\(",
                message="Async callback passed directly to useEffect returns a Promise instead of cleanup.",
                file_globs=("*.tsx", "*.jsx", "*.ts", "*.js"),
            ),
        ),
    ),
    "rust-cli": FailurePack(
        pack_id="rust-cli",
        title="Rust CLI Guardrails",
        description="Detects unwrap(), todo!(), and panic!() in non-test Rust sources.",
        default_mode="shadow",
        rules=(
            PackRule(
                rule_id="RS_UNWRAP_PROD",
                pattern=r"\.unwrap\s*\(\s*\)",
                message="Avoid .unwrap() in production Rust code; propagate errors explicitly.",
                file_globs=("*.rs",),
                exclude_globs=("tests/*.rs", "tests/**/*.rs", "*_test.rs"),
            ),
            PackRule(
                rule_id="RS_TODO_UNIMPLEMENTED",
                pattern=r"\b(?:todo|unimplemented)!\s*\(",
                message="Placeholder todo!()/unimplemented!() will panic at runtime.",
                file_globs=("*.rs",),
                exclude_globs=("tests/*.rs", "tests/**/*.rs", "*_test.rs"),
            ),
            PackRule(
                rule_id="RS_PANIC_PROD",
                pattern=r"\bpanic!\s*\(",
                message="Explicit panic!() in production Rust code should return Result instead.",
                file_globs=("*.rs",),
                exclude_globs=("tests/*.rs", "tests/**/*.rs", "*_test.rs"),
            ),
        ),
    ),
    "windows-git": FailurePack(
        pack_id="windows-git",
        title="Windows / Cross-OS Git Guardrails",
        description="Detects hardcoded .git/hooks paths, Windows-only venv paths, and non-deterministic git diff flags.",
        default_mode="shadow",
        rules=(
            PackRule(
                rule_id="WIN_HARDCODED_GIT_HOOKS",
                pattern=r"""['"]\.git/hooks['"]|['"]\.git['"]\s*/\s*['"]hooks['"]""",
                message="Hardcoded .git/hooks breaks linked worktrees and core.hooksPath; resolve hooks dir via git.",
                file_globs=("*.py", "*.ts", "*.js", "*.sh", "*.ps1"),
                exclude_globs=("tests/*", "tests/**/*", "*/failure_packs.py"),
            ),
            PackRule(
                rule_id="WIN_HARDCODED_VENV_EXE",
                pattern=r"""\.venv[/\\]+Scripts[/\\]+python\.exe""",
                message="Hardcoded .venv/Scripts/python.exe fails on macOS/Linux; use cross-OS venv resolution.",
                file_globs=("*.py", "*.ts", "*.js", "*.sh"),
                exclude_globs=("tests/*", "tests/**/*", "*/failure_packs.py"),
            ),
            PackRule(
                rule_id="WIN_DIFF_UNNORMALIZED_PREFIX",
                pattern=r"""\bgit\s+diff\b(?![^\n]*noprefix=false)""",
                message="Invoke git diff with -c diff.mnemonicPrefix=false -c diff.noprefix=false for deterministic parsing.",
                file_globs=("*.py", "*.sh"),
                exclude_globs=("tests/*", "tests/**/*", "*/failure_packs.py"),
            ),
        ),
    ),
}

PACK_STATE_REL = ".riglock/packs.json"
MAX_PACK_SCAN_BYTES = 512 * 1024


def decode_pack_bytes(raw: bytes) -> str | None:
    """Decode *raw* bytes for Failure Pack scanning, skipping oversized or binary (NUL) blobs."""
    if len(raw) > MAX_PACK_SCAN_BYTES or b"\x00" in raw:
        return None
    return raw.decode("utf-8", errors="replace").replace("\r\n", "\n")


def is_scannable_text(text: str) -> bool:
    """Return True if *text* is within the size cutoff and contains no NUL bytes."""
    return "\x00" not in text and len(text.encode("utf-8", errors="replace")) <= MAX_PACK_SCAN_BYTES


def _normalize_posix(rel_path: str) -> str:
    norm = rel_path.replace("\\", "/")
    while norm.startswith("./"):
        norm = norm[2:]
    return norm.lstrip("/")


def _matches_any_glob(rel_path: str, globs: Sequence[str]) -> bool:
    norm = _normalize_posix(rel_path)
    basename = norm.rsplit("/", 1)[-1]
    for pattern in globs:
        pat = _normalize_posix(pattern)
        if fnmatch.fnmatch(norm, pat) or ("/" not in pat and fnmatch.fnmatch(basename, pat)):
            return True
    return False


def list_packs() -> list[dict[str, Any]]:
    """Return all built-in Failure Packs in deterministic sorted order."""
    return [BUILTIN_PACKS[pid].to_dict() for pid in sorted(BUILTIN_PACKS)]


def get_pack(pack_id: str) -> dict[str, Any]:
    """Return a single built-in Failure Pack dictionary or raise ``KeyError``."""
    pid = str(pack_id or "").strip().lower()
    if pid not in BUILTIN_PACKS:
        raise KeyError(f"Unknown failure pack: {pack_id!r}")
    return BUILTIN_PACKS[pid].to_dict()


def _rule_matches_path(rule: Mapping[str, Any], norm: str) -> bool:
    file_globs = tuple(str(g) for g in (rule.get("file_globs") or ("*",)))
    if not _matches_any_glob(norm, file_globs):
        return False
    exclude_globs = tuple(str(g) for g in (rule.get("exclude_globs") or ()))
    return not (exclude_globs and _matches_any_glob(norm, exclude_globs))


def _evaluate_single_rule(
    rule: Mapping[str, Any],
    norm: str,
    text: str,
) -> list[dict[str, Any]]:
    if not _rule_matches_path(rule, norm):
        return []
    raw_pattern = rule.get("pattern")
    if not raw_pattern:
        return []
    pattern = str(raw_pattern)
    flags = re.MULTILINE if bool(rule.get("multiline")) else 0
    rule_id = str(rule.get("rule_id") if rule.get("rule_id") else "RULE")
    severity = str(rule.get("severity") if rule.get("severity") else "error")
    message = str(rule.get("message") if rule.get("message") else "")
    return [
        {
            "path": norm,
            "line": text.count("\n", 0, match.start()) + 1,
            "rule_id": rule_id,
            "severity": severity,
            "message": message,
        }
        for match in re.compile(pattern, flags).finditer(text)
    ]


def evaluate_rules_on_text(
    rules: Sequence[Mapping[str, Any]],
    rel_path: str,
    text: str,
) -> list[dict[str, Any]]:
    """Evaluate a sequence of rule dictionaries against a single file's text."""
    norm = _normalize_posix(rel_path)
    hits: list[dict[str, Any]] = []
    for rule in rules:
        hits.extend(_evaluate_single_rule(rule, norm, text))
    hits.sort(key=lambda h: (h["path"], h["line"], h["rule_id"]))
    return hits


def evaluate_pack_on_text(pack_id: str, rel_path: str, text: str) -> list[dict[str, Any]]:
    """Evaluate a built-in Failure Pack against a single file's text."""
    pack = get_pack(pack_id)
    hits = evaluate_rules_on_text(pack["rules"], rel_path, text)
    for hit in hits:
        hit["pack_id"] = pack["pack_id"]
    return hits


def _parse_pack_modes(raw: bytes, *, strict: bool = False) -> dict[str, str]:
    state = {pid: BUILTIN_PACKS[pid].default_mode for pid in sorted(BUILTIN_PACKS)}
    try:
        decoded = json.loads(raw.decode("utf-8"))
    except (json.JSONDecodeError, UnicodeDecodeError, ValueError, RecursionError):
        if strict:
            raise
        return state
    if not isinstance(decoded, Mapping):
        if strict:
            raise ValueError("Failure pack configuration must be a JSON object.")
        return state
    if "packs" in decoded:
        inner = decoded["packs"]
        if not isinstance(inner, Mapping):
            if strict:
                raise ValueError("Failure pack 'packs' field must be a JSON object.")
            return state
        packs: Mapping[Any, Any] = inner
    else:
        packs = decoded
    for pid, mode in packs.items():
        if not isinstance(pid, str):
            if strict:
                raise ValueError("Failure pack id must be a string.")
            continue
        key = pid.strip().lower()
        if key not in state:
            continue
        if not isinstance(mode, str):
            if strict:
                raise ValueError(f"Invalid mode {mode!r} for failure pack {key!r}.")
            continue
        val = mode.strip().lower()
        if val not in {"shadow", "enforce"}:
            if strict:
                raise ValueError(f"Invalid mode {mode!r} for failure pack {key!r}.")
            continue
        state[key] = val
    return state


def load_pack_state(repo: str | Path) -> dict[str, str]:
    """Load per-pack enforcement mode (``shadow`` | ``enforce``) from ``.riglock/packs.json``."""
    state_path = Path(repo).expanduser().resolve() / PACK_STATE_REL
    if not state_path.is_file():
        return {pid: BUILTIN_PACKS[pid].default_mode for pid in sorted(BUILTIN_PACKS)}
    try:
        return _parse_pack_modes(state_path.read_bytes())
    except OSError:
        return {pid: BUILTIN_PACKS[pid].default_mode for pid in sorted(BUILTIN_PACKS)}


def save_pack_state(repo: str | Path, state: Mapping[str, str]) -> Path:
    """Persist per-pack enforcement mode deterministically to ``.riglock/packs.json``."""
    root = Path(repo).expanduser().resolve()
    state_path = root / PACK_STATE_REL
    state_path.parent.mkdir(parents=True, exist_ok=True)
    normalized = {
        str(k).strip().lower(): str(v).strip().lower()
        for k, v in sorted(state.items())
        if str(v).strip().lower() in {"shadow", "enforce"}
    }
    payload = {"schema": "riglock-packs-v1", "packs": normalized}
    state_path.write_text(json.dumps(payload, indent=2, sort_keys=True) + "\n", encoding="utf-8", newline="\n")
    return state_path


def snapshot_pack_state(repo: str | Path) -> tuple[tuple[str, ...], str]:
    """Atomically read ``.riglock/packs.json`` once and return ``(enforced_ids, digest)``."""
    state_path = Path(repo).expanduser().resolve() / PACK_STATE_REL
    if not state_path.exists() and not state_path.is_symlink():
        return (), "absent"
    if not state_path.is_file() or state_path.is_symlink():
        return (), "unreadable"
    try:
        raw = state_path.read_bytes()
        state = _parse_pack_modes(raw, strict=True)
    except (OSError, json.JSONDecodeError, UnicodeDecodeError, ValueError, RecursionError):
        return (), "unreadable"
    enforced = tuple(pid for pid, mode in sorted(state.items()) if mode == "enforce")
    return enforced, hashlib.sha256(raw).hexdigest()


def enforced_pack_ids(repo: str | Path) -> tuple[str, ...]:
    """Return sorted built-in pack IDs currently set to ``enforce`` for *repo*.

    Uses tolerant parsing so a malformed entry in one pack never silently disables
    other valid enforced packs in pre-commit, worktree, or static quality gates.
    Callers that must fail closed on any unreadable config should use ``snapshot_pack_state``.
    """
    state = load_pack_state(repo)
    return tuple(pid for pid, mode in sorted(state.items()) if mode == "enforce")


def pack_state_digest(repo: str | Path) -> str:
    """Return a deterministic content digest of ``.riglock/packs.json`` (or ``absent``/``unreadable``)."""
    return snapshot_pack_state(repo)[1]


def pack_matches_path(pack_ids: Sequence[str], rel_path: str) -> bool:
    """Return True if *rel_path* could match at least one rule in *pack_ids*."""
    norm = _normalize_posix(rel_path)
    for pid in pack_ids:
        pack = BUILTIN_PACKS.get(pid)
        if pack is None:
            continue
        for rule in pack.rules:
            if _matches_any_glob(norm, rule.file_globs) and (
                not rule.exclude_globs or not _matches_any_glob(norm, rule.exclude_globs)
            ):
                return True
    return False


def evaluate_enabled_packs_on_text(
    pack_ids: Sequence[str],
    rel_path: str,
    text: str,
) -> list[dict[str, Any]]:
    """Evaluate all *pack_ids* against a single file's text in deterministic order."""
    hits: list[dict[str, Any]] = []
    for pid in pack_ids:
        if pid in BUILTIN_PACKS:
            hits.extend(evaluate_pack_on_text(pid, rel_path, text))
    hits.sort(key=lambda h: (h["path"], h["line"], str(h.get("pack_id", "")), h["rule_id"]))
    return hits
