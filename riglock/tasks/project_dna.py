"""0-Token Project DNA cold-start inference and deterministic hotspot ranking.

Scans CI workflows, dependency manifests (``pyproject.toml``, ``package.json``,
``Cargo.toml``, ``go.mod``), lightweight import topology, and recent ``git log``
in pure standard-library Python (< 3s typical) to emit:
- Initial ``.riglock/architecture_boundaries.json`` (only conservative,
  zero-false-positive rules verified against the repo)
- Recommended Failure Packs
- Deterministic churn/risk hotspot leaderboard (``riglock hotspots``)
"""

from __future__ import annotations

import ast
import json
import re
import subprocess
from collections import defaultdict
from pathlib import Path
from typing import Any

from riglock.policy.env import scrubbed_env

BOUNDARIES_SCHEMA = "riglock-architecture-boundaries-v1"
BOUNDARIES_REL = ".riglock/architecture_boundaries.json"
MANIFEST_FILES: tuple[str, ...] = ("pyproject.toml", "package.json", "Cargo.toml", "go.mod")
SKIP_DIRS: frozenset[str] = frozenset({
    ".git", ".venv", "venv", "node_modules", "dist", "dist-release", "build",
    "target", "__pycache__", ".mypy_cache", ".ruff_cache", ".pytest_cache",
})
FAILURE_KEYWORDS: tuple[str, ...] = ("fix", "bug", "hotfix", "revert", "regression", "crash", "fail", "patch", "security")
_FAILURE_RE = re.compile(r"\b(?:" + "|".join(FAILURE_KEYWORDS) + r")\b", re.IGNORECASE)


def _norm_posix(path: str) -> str:
    return path.replace("\\", "/").lstrip("./")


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


def _iter_repo_files(root: Path, *, max_files: int = 1000) -> list[Path]:
    found: list[Path] = []
    for p in sorted(root.rglob("*"), key=lambda x: x.as_posix()):
        if len(found) >= max_files:
            break
        if not p.is_file():
            continue
        rel_parts = p.relative_to(root).parts
        if any(part in SKIP_DIRS for part in rel_parts):
            continue
        found.append(p)
    return found


def _scan_ci_workflows(root: Path) -> dict[str, Any]:
    wf_dir = root / ".github" / "workflows"
    workflows: list[str] = []
    has_windows = False
    has_pytest = False
    has_node = False
    has_rust = False
    if wf_dir.is_dir():
        for wf in sorted(wf_dir.iterdir(), key=lambda x: x.name):
            if wf.suffix.lower() not in {".yml", ".yaml"} or not wf.is_file():
                continue
            rel = _norm_posix(str(wf.relative_to(root)))
            workflows.append(rel)
            try:
                content = wf.read_text(encoding="utf-8", errors="replace").lower()
            except OSError:
                continue
            if "windows" in content:
                has_windows = True
            if "pytest" in content:
                has_pytest = True
            if "npm " in content or "node-version" in content or "pnpm " in content:
                has_node = True
            if "cargo " in content or "rust-toolchain" in content:
                has_rust = True
    return {
        "workflows": workflows,
        "has_windows": has_windows,
        "has_pytest": has_pytest,
        "has_node": has_node,
        "has_rust": has_rust,
    }


def _scan_manifests(root: Path) -> dict[str, Any]:
    present: list[str] = []
    languages: set[str] = set()
    has_react = False
    has_pytest = False
    for name in MANIFEST_FILES:
        path = root / name
        if not path.is_file():
            continue
        present.append(name)
        try:
            content = path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        if name == "pyproject.toml":
            languages.add("python")
            if "pytest" in content.lower():
                has_pytest = True
        elif name == "package.json":
            languages.add("typescript")
            if "react" in content.lower():
                has_react = True
        elif name == "Cargo.toml":
            languages.add("rust")
        elif name == "go.mod":
            languages.add("go")
    return {
        "manifests": sorted(present),
        "languages": sorted(languages),
        "has_react": has_react,
        "has_pytest": has_pytest,
    }


def _scan_python_imports(root: Path, files: list[Path]) -> dict[str, set[str]]:
    """Map top-level Python package directory -> set of imported internal top-level roots."""
    imports_by_dir: dict[str, set[str]] = defaultdict(set)
    for path in files:
        if path.suffix != ".py":
            continue
        rel = _norm_posix(str(path.relative_to(root)))
        parts = rel.split("/")
        if len(parts) < 2:
            continue
        bucket = "/".join(parts[:2]) if len(parts) >= 3 else parts[0]
        try:
            tree = ast.parse(path.read_text(encoding="utf-8", errors="replace"))
        except (OSError, SyntaxError):
            continue
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    imports_by_dir[bucket].add(alias.name)
            elif isinstance(node, ast.ImportFrom) and node.module and node.level == 0:
                imports_by_dir[bucket].add(node.module)
    return {k: imports_by_dir[k] for k in sorted(imports_by_dir)}


def _infer_boundaries(imports_by_dir: dict[str, set[str]]) -> list[dict[str, Any]]:
    """Infer conservative zero-false-positive boundary rules from observed import topology.

    Only emits a rule when the forbidden import has ZERO existing occurrences in
    the source bucket (guaranteeing Day-1 zero false positives).
    """
    rules: list[dict[str, Any]] = []
    # Check well-known layered Python structure if present
    for bucket, imported in sorted(imports_by_dir.items()):
        if not bucket.endswith("/harnesses"):
            continue
        pkg = bucket.split("/", 1)[0]
        candidates = [f"{pkg}.tasks", f"{pkg}.cli", f"{pkg}.wizard"]
        forbidden = [
            mod for mod in candidates
            if not any(imp == mod or imp.startswith(mod + ".") for imp in imported)
        ]
        if forbidden:
            rules.append({
                "rule_id": f"{pkg.upper()}_HARNESS_NO_UPWARD_IMPORT",
                "from_glob": f"{bucket}/*.py",
                "forbid_imports": forbidden,
                "fix_hint": f"Keep orchestration in {pkg}/tasks/; never import upper layers from {bucket}/.",
            })
    for bucket, imported in sorted(imports_by_dir.items()):
        if not bucket.endswith("/tasks"):
            continue
        pkg = bucket.split("/", 1)[0]
        candidates = [f"{pkg}.cli", f"{pkg}.wizard"]
        forbidden = [
            mod for mod in candidates
            if not any(imp == mod or imp.startswith(mod + ".") for imp in imported)
        ]
        if forbidden:
            rules.append({
                "rule_id": f"{pkg.upper()}_TASKS_NO_PRESENTATION_IMPORT",
                "from_glob": f"{bucket}/*.py",
                "forbid_imports": forbidden,
                "fix_hint": f"Keep CLI/wizard presentation imports out of {bucket}/.",
            })
    return rules


def _recommend_packs(ci: dict[str, Any], manifests: dict[str, Any], files: list[Path]) -> list[str]:
    langs = set(manifests["languages"])
    exts = {p.suffix.lower() for p in files}
    recommended: list[str] = []
    if "python" in langs or ".py" in exts or ci["has_pytest"] or manifests["has_pytest"]:
        recommended.append("python-pytest")
    if "typescript" in langs or manifests["has_react"] or bool(exts & {".ts", ".tsx", ".jsx"}):
        recommended.append("ts-react")
    if "rust" in langs or ci["has_rust"] or ".rs" in exts:
        recommended.append("rust-cli")
    if ci["has_windows"] or "python" in langs:
        recommended.append("windows-git")
    return sorted(set(recommended))


def compute_hotspots(
    repo: str | Path,
    *,
    limit: int = 15,
    max_commits: int = 50,
) -> dict[str, Any]:
    """Compute deterministic churn/failure hotspot leaderboard from recent git log."""
    root = Path(repo).expanduser().resolve()
    proc = _run_git(
        root,
        "log",
        "--no-merges",
        f"-n{max(1, int(max_commits))}",
        "--numstat",
        "--format=RIGLOCK_COMMIT:%H%x1f%s",
    )
    if proc.returncode != 0:
        return {
            "schema": "riglock-hotspots-v1",
            "commits_analyzed": 0,
            "hotspots": [],
            "error": (proc.stderr or proc.stdout).strip(),
        }

    commits_seen = 0
    current_is_fix = False
    stats: dict[str, dict[str, int]] = defaultdict(lambda: {"commits": 0, "added": 0, "deleted": 0, "fix_commits": 0})
    file_seen_in_commit: set[str] = set()

    for line in proc.stdout.splitlines():
        if line.startswith("RIGLOCK_COMMIT:"):
            commits_seen += 1
            file_seen_in_commit = set()
            payload = line[len("RIGLOCK_COMMIT:"):]
            parts = payload.split("\x1f", 1)
            subject = parts[1] if len(parts) == 2 else ""
            current_is_fix = bool(_FAILURE_RE.search(subject))
            continue
        if not line.strip():
            continue
        cols = line.split("\t")
        if len(cols) < 3:
            continue
        added_s, deleted_s, rel_raw = cols[0], cols[1], cols[2]
        if added_s == "-" or deleted_s == "-":
            continue
        try:
            added = int(added_s)
            deleted = int(deleted_s)
        except ValueError:
            continue
        rel = _norm_posix(rel_raw.strip())
        if not rel:
            continue
        rec = stats[rel]
        rec["added"] += added
        rec["deleted"] += deleted
        if rel not in file_seen_in_commit:
            file_seen_in_commit.add(rel)
            rec["commits"] += 1
            if current_is_fix:
                rec["fix_commits"] += 1

    ranked: list[dict[str, Any]] = []
    for rel, rec in stats.items():
        churn = rec["added"] + rec["deleted"]
        score = round(rec["commits"] * 2.0 + churn / 50.0 + rec["fix_commits"] * 5.0, 2)
        ranked.append({
            "path": rel,
            "commits": rec["commits"],
            "added_lines": rec["added"],
            "deleted_lines": rec["deleted"],
            "churn_lines": churn,
            "fix_commits": rec["fix_commits"],
            "risk_score": score,
        })
    ranked.sort(key=lambda r: (-r["risk_score"], r["path"]))
    return {
        "schema": "riglock-hotspots-v1",
        "commits_analyzed": commits_seen,
        "hotspots": ranked[: max(1, int(limit))],
    }


def infer_project_dna(
    repo: str | Path,
    *,
    write_boundaries: bool = True,
    overwrite_boundaries: bool = False,
    hotspot_limit: int = 10,
    max_commits: int = 50,
) -> dict[str, Any]:
    """Infer 0-token Project DNA, optionally writing initial architecture boundaries."""
    root = Path(repo).expanduser().resolve()
    files = _iter_repo_files(root)
    ci = _scan_ci_workflows(root)
    manifests = _scan_manifests(root)
    imports_by_dir = _scan_python_imports(root, files)
    rules = _infer_boundaries(imports_by_dir)
    recommended_packs = _recommend_packs(ci, manifests, files)
    hotspots = compute_hotspots(root, limit=hotspot_limit, max_commits=max_commits)

    boundaries_path = root / BOUNDARIES_REL
    boundaries_written = False
    if write_boundaries and (overwrite_boundaries or not boundaries_path.is_file()):
        boundaries_path.parent.mkdir(parents=True, exist_ok=True)
        payload = {
            "schema": BOUNDARIES_SCHEMA,
            "architecture_boundaries": rules,
        }
        boundaries_path.write_text(
            json.dumps(payload, indent=2, ensure_ascii=False) + "\n",
            encoding="utf-8",
            newline="\n",
        )
        boundaries_written = True

    return {
        "schema": "riglock-project-dna-v1",
        "repo": _norm_posix(str(root)),
        "languages": manifests["languages"],
        "manifests": manifests["manifests"],
        "workflows": ci["workflows"],
        "recommended_packs": recommended_packs,
        "boundaries_path": BOUNDARIES_REL,
        "boundaries_written": boundaries_written,
        "inferred_boundary_count": len(rules),
        "inferred_boundaries": rules,
        "hotspots": hotspots["hotspots"],
        "commits_analyzed": hotspots["commits_analyzed"],
    }
