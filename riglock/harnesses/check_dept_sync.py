#!/usr/bin/env python3
r"""PED v6.0 department sync and English-only guard (0-Token, deterministic).

Reads ``PED_MANIFEST.json`` and verifies that every department-level artefact is
aligned with the manifest. No LLM calls, no network, no side effects.

Seven hard checks:
  (a) Zero ``forbidden_legacy_tokens`` remain in any scanned file. The token
      list is data-driven from the manifest and covers retired identity strings
      as well as retired rule literals (worker-count and file-count caps).
  (b) ``SOUL.md``, ``CHARTER.md``, ``PROJECTS.md`` and ``new_project.py`` all
      declare the exact manifest ``version`` string.
  (c) ``bot.json`` is valid JSON whose ``name`` equals the manifest ``bot_name``.
  (d) English-only internals: zero CJK characters in SOUL.md, AGENTS.md,
      CLAUDE.md, CHARTER.md, ``scripts/``, ``_skills/``, ``_playbooks/`` and
      ``_harnesses/``.
  (e) Zero ``.agents/agents/`` directories exist under the bot directory, the
      department directory, or the external custom-agent paths
      (``~\.gemini\config\agents``, ``~\.agents\agents``), which must not exist
      at all.
  (f) ``model_tiers`` is structurally valid: every required tier exists and each
      entry declares a non-empty ``agent``, ``model`` and ``effort``, so model
      routing stays data-driven and re-pointable without touching prose.

  (g) The coordinator prompt stays within the 50-line budget.

Excluded from every scan by design:
  - ``_archive\``: the department's historical archive directory. Superseded
    documents are kept there verbatim (for example
    ``_archive/legacy-soul.pre-v2.1.md.bak``), so it is never treated as
    a live department asset and never scanned for tokens or CJK text.
  - ``*.bak`` files: archived copies.
  - ``__pycache__\``: bytecode caches.
  - ``memory\journal\``: historical bot journals.
  - ``PED_MANIFEST.json`` and this script.

Exit code ``0`` when all seven checks pass. Otherwise prints every violation as
``absolute_path:line: detail`` and exits non-zero.
"""

from __future__ import annotations

import json
import os
import re
import sys
from pathlib import Path

SELF_NAME = "check_dept_sync.py"
MANIFEST_NAME = "PED_MANIFEST.json"
ARCHIVE_DIR_NAME = "_archive"
SCAN_SUFFIXES = {".md", ".py"}
CJK_PATTERN = re.compile(r"[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uff00-\uffef]")
VERSION_DECLARING_FILES = ("SOUL.md", "CHARTER.md", "PROJECTS.md", "scripts/new_project.py")
SOUL_MAX_LINES = 50
ENGLISH_ONLY_FILES = ("SOUL.md", "AGENTS.md", "CLAUDE.md", "CHARTER.md")
ENGLISH_ONLY_DIRS = ("scripts", "_skills", "_playbooks", "_harnesses")
EXTERNAL_AGENT_PATHS = (Path.home() / ".gemini/config/agents", Path.home() / ".agents/agents")


class Findings:
    """Collects violations grouped by check id."""

    def __init__(self) -> None:
        self.items: list[tuple[str, str]] = []

    def add(self, check_id: str, message: str) -> None:
        self.items.append((check_id, message))

    def for_check(self, check_id: str) -> list[str]:
        return [msg for cid, msg in self.items if cid == check_id]


def is_excluded(path: Path, root: Path) -> bool:
    """Skip archives, bytecode, this script, the manifest, and historical journals."""
    name = path.name
    if ".bak" in name or name in {SELF_NAME, MANIFEST_NAME}:
        return True
    parts = path.parts
    if "__pycache__" in parts:
        return True
    # _archive/ holds superseded documents verbatim and is never a live asset.
    if ARCHIVE_DIR_NAME in parts:
        return True
    try:
        rel = path.relative_to(root)
    except ValueError:
        rel = path
    rel_posix = rel.as_posix().lower()
    if rel_posix.startswith("memory/journal/"):
        return True
    return False


def iter_scan_files(root: Path) -> list[Path]:
    if not root.exists():
        return []
    files: list[Path] = []
    for path in sorted(root.rglob("*")):
        if not path.is_file():
            continue
        if path.suffix.lower() not in SCAN_SUFFIXES:
            continue
        if is_excluded(path, root):
            continue
        files.append(path)
    return files


def read_text(path: Path) -> str:
    return path.read_text(encoding="utf-8", errors="replace")


def resolve(rel: str, dept_dir: Path, bot_dir: Path) -> Path:
    """Resolve a manifest-relative path against the department dir, then the bot dir."""
    rel_path = Path(rel)
    candidate = dept_dir / rel_path
    if candidate.exists():
        return candidate
    return bot_dir / rel_path


def check_forbidden_tokens(
    files: list[Path], tokens: list[str], findings: Findings
) -> None:
    for path in files:
        for lineno, line in enumerate(read_text(path).splitlines(), start=1):
            for token in tokens:
                if token in line:
                    findings.add(
                        "a",
                        f"{path}:{lineno}: forbidden legacy token {token!r}",
                    )


def check_version_declarations(
    version: str, dept_dir: Path, bot_dir: Path, findings: Findings
) -> None:
    for rel in VERSION_DECLARING_FILES:
        path = resolve(rel, dept_dir, bot_dir)
        if not path.exists():
            findings.add("b", f"{path}: missing file (expected version {version!r})")
            continue
        if version not in read_text(path):
            findings.add(
                "b",
                f"{path}:1: missing exact version declaration {version!r}",
            )


def check_bot_json(bot_name: str, bot_dir: Path, findings: Findings) -> None:
    path = bot_dir / "bot.json"
    if not path.exists():
        findings.add("c", f"{path}: missing bot.json")
        return
    raw = read_text(path)
    try:
        data = json.loads(raw)
    except json.JSONDecodeError as exc:
        findings.add("c", f"{path}:{exc.lineno}: invalid JSON ({exc.msg})")
        return
    actual = data.get("name") if isinstance(data, dict) else None
    if actual != bot_name:
        findings.add("c", f"{path}:1: expected name {bot_name!r}, found {actual!r}")


def english_only_targets(dept_dir: Path, bot_dir: Path) -> list[Path]:
    targets: list[Path] = []
    for rel in ENGLISH_ONLY_FILES:
        candidates = (bot_dir / rel, dept_dir / rel)
        for candidate in candidates:
            if candidate.exists() and candidate.is_file() and candidate not in targets:
                targets.append(candidate)
    for base in (dept_dir, bot_dir):
        for sub in ENGLISH_ONLY_DIRS:
            root = base / sub
            if not root.exists():
                continue
            for path in iter_scan_files(root):
                if path not in targets:
                    targets.append(path)
    return sorted(targets)


def check_english_only(dept_dir: Path, bot_dir: Path, findings: Findings) -> None:
    for path in english_only_targets(dept_dir, bot_dir):
        for lineno, line in enumerate(read_text(path).splitlines(), start=1):
            if CJK_PATTERN.search(line):
                findings.add("d", f"{path}:{lineno}: CJK characters in an English-only file")


def check_no_agent_dirs(roots: list[Path], findings: Findings, bot_dir: Path | None = None) -> None:
    """Forbid custom-agent directories inside the roots and at external paths."""
    for root in roots:
        if not root.exists():
            continue
        for path in sorted(root.rglob("*")):
            if path.is_dir() and path.name == ".agents":
                # Orca can leave an empty container when unmounting its skills.
                if root == bot_dir and path == root / ".agents" and path.resolve() == path:
                    children = list(path.iterdir())
                    link = path / "skills"
                    if not children or (children == [link] and link.is_dir() and link.resolve() == root / "skills"):
                        continue
                if (path / "agents").is_dir():
                    findings.add("e", f"{path}: forbidden .agents/agents/ directory exists")
                else:
                    findings.add("e", f"{path}: forbidden .agents/ directory exists")
    for raw in EXTERNAL_AGENT_PATHS:
        path = Path(raw)
        if path.exists():
            findings.add("e", f"{path}: forbidden custom-agent path exists (must not exist)")


REQUIRED_TIERS = (
    "TIER_ORCHESTRATE",
    "TIER_RECON",
    "TIER_BUILD_LIGHT",
    "TIER_BUILD",
    "TIER_CORE",
    "TIER_VERIFY",
    "TIER_AUDIT",
    "TIER_RESEARCH_EXTERNAL",
)


def check_model_tiers(tiers: object, findings: Findings) -> None:
    """Routing lives in data: a missing or half-filled tier fails the build."""
    if not isinstance(tiers, dict) or not tiers:
        findings.add("f", "model_tiers: missing or not a JSON object")
        return
    for name in REQUIRED_TIERS:
        if name not in tiers:
            findings.add("f", f"model_tiers: required tier {name!r} is missing")
    for name, entry in tiers.items():
        if not isinstance(entry, dict):
            findings.add("f", f"model_tiers.{name}: must be an object")
            continue
        if entry.get("source") == "bot":
            # Bot-owned tier (TIER_ORCHESTRATE): null agent/model/effort by
            # design; its model/effort come from the bot's Orca selection.
            continue
        for field in ("agent", "model", "effort"):
            value = entry.get(field)
            if not isinstance(value, str) or not value.strip():
                findings.add("f", f"model_tiers.{name}.{field}: missing or empty")


def check_soul_line_budget(bot_dir: Path, findings: Findings) -> None:
    """Enforce inverted-pyramid thin SOUL.md line budget (<= SOUL_MAX_LINES)."""
    soul_path = bot_dir / "SOUL.md"
    if not soul_path.exists():
        findings.add("g", f"{soul_path}: missing SOUL.md")
        return
    line_count = len(read_text(soul_path).splitlines())
    if line_count > SOUL_MAX_LINES:
        findings.add("g", f"{soul_path}:1: SOUL.md has {line_count} lines (max {SOUL_MAX_LINES})")


def main() -> int:
    manifest_path = Path(os.environ.get("PED_MANIFEST", ""))
    if not manifest_path.is_absolute():
        sys.stderr.write("Set PED_MANIFEST to an absolute path.\n")
        return 2
    dept_dir = manifest_path.parent
    if not manifest_path.exists():
        sys.stderr.write(f"[FAIL] manifest not found: {manifest_path}\n")
        return 2

    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    version = manifest["version"]
    bot_name = manifest["bot_name"]
    bot_dir = Path(manifest["bot_dir"])
    if not bot_dir.is_absolute():
        return 2
    tokens = list(manifest.get("forbidden_legacy_tokens", []))
    tracked = list(manifest.get("tracked_paths", []))

    declared_dept = manifest.get("dept_dir", "")
    if declared_dept and Path(declared_dept).resolve() != dept_dir:
        sys.stderr.write(
            f"[WARN] manifest dept_dir {declared_dept!r} differs from script root "
            f"{str(dept_dir)!r}; using the script root.\n"
        )

    scanned: list[Path] = []
    for root in (dept_dir, bot_dir):
        for path in iter_scan_files(root):
            if path not in scanned:
                scanned.append(path)
    missing_tracked: list[str] = []
    for rel in tracked:
        path = resolve(rel, dept_dir, bot_dir)
        if not path.exists():
            missing_tracked.append(f"{dept_dir / rel} (also checked {bot_dir / rel}): missing tracked path {rel!r}")
            continue
        if path.suffix.lower() in SCAN_SUFFIXES and path not in scanned:
            scanned.append(path)

    findings = Findings()
    check_forbidden_tokens(scanned, tokens, findings)
    check_version_declarations(version, dept_dir, bot_dir, findings)
    check_bot_json(bot_name, bot_dir, findings)
    check_english_only(dept_dir, bot_dir, findings)
    check_no_agent_dirs([bot_dir, dept_dir], findings, bot_dir)
    check_model_tiers(manifest.get("model_tiers"), findings)
    check_soul_line_budget(bot_dir, findings)

    labels = {
        "a": "a) zero forbidden legacy tokens",
        "b": f"b) exact version {version!r} declared",
        "c": f"c) bot.json valid with name {bot_name!r}",
        "d": "d) English-only internals (zero CJK)",
        "e": "e) zero .agents/agents/ dirs (dept, bot, and 2 external custom-agent paths)",
        "f": f"f) model_tiers structure valid ({len(manifest.get('model_tiers') or {})} tiers)",
        "g": f"g) SOUL.md thin top-layer budget (<= {SOUL_MAX_LINES} lines)",
    }

    failed = False
    if missing_tracked:
        failed = True
        print("[FAIL] tracked_paths from PED_MANIFEST.json missing on disk")
        for msg in missing_tracked:
            print(f"  {msg}")
    for check_id in ("a", "b", "c", "d", "e", "f", "g"):
        violations = findings.for_check(check_id)
        if violations:
            failed = True
            print(f"[FAIL] {labels[check_id]}")
            for msg in violations:
                print(f"  {msg}")
        else:
            print(f"[PASS] {labels[check_id]}")

    print(f"[INFO] version={version} | bot={bot_name} | bot_dir={bot_dir}")
    print(f"[INFO] scanned_files={len(scanned)} | tracked_paths={len(tracked)}")
    print(f"[INFO] external_agent_paths={len(EXTERNAL_AGENT_PATHS)} | archive_excluded={ARCHIVE_DIR_NAME}")
    if failed:
        print("[RESULT] FAIL - department assets drifted from PED_MANIFEST.json")
        return 1
    print("[RESULT] PASS - all 7 sync, English-only, routing and SOUL budget checks green")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
