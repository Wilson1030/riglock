"""Bootstrap a portable project and optionally register it."""




from __future__ import annotations

import argparse
import datetime as dt
import json
import re
import subprocess
import sys
from pathlib import Path

import os
from riglock import __version__
PROJECTS_MD = Path(os.environ["PED_PROJECTS"]) if os.environ.get("PED_PROJECTS") else None
GIT_GATE = Path(__file__).resolve().parents[1] / "harnesses/git_gate.py"
PED_VERSION = f"RigLock v{__version__}"


def slugify(name: str) -> str:
    cleaned = re.sub(r'[\\/:*?"<>|]+', "-", name.strip())
    return cleaned.strip("- ") or "untitled-project"


def write_if_missing(path: Path, content: str, force: bool) -> str:
    if path.exists() and not force:
        return "skipped (exists)"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")
    return "created"


def build_prd(name: str, mode: str, today: str) -> str:
    return f"""# 00_PRD — {name}

- **Created**: {today}
- **Mode**: `{mode}`  <!-- DOER (default) | COACH (academic/coursework) -->
- **Owner**: Chief of Staff
- **Department**: {PED_VERSION}

## 1. Goal (1–3 sentences)
- TBD

## 2. Non-Goals (Out of Scope)
- TBD

## 3. I/O Contract & Key Constraints
- Inputs:
- Outputs / Deliverables:
- Hard Constraints:

## 4. User Sign-Off
- [ ] Approved by user before execution
"""


def build_verify_spec(name: str, mode: str) -> str:
    return f"""# 01_VERIFY_SPEC — {name}

## 1. Immutable Acceptance Baseline (User Signed — Do Not Weaken)
- [ ] Meets all Goal & I/O Contract items in `.project/00_PRD.md`
- [ ] Mode compliance verified (`mode: {mode}`)
- [ ] Zero fabricated data, unverified claims, or skipped assertions

## 2. Mutable Verification Scripts / Commands (Evolves During Implementation)
Every deterministic check runs through the 0-Token bounded runner and persists a
machine-readable JSON report under `.project/03_EVIDENCE/`:
```powershell
python -m riglock.harnesses.run_check --cmd "<replace_with_real_test_cmd>" --evidence ".project/03_EVIDENCE/check-<name>.json"
```
The report holds `cmd`, `cwd`, `exit_code`, `duration_ms`, `ts`, and a bounded
`tail` (last 40 lines / 4 KB). A "checks pass" claim without a freshly written
report file is invalid.

## 3. Evidence Convention (Do Not Rename)
- `.project/03_EVIDENCE/VERDICT.md` is the single current conclusion; rewrite it in
  place on every verification round.
- Superseded verdicts and reports move to `.project/03_EVIDENCE/archive/` and are
  never cited as current.
- `03_EVIDENCE/` stores immutable artifacts only: no live tooling, scripts, or caches.

## 4. Non-Code Rubric (If Applicable)
- Use the project non-code rubric (5–7 binary checks, report failures only).
"""


def build_progress(name: str, today: str) -> str:
    return f"""# 02_PROGRESS — {name}

| Date | Milestone / Strike | Status | Evidence / Notes |
|---|---|---|---|
| {today} | `.project/` initialized | Ready | Awaiting PRD sign-off |

## Changed Files (Required for Non-Git & Audit)
- (Record all created or modified file paths here)

## Decision & Assumption Log
### Decisions
- (Record key implementation and scope decisions here)

### Unverified Paths & Assumptions
- (Record any blocked sources, missing fixtures, or untested assumptions here)

## Closeout Checklist
- [ ] Latest `run_check.py --evidence` reports green (exit code `0`) under `03_EVIDENCE/`
- [ ] `.project/03_EVIDENCE/VERDICT.md` rewritten; superseded verdicts moved to `03_EVIDENCE/archive/`
- [ ] `PROJECTS.md` row status refreshed
- [ ] Memory lesson appended to `MEMORY.md`, or `Memory update: None` recorded
- [ ] Scratch files in the bot `tmp/` folder removed
"""


def build_feature_map(name: str) -> str:
    payload = {
        "version": 1,
        "project": name,
        "features": {
            "core": {
                "summary": f"Starter feature entry for {name}; replace with real module boundaries.",
                "risk_tier": "standard",
                "owned_files": [],
                "entrypoints": [],
                "fast_test_cmd": "",
                "prerequisites": [],
                "invariants": [],
                "gotchas": [],
                "shared_locks": [],
            }
        },
    }
    return json.dumps(payload, indent=2, ensure_ascii=False) + "\n"


def build_risk_policy(require_tools: list[str] | None = None) -> str:
    payload = {
        "max_files_changed": 5,
        "max_lines_changed": 150,
        "allow_new_tests_in_fast_path": True,
        "allow_existing_test_modification": False,
        "custom_diff_rules": [],
        "architecture_boundaries": [
            {"rule_id": "NO_INFRA_IN_DOMAIN", "from_glob": "domain/*.py", "forbid_import": "infra"},
            {"rule_id": "NO_UI_IN_DOMAIN", "from_glob": "domain/*.py", "forbid_import": "ui"},
        ],
        "toolchain": {
            "typecheck": True,
            "require_tools": list(require_tools or []),
        },
        "simplicity": {
            "max_function_lines": 60,
            "max_nesting_depth": 4,
            "max_cyclomatic_complexity": 10,
            "loc_budget": 400,
        },
    }
    return json.dumps(payload, indent=2, ensure_ascii=False) + "\n"


def _crate_name(name: str) -> str:
    cleaned = re.sub(r"[^a-zA-Z0-9_-]+", "-", name.strip().lower()).strip("-")
    if not cleaned or not cleaned[0].isalpha():
        cleaned = f"ped-{cleaned}".rstrip("-")
    return cleaned or "ped-project"


def build_pyproject(name: str) -> str:
    module = re.sub(r"[^a-zA-Z0-9_]+", "_", name.strip().lower()).strip("_") or "project"
    return f'''[project]
name = "{module}"
version = "0.1.0"
requires-python = ">=3.11"

[tool.ruff]
target-version = "py311"
line-length = 100

[tool.ruff.lint]
select = ["E", "F", "W", "I", "N", "UP", "B", "C4", "SIM", "RUF"]
ignore = ["E501"]

[tool.ruff.lint.isort]
known-first-party = ["{module}"]

[tool.mypy]
python_version = "3.11"
strict = true
warn_unreachable = true
disallow_any_generics = true
no_implicit_reexport = true
'''


def build_tsconfig() -> str:
    payload = {
        "compilerOptions": {
            "target": "ES2022",
            "module": "ESNext",
            "moduleResolution": "Bundler",
            "strict": True,
            "noUncheckedIndexedAccess": True,
            "exactOptionalPropertyTypes": True,
            "noImplicitOverride": True,
            "noFallthroughCasesInSwitch": True,
            "noUnusedLocals": True,
            "noUnusedParameters": True,
            "isolatedModules": True,
            "skipLibCheck": True,
            "noEmit": True,
        },
        "include": ["src", "tests"],
    }
    return json.dumps(payload, indent=2, ensure_ascii=False) + "\n"


def build_cargo_toml(name: str) -> str:
    return f'''[package]
name = "{_crate_name(name)}"
version = "0.1.0"
edition = "2021"

[lints.rust]
unsafe_code = "forbid"
missing_docs = "warn"

[lints.clippy]
all = {{ level = "deny", priority = -1 }}
pedantic = {{ level = "warn", priority = -1 }}
nursery = {{ level = "warn", priority = -1 }}
'''


def build_clippy_toml() -> str:
    return "too-many-arguments-threshold = 7\ntype-complexity-threshold = 250\n"


def build_rust_main(name: str) -> str:
    return f'//! {name} entry point.\n\nfn main() {{\n    println!("Hello, world!");\n}}\n'


def build_language_scaffold(name: str, lang: str) -> dict[str, str]:
    if lang == "python":
        return {"pyproject.toml": build_pyproject(name)}
    if lang == "ts":
        return {"tsconfig.json": build_tsconfig()}
    if lang == "rust":
        return {
            "Cargo.toml": build_cargo_toml(name),
            "clippy.toml": build_clippy_toml(),
            "src/main.rs": build_rust_main(name),
        }
    raise ValueError(f"Unsupported language: {lang}")


def _run_git_gate(args: list[str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run([sys.executable, str(GIT_GATE), *args],
                          capture_output=True, text=True, encoding="utf-8", errors="replace")


def install_hooks(target: Path) -> str:
    proc = _run_git_gate(["hook-sync", "--repo", str(target)])
    return "installed" if not proc.returncode else f"failed ({proc.returncode})"


def init_local_git(target: Path, install_hook: bool = True) -> tuple[str, str]:
    """Engineering projects are gated by the local control plane from birth."""
    if not GIT_GATE.exists():
        return "skipped (git_gate.py missing)", "skipped (git_gate.py missing)"
    proc = _run_git_gate(["init-repo", "--repo", str(target)])
    if proc.returncode != 0:
        return f"failed ({proc.returncode}) {(proc.stderr or proc.stdout).strip()[:200]}", "skipped"
    if not install_hook:
        return "ok", "skipped (--no-hooks)"
    return "ok", install_hooks(target)


def register_project(name: str, project_path: Path, mode: str) -> str:
    if PROJECTS_MD is None or not PROJECTS_MD.exists():
        return "PROJECTS.md not found"
    text = PROJECTS_MD.read_text(encoding="utf-8")
    path_str = str(project_path)
    if f"`{path_str}`" in text:
        return "already registered"

    row = f"| {name} | `{path_str}` | {mode} | `.project/` | Init | — |"
    lines = text.splitlines()
    insert_idx = None
    for i, ln in enumerate(lines):
        if ln.startswith("|") and not ln.startswith("|---"):
            insert_idx = i + 1
    if insert_idx is None:
        lines.append(row)
    else:
        lines.insert(insert_idx, row)
    PROJECTS_MD.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return "registered"


def main() -> int:
    parser = argparse.ArgumentParser(description=f"Scaffold `.project/` blackboard for {PED_VERSION}.")
    parser.add_argument("--name", required=True, help="Human-readable project name.")
    parser.add_argument("--path", default="", help="Target project folder or configured project base.")
    parser.add_argument("--mode", choices=["DOER", "COACH"], default="DOER", help="Execution mode (default: DOER).")
    parser.add_argument("--force", action="store_true", help="Overwrite existing `.project/` template files.")
    parser.add_argument("--no-register", action="store_true", help="Do not modify PROJECTS.md.")
    parser.add_argument("--no-git", action="store_true", help="Do not initialise the local gated git repo.")
    parser.add_argument("--lang", choices=["python", "ts", "rust"], default="python",
                        help="Scaffold strict lint/typecheck config for this language (default: python).")
    parser.add_argument("--require-tool", action="append", default=[],
                        help="Tool required by RISK_POLICY.json toolchain.require_tools (repeatable, fail-closed).")
    parser.add_argument("--install-hooks", action="store_true",
                        help="Install the PED pre-commit hook via git_gate hook-sync.")
    parser.add_argument("--no-hooks", action="store_true", help="Skip pre-commit hook installation.")
    args = parser.parse_args()

    target = Path(args.path) if args.path else Path(os.environ["PED_PROJECT_BASE"]) / slugify(args.name)
    blackboard = target / ".project"
    evidence_dir = blackboard / "03_EVIDENCE"
    evidence_dir.mkdir(parents=True, exist_ok=True)

    today = dt.date.today().isoformat()
    results = {
        "00_PRD.md": write_if_missing(blackboard / "00_PRD.md", build_prd(args.name, args.mode, today), args.force),
        "01_VERIFY_SPEC.md": write_if_missing(blackboard / "01_VERIFY_SPEC.md", build_verify_spec(args.name, args.mode), args.force),
        "02_PROGRESS.md": write_if_missing(blackboard / "02_PROGRESS.md", build_progress(args.name, today), args.force),
        "FEATURE_MAP.json": write_if_missing(blackboard / "FEATURE_MAP.json", build_feature_map(args.name), args.force),
        "RISK_POLICY.json": write_if_missing(
            blackboard / "RISK_POLICY.json", build_risk_policy(args.require_tool), args.force
        ),
    }
    lang_results = {
        rel: write_if_missing(target / rel, body, args.force)
        for rel, body in build_language_scaffold(args.name, args.lang).items()
    }

    reg_status = "skipped (--no-register)" if args.no_register else register_project(args.name, target, args.mode)
    want_hooks = (not args.no_hooks) or args.install_hooks
    if args.mode == "COACH" and not args.install_hooks:
        git_status, hooks_status = "skipped (COACH mode)", "skipped (COACH mode)"
    elif args.no_git:
        git_status = "skipped (--no-git)"
        hooks_status = install_hooks(target) if args.install_hooks else "skipped (--no-git)"
    else:
        git_status, hooks_status = init_local_git(target, install_hook=want_hooks)

    print(f"Project: {args.name}")
    print(f"Target : {target}")
    print(f"Mode   : {args.mode}")
    print(f"Lang   : {args.lang}")
    print(f"Version: {PED_VERSION}")
    for fname, st in results.items():
        print(f"  .project/{fname}: {st}")
    for fname, st in sorted(lang_results.items()):
        print(f"  {fname}: {st}")
    print("  .project/03_EVIDENCE/: ready")
    print(f"  PROJECTS.md: {reg_status}")
    print(f"  local git   : {git_status}")
    print(f"  git hooks   : {hooks_status}")
    return int(git_status.startswith("failed") or hooks_status.startswith("failed"))


if __name__ == "__main__":
    raise SystemExit(main())
