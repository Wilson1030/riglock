#!/usr/bin/env python3
"""PED v6.0 Diff-Scoped 0-Token Mutation Probe (pure Python).

Features:
- Diff-scoped targeting via `git diff <base>..HEAD` (or explicit --files / --lines),
  capped at --max-mutants (default 8) for fast seconds-level feedback.
- Deterministic single-point AST + token mutations on changed executable logic:
  < <-> <=, > <-> >=, == <-> !=, and <-> or, True <-> False.
- Strict isolation: copies target repo into a temporary directory (never mutates
  the live working tree; safe for linked Git worktrees).
- Baseline sanity: runs --test-cmd on the unmutated isolated copy FIRST and
  aborts with status "BASELINE_FAILED" (exit 1) if baseline tests fail.
- Exits 0 only when baseline_passed is True and survivors is empty (or status is
  "NO_MUTANTS_IN_DIFF").
"""

from __future__ import annotations

import argparse
import ast
import io
import json
import re
import shutil
import subprocess
import sys
import tempfile
import time
import tokenize
from codecs import escape_decode
from dataclasses import dataclass
from pathlib import Path
from typing import Any

MUTATION_MAP: dict[str, str] = {
    "<": "<=",
    "<=": "<",
    ">": ">=",
    ">=": ">",
    "==": "!=",
    "!=": "==",
    "and": "or",
    "or": "and",
    "True": "False",
    "False": "True",
}

COMPARE_TOKENS = {"<", "<=", ">", ">=", "==", "!="}
BOOLOP_TOKENS = {"and", "or"}
BOOLCONST_TOKENS = {"True", "False"}

HUNK_RE = re.compile(r"^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@")
IGNORED_DIR_NAMES = {
    ".git",
    "target",
    "node_modules",
    ".venv",
    "venv",
    "__pycache__",
    ".pytest_cache",
    ".mypy_cache",
    ".ruff_cache",
}
IGNORED_COPY_PATTERNS = shutil.ignore_patterns(*sorted(IGNORED_DIR_NAMES))


@dataclass(frozen=True)
class Mutant:
    file: str
    line: int
    col: int
    start_char: int
    end_char: int
    original: str
    mutated: str
    line_text: str


class GitDiffError(RuntimeError):
    """Raised when git diff fails (e.g., invalid base ref)."""


class TargetPathError(ValueError):
    """Raised when a target path escapes the repository or isolated workspace."""


class WorkspaceIsolationError(RuntimeError):
    """Raised when git ls-files fails inside a Git repository."""


def _run_cmd(
    cmd: str | list[str],
    cwd: Path,
    timeout: int = 60,
    shell: bool = False,
    truncate: bool = True,
    env: dict[str, str] | None = None,
) -> tuple[int, str, bool]:
    """Run a command and return (exit_code, combined_output, timed_out)."""
    try:
        proc = subprocess.run(
            cmd,
            cwd=str(cwd),
            shell=shell,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
            env=env,
        )
        combined = (proc.stdout + "\n" + proc.stderr).strip()
        if truncate:
            combined = combined[-4000:]
        return proc.returncode, combined, False
    except subprocess.TimeoutExpired:
        return 124, f"Command timed out after {timeout}s", True


def _format_test_cmd(test_cmd: str) -> str:
    return test_cmd.replace("{PYTHON}", f'"{sys.executable}"')


def _parse_git_diff_lines(repo: Path, base: str | None) -> dict[str, set[int]]:
    """Return {rel_posix_path: set_of_changed_line_numbers} from git diff."""
    if base is None:
        rc, _, _ = _run_cmd(["git", "rev-parse", "--verify", "HEAD~1"], cwd=repo)
        if rc == 0:
            diff_range = "HEAD~1..HEAD"
        else:
            # Single-commit repository: diff against Git's empty tree hash.
            diff_range = "4b825dc642cb6eb9a060e54bf8d69288fbee4904..HEAD"
    else:
        diff_range = f"{base}..HEAD"

    rc, out, _ = _run_cmd(
        ["git", "-c", "core.quotePath=false", "diff", "--unified=0", "--src-prefix=a/", "--dst-prefix=b/",
         "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "--text", diff_range, "--", "*.py"],
        cwd=repo,
        truncate=False,
    )
    if rc != 0:
        raise GitDiffError(f"git diff {diff_range} failed (exit {rc}): {out[-1000:]}")

    changed: dict[str, set[int]] = {}
    current_file: str | None = None
    # Interpret file headers only before hunks, never inside added Python text.
    in_hunk = False
    for raw_line in out.split("\n"):
        if raw_line.startswith("diff --git "):
            current_file, in_hunk = None, False
        elif not in_hunk and raw_line.startswith("+++ "):
            path = raw_line[4:].removesuffix("\t")
            if path == "/dev/null":
                current_file = None
                continue
            if path.startswith('"') and path.endswith('"'):
                decoded, _ = escape_decode(path[1:-1].encode("utf-8"))
                raw_path = decoded if isinstance(decoded, bytes) else decoded.encode("utf-8")
                path = raw_path.decode("utf-8", errors="replace")
            if not path.startswith("b/") or not path.endswith(".py"):
                raise GitDiffError(f"Unexpected diff destination: {path}")
            current_file = path[2:]
            changed.setdefault(current_file, set())
        elif raw_line.startswith("@@ "):
            in_hunk = True
            m = HUNK_RE.match(raw_line)
            if not m:
                raise GitDiffError("Malformed diff hunk")
            start = int(m.group(1))
            count = int(m.group(2)) if m.group(2) is not None else 1
            if count > 0:
                if not current_file:
                    raise GitDiffError("Missing diff destination")
                changed[current_file].update(range(start, start + count))

    return {k: v for k, v in changed.items() if v}


def _relativize_repo_path(repo_resolved: Path, raw_path: str) -> str:
    """Resolve raw_path against repo_resolved and fail closed if outside repo_resolved."""
    candidate = (repo_resolved / raw_path).resolve()
    if not candidate.is_relative_to(repo_resolved):
        raise TargetPathError(f"Target path escapes repository root: {raw_path!r}")
    return candidate.relative_to(repo_resolved).as_posix()


def _assert_contained_write_target(ws_resolved: Path, rel_posix: str) -> Path:
    """Verify target_path is inside ws_resolved and not a symlink escaping ws_resolved."""
    target = ws_resolved / rel_posix
    # Check each path component from ws_resolved down to target for symlinks.
    cur = ws_resolved
    for part in Path(rel_posix).parts:
        cur = cur / part
        if cur.is_symlink():
            raise TargetPathError(f"Symlink target blocked in isolated workspace: {rel_posix!r}")
    resolved_target = target.resolve()
    if not resolved_target.is_relative_to(ws_resolved):
        raise TargetPathError(f"Resolved target escapes isolated workspace: {rel_posix!r}")
    return resolved_target


def _parse_explicit_targets(
    repo: Path,
    files_arg: list[str],
    lines_arg: list[str],
) -> dict[str, set[int] | None]:
    """Build {rel_posix_path: set_of_lines_or_None_for_all} from --files / --lines."""
    repo_resolved = repo.resolve()
    targets: dict[str, set[int] | None] = {}
    flat_files: list[str] = []
    for item in files_arg:
        for part in item.split(","):
            p = part.strip()
            if p:
                flat_files.append(_relativize_repo_path(repo_resolved, p))
    for f in flat_files:
        targets[f] = None

    flat_lines: list[str] = []
    for item in lines_arg:
        for part in item.split(","):
            p = part.strip()
            if p:
                flat_lines.append(p)

    for spec in flat_lines:
        if ":" in spec:
            f_part, range_part = spec.rsplit(":", 1)
            rel = _relativize_repo_path(repo_resolved, f_part.strip())
        elif len(flat_files) == 1:
            rel = flat_files[0]
            range_part = spec
        else:
            continue

        line_set = targets.get(rel)
        if line_set is None:
            line_set = set()
            targets[rel] = line_set

        if "-" in range_part:
            a_str, b_str = range_part.split("-", 1)
            line_set.update(range(int(a_str), int(b_str) + 1))
        else:
            line_set.add(int(range_part))

    # Filter out nonexistent paths.
    return {rel: lines for rel, lines in targets.items() if (repo_resolved / rel).is_file()}


def _pos_in_span(line: int, col: int, span: tuple[int, int, int, int]) -> bool:
    s_line, s_col, e_line, e_col = span
    return (s_line, s_col) <= (line, col) <= (e_line, e_col)


def collect_mutants_in_file(
    rel_posix: str,
    source: str,
    target_lines: set[int] | None,
) -> list[Mutant]:
    """Find deterministic single-point AST/token mutants on targeted lines."""
    try:
        tree = ast.parse(source, filename=rel_posix)
    except SyntaxError:
        return []

    compare_spans: list[tuple[int, int, int, int]] = []
    boolop_spans: list[tuple[int, int, int, int]] = []
    boolconst_spans: list[tuple[int, int, int, int]] = []

    for node in ast.walk(tree):
        if not isinstance(node, (ast.expr, ast.stmt)):
            continue
        end_lineno = getattr(node, "end_lineno", None)
        end_col = getattr(node, "end_col_offset", None)
        if end_lineno is None or end_col is None:
            continue
        span = (node.lineno, node.col_offset, end_lineno, end_col)
        if isinstance(node, ast.Compare):
            compare_spans.append(span)
        elif isinstance(node, ast.BoolOp):
            boolop_spans.append(span)
        elif isinstance(node, ast.Constant) and type(node.value) is bool:
            boolconst_spans.append(span)

    raw_lines = source.splitlines(keepends=True)
    line_offsets: list[int] = [0]
    for ln in raw_lines:
        line_offsets.append(line_offsets[-1] + len(ln))

    mutants: list[Mutant] = []
    try:
        tokens = list(tokenize.generate_tokens(io.StringIO(source).readline))
    except tokenize.TokenError:
        return []

    for tok in tokens:
        if tok.string not in MUTATION_MAP:
            continue
        s_line, s_col = tok.start
        e_line, e_col = tok.end
        if s_line != e_line:
            continue
        if target_lines is not None and s_line not in target_lines:
            continue

        byte_col = len(raw_lines[s_line - 1][:s_col].encode("utf8"))  # // CHANGED AST columns are bytes.
        allowed = False
        if tok.string in COMPARE_TOKENS:
            allowed = any(_pos_in_span(s_line, byte_col, sp) for sp in compare_spans)
        elif tok.string in BOOLOP_TOKENS:
            allowed = any(_pos_in_span(s_line, byte_col, sp) for sp in boolop_spans)
        elif tok.string in BOOLCONST_TOKENS:
            allowed = any(_pos_in_span(s_line, byte_col, sp) for sp in boolconst_spans)

        if not allowed:
            continue

        start_char = line_offsets[s_line - 1] + s_col
        end_char = line_offsets[e_line - 1] + e_col
        line_text = raw_lines[s_line - 1].rstrip("\r\n")
        mutants.append(
            Mutant(
                file=rel_posix,
                line=s_line,
                col=s_col,
                start_char=start_char,
                end_char=end_char,
                original=tok.string,
                mutated=MUTATION_MAP[tok.string],
                line_text=line_text.strip(),
            )
        )

    mutants.sort(key=lambda m: (m.file, m.line, m.col))
    return mutants


def _copy_repo_file(src: Path, dst: Path) -> None:
    dst.parent.mkdir(parents=True, exist_ok=True)
    if src.is_symlink():
        shutil.copy2(src, dst, follow_symlinks=False)
    elif src.is_file():
        shutil.copy2(src, dst)


def _copy_fixture_path(repo: Path, ws: Path, raw_fixture: str) -> None:
    rel = _relativize_repo_path(repo.resolve(), raw_fixture)
    src = repo / rel
    if not src.exists():
        return
    if src.is_file() or src.is_symlink():
        _copy_repo_file(src, ws / rel)
        return
    if src.is_dir():
        for child in src.rglob("*"):
            rel_child = child.relative_to(repo)
            if any(part in IGNORED_DIR_NAMES for part in rel_child.parts):
                continue
            if child.is_file() or child.is_symlink():
                _copy_repo_file(child, ws / rel_child)


def _build_isolated_workspace(
    repo: Path,
    ws: Path,
    fixtures: list[str] | None = None,
    extra_targets: list[str] | None = None,
    allow_untracked: bool = False,
) -> None:
    """Populate isolated workspace from Git tracked files + explicit fixtures only."""
    proc = subprocess.run(
        ["git", "ls-files", "-z", *(["--cached", "--others", "--exclude-standard"] if allow_untracked else [])],
        cwd=str(repo),
        capture_output=True,
        check=False,
    )
    if proc.returncode == 0:
        ws.mkdir(parents=True, exist_ok=True)
        for raw_entry in proc.stdout.split(b"\x00"):
            if not raw_entry:
                continue
            rel = raw_entry.decode("utf-8", errors="replace")
            if any(part in IGNORED_DIR_NAMES for part in Path(rel).parts):
                continue
            src = repo / rel
            if src.exists() or src.is_symlink():
                _copy_repo_file(src, ws / rel)
        for rel in extra_targets or []:
            src = repo / rel
            if (src.exists() or src.is_symlink()) and not (ws / rel).exists():
                _copy_repo_file(src, ws / rel)
        for fix in fixtures or []:
            _copy_fixture_path(repo, ws, fix)
    else:
        # A subdirectory can share a Git index with an ancestor.
        if any((parent / ".git").exists() for parent in (repo, *repo.parents)):
            err_tail = proc.stderr.decode("utf-8", errors="replace").strip()[-500:]
            raise WorkspaceIsolationError(
                f"git ls-files failed inside Git repository (exit {proc.returncode}): {err_tail}"
            )
        shutil.copytree(repo, ws, symlinks=True, ignore=IGNORED_COPY_PATTERNS)


def _early_report(status: str, t0: float, *, baseline_passed: bool = False, kill_rate: float = 0.0, **extra: Any) -> dict[str, Any]:
    return {
        "status": "UNMEASURED", "reason": status, "risk_tier": "high", "baseline_passed": baseline_passed, "mutants_tested": 0, "killed": 0,
        "survived": 0, "timeouts": 0, "inconclusive": 0, "kill_rate": kill_rate,
        "survivors": [], "inconclusive_mutants": [], "elapsed_ms": int((time.monotonic() - t0) * 1000), **extra,
    }


def run_mutation_probe(
    repo: Path,
    test_cmd: str,
    base: str | None = None,
    files: list[str] | None = None,
    lines: list[str] | None = None,
    max_mutants: int = 8,
    timeout: int = 60,
    fixtures: list[str] | None = None,
    env: dict[str, str] | None = None,
    allow_untracked: bool = False,
) -> dict[str, Any]:
    """Run diff-scoped mutation probe in an isolated temporary copy of repo."""
    t0 = time.monotonic()
    repo = repo.resolve()
    formatted_cmd = _format_test_cmd(test_cmd)

    try:
        if files or lines:
            targets = _parse_explicit_targets(repo, list(files or []), list(lines or []))
        else:
            diff_targets = _parse_git_diff_lines(repo, base)
            # Test edits are checked by assertion preservation, never mutated as production code.
            targets = {k: v for k, v in diff_targets.items()
                       if not (Path(k).match("test_*.py") or Path(k).match("*_test.py") or "tests" in Path(k).parts)}
    except GitDiffError as exc:
        return _early_report("GIT_DIFF_FAILED", t0, error=str(exc))
    except TargetPathError as exc:
        return _early_report("INVALID_TARGET_PATH", t0, error=str(exc))

    all_mutants: list[Mutant] = []
    for rel_posix in sorted(targets.keys()):
        file_path = repo / rel_posix
        if not file_path.is_file():
            continue
        source = file_path.read_text(encoding="utf-8", errors="replace")
        all_mutants.extend(collect_mutants_in_file(rel_posix, source, targets[rel_posix]))

    selected_mutants = all_mutants[: max(0, max_mutants)]

    with tempfile.TemporaryDirectory(prefix="ped_mut_") as td:
        ws = Path(td) / "repo"
        try:
            _build_isolated_workspace(repo, ws, fixtures=fixtures, extra_targets=list(targets.keys()), allow_untracked=allow_untracked)
        except WorkspaceIsolationError as exc:
            return _early_report("WORKSPACE_ISOLATION_FAILED", t0, error=str(exc))
        except TargetPathError as exc:
            return _early_report("INVALID_TARGET_PATH", t0, error=str(exc))
        if not selected_mutants:
            if all_mutants:
                return _early_report("zero_budget", t0)
            return {**_early_report("no_mutants", t0),
                    "status": "NO_MUTANTS_IN_DIFF", "risk_tier": None}
        return _measure(ws.resolve(), selected_mutants, formatted_cmd, timeout, env, t0)


# Let unittest parse the original command and load its suite in every process.
_SUITE = """
import json, sys, unittest
from pathlib import Path
wanted = set(json.loads(sys.argv.pop(1)))
seen = set()
def select(suite):
    if type(suite) is not unittest.TestSuite:
        raise ValueError("unsupported custom suite")
    selected = unittest.TestSuite()
    for test in suite:
        if isinstance(test, unittest.TestSuite):
            selected.addTest(select(test))
            continue
        module = type(test).__module__
        path = Path(sys.modules[module].__file__).resolve().relative_to(Path.cwd().resolve())
        name = ".".join(path.with_suffix("").parts).removesuffix(".__init__")
        ident = name + test.id()[len(module):]
        if not test.id().startswith(module + ".") or ident in seen:
            raise ValueError("ambiguous test ID")
        seen.add(ident)
        if ident in wanted:
            selected.addTest(test)
    return selected
class Program(unittest.main):
    def runTests(self):
        if self.testLoader.errors:
            raise ValueError(self.testLoader.errors)
        self.test = select(self.test)
        if not wanted:
            print(json.dumps(sorted(seen)))
            return
        if not wanted <= seen:
            raise ValueError("test selection changed")
        super().runTests()
Program(module=None)
"""


def _suite_command(ws: Path, test_cmd: str) -> tuple[str, ...]:
    from riglock.policy.env import parse_command_argv
    args = parse_command_argv(test_cmd)
    if "-m" not in args:
        return ()
    i = args.index("-m")
    if not i or args[i:i+2] != ["-m", "unittest"] or any(a not in ("-B", "-O", "-OO") for a in args[1:i]):
        return ()
    options = args[i+2:]
    skip_next = False
    for index, option in enumerate(options):
        if skip_next:
            skip_next = False
            continue
        if option in ("-p", "--pattern"):
            if index + 1 == len(options):
                return ()
            skip_next = True
        elif option in ("-s", "--start-directory", "-t", "--top-level-directory"):
            if index + 1 == len(options) or not (ws / options[index+1]).resolve().is_relative_to(ws):
                return ()
            skip_next = True
        elif option.startswith("-") and option not in ("-v", "--verbose", "-q", "--quiet", "-f", "--failfast"):
            return ()
        elif not (ws / option).resolve().is_relative_to(ws):
            return ()
    return (*args[:i], "-B", "-c", _SUITE, *options)


def _selection(command: tuple[str, ...]) -> str:
    index = command.index(_SUITE)
    original = subprocess.list2cmdline([*command[:index-1], "-m", "unittest", *command[index+2:]])
    return f"{original} [selected {command[index+1]}]"


def _suite_run(command: tuple[str, ...], ws: Path, timeout: int,
               env: dict[str, str] | None) -> tuple[int, str, bool]:
    try:
        return _run_cmd(list(command), cwd=ws, timeout=timeout, env=env, truncate=False)
    except OSError as exc:
        return 1, str(exc), False


def _measure(ws: Path, mutants: list[Mutant], test_cmd: str, timeout: int,
             env: dict[str, str] | None, t0: float) -> dict[str, Any]:
    from riglock.harnesses.symbol_graph import test_closure, testmap
    graph = testmap(ws)
    commands: dict[tuple[str, int], tuple[str, ...]] = {}
    runner = _suite_command(ws, test_cmd)
    if not runner:
        return _early_report("no_selector", t0)
    boundary = runner.index(_SUITE) + 1
    rc, output, expired = _suite_run((*runner[:boundary], "[]", *runner[boundary:]), ws, timeout, env)
    if expired or rc:
        return _early_report("timeout" if expired else "baseline_invalid", t0, timeouts=int(expired))
    try:
        discovered = set(json.loads(output))
    except (ValueError, TypeError):
        return _early_report("no_selector", t0)
    for candidate in mutants:
        try:
            _assert_contained_write_target(ws, candidate.file)
        except (WorkspaceIsolationError, TargetPathError) as exc:
            return _early_report("SYMLINK_ESCAPE_BLOCKED", t0, error=str(exc))
        names = [n for n in test_closure(graph, candidate.file, candidate.line) if n in discovered]
        if not names:
            return _early_report("no_selector", t0, file=candidate.file, line=candidate.line)
        commands[candidate.file, candidate.line] = (*runner[:boundary], json.dumps(names), *runner[boundary:])
    for command in sorted(set(commands.values())):
        rc, output, expired = _suite_run(command, ws, timeout, env)
        if expired or rc or not re.search(r"Ran [1-9]\d* tests?", output) or "skipped=" in output:
            return _early_report("timeout" if expired else "baseline_invalid", t0,
                                 baseline_output=output, test_command=_selection(command), timeouts=int(expired))
    return _probe_results(ws, mutants, commands, timeout, env, t0)


def _probe_results(ws: Path, mutants: list[Mutant], commands: dict[tuple[str, int], tuple[str, ...]],
                   timeout: int, env: dict[str, str] | None, t0: float) -> dict[str, Any]:
    killed = timeouts = 0
    survivors: list[dict[str, Any]] = []
    inconclusive: list[dict[str, Any]] = []
    for m in mutants:
        path = _assert_contained_write_target(ws, m.file)
        original = path.read_text(encoding="utf-8")
        command = commands[m.file, m.line]
        item = dict(file=m.file, line=m.line, column=m.col, original=m.original,
                    mutated=m.mutated, context=m.line_text, test_command=_selection(command))
        try:
            path.write_text(original[:m.start_char] + m.mutated + original[m.end_char:], encoding="utf-8", newline="\n")
            rc, output, expired = _suite_run(command, ws, timeout, env)
        except (OSError, subprocess.SubprocessError) as exc:
            rc, output, expired = 1, str(exc), False
        finally:
            path.write_text(original, encoding="utf-8", newline="\n")
        if expired or not re.search(r"Ran [1-9]\d* tests?", output) or "skipped=" in output or "errors=" in output:
            timeouts += int(expired)
            inconclusive.append({**item, "reason": "timeout" if expired else "infra_error", "detail": output})
        elif rc == 1 and re.search(r"FAILED \(failures=[1-9]\d*", output):
            killed += 1
        elif rc != 0:
            inconclusive.append({**item, "reason": "infra_error", "detail": output})
        else:
            survivors.append({**item, "fix_hint": f"Add a test distinguishing {m.original} from {m.mutated}."})
    status = "UNMEASURED" if inconclusive else "FAIL" if survivors else "PASS"
    return {
        "status": status, "risk_tier": "high" if inconclusive else None,
        "baseline_passed": True, "mutants_tested": len(mutants), "killed": killed,
        "survived": len(survivors), "timeouts": timeouts, "inconclusive": len(inconclusive),
        "kill_rate": round(killed / len(mutants), 4), "survivors": survivors,
        "inconclusive_mutants": inconclusive, "elapsed_ms": int((time.monotonic() - t0) * 1000),
    }


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(
        description="PED v6.0 Diff-Scoped 0-Token Mutation Probe."
    )
    ap.add_argument("--repo", default=".", help="Target repository path (default: .)")
    ap.add_argument("--base", default=None, help="Git base ref for diff (default: HEAD~1)")
    ap.add_argument("--files", action="append", default=[], help="Explicit target file(s)")
    ap.add_argument("--lines", action="append", default=[], help="Explicit file:start-end lines")
    ap.add_argument("--test-cmd", required=True, help="Test command to run in isolated copy")
    ap.add_argument("--max-mutants", type=int, default=8, help="Max mutants to test (default: 8)")
    ap.add_argument("--timeout", type=int, default=60, help="Per-run timeout in seconds")
    ap.add_argument("--allow-untracked", action="store_true")
    ap.add_argument("--fixture", action="append", default=[], help="Extra untracked fixture path to include in isolated copy")
    args = ap.parse_args(argv)

    repo = Path(args.repo)
    if not repo.is_dir():
        print(json.dumps({"status": "FAIL", "baseline_passed": False, "error": f"Repo not found: {repo}"}))
        return 1

    report = run_mutation_probe(
        repo=repo,
        test_cmd=args.test_cmd,
        base=args.base,
        files=args.files,
        lines=args.lines,
        max_mutants=args.max_mutants,
        timeout=args.timeout,
        fixtures=args.fixture, allow_untracked=args.allow_untracked,
    )
    # Preserve non-ASCII paths in JSON on legacy stdout encodings.
    print(json.dumps(report, indent=2))
    ok = (
        (report["baseline_passed"] or report["status"] == "NO_MUTANTS_IN_DIFF")
        and len(report["survivors"]) == 0
        and report.get("timeouts", 0) == 0
        and report.get("inconclusive", 0) == 0
        and report.get("status") in {"PASS", "NO_MUTANTS_IN_DIFF"}
    )
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
