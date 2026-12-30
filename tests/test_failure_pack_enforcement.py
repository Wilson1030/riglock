"""Regression tests for enforcing enabled Failure Packs across check, pre-commit, and static gate."""

from __future__ import annotations

import contextlib
import io
import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from typing import Any
from unittest.mock import patch

from riglock import cli
from riglock.harnesses import git_gate
from riglock.harnesses import static_quality_gate as sqg
from riglock.policy import failure_packs


def _git(repo: Path, *args: str) -> str:
    proc = subprocess.run(
        ["git", *args],
        cwd=str(repo),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=True,
    )
    return proc.stdout.strip()


def _init_repo(root: Path, files: dict[str, str]) -> Path:
    root.mkdir(parents=True, exist_ok=True)
    _git(root, "init", "-b", "main")
    _git(root, "config", "user.name", "RigLock Test")
    _git(root, "config", "user.email", "test@riglock.invalid")
    for rel, content in files.items():
        dest = root / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_text(content, encoding="utf-8", newline="\n")
    _git(root, "add", "-A")
    _git(root, "commit", "--no-gpg-sign", "-m", "chore: initial clean commit")
    return root


def _write_and_stage(repo: Path, rel: str, content: str) -> None:
    dest = repo / rel
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_text(content, encoding="utf-8", newline="\n")
    _git(repo, "add", rel)


def _run_cli_json(argv: list[str]) -> tuple[int, dict[str, Any]]:
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        rc = cli.main(argv)
    return rc, json.loads(buf.getvalue())


def _run_git_gate_json(repo: Path) -> tuple[int, dict[str, Any]]:
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        rc = git_gate.main(["pre-commit-check", "--repo", str(repo), "--format", "json"])
    return rc, json.loads(buf.getvalue())


class TestFailurePackEnforcement(unittest.TestCase):
    def test_shadow_mode_does_not_block_check_pre_commit_or_static_gate(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = _init_repo(Path(tmp) / "repo", {"app.py": "VALUE = 1\n"})
            failure_packs.save_pack_state(repo, {"python-pytest": "shadow"})
            _write_and_stage(repo, "app.py", "def bad(items=[]):\n    return items\n")

            rc_check, payload_check = _run_cli_json(["check", "--repo", str(repo), "--format", "json"])
            self.assertEqual(rc_check, 0, payload_check)

            rc_gate, payload_gate = _run_git_gate_json(repo)
            self.assertEqual(rc_gate, 0, payload_gate)

            sqg_report = sqg.evaluate_repo(repo, typecheck=False)
            self.assertTrue(sqg_report["passed"], sqg_report["violations"])

    def test_enforced_python_pack_blocks_all_gates_with_staged_index_fidelity(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = _init_repo(Path(tmp) / "repo", {"app.py": "VALUE = 1\n"})
            rc_enable, enable_out = _run_cli_json(["pack", "enable", "python-pytest", "--repo", str(repo), "--json"])
            self.assertEqual(rc_enable, 0, enable_out)
            self.assertTrue(enable_out["promoted"])

            _write_and_stage(repo, "app.py", "def bad(items=[]):\n    return items\n")

            # Static quality gate inspects the repo files on disk and fails on mutable default.
            sqg_report = sqg.evaluate_repo(repo, typecheck=False)
            self.assertFalse(sqg_report["passed"])
            self.assertTrue(
                any(
                    v["rule_id"] == "PY_MUTABLE_DEFAULT_ARG" and v.get("pack_id") == "python-pytest"
                    for v in sqg_report["violations"]
                ),
                sqg_report["violations"],
            )

            # Clean the working-tree copy WITHOUT staging; staged index still holds the violation.
            (repo / "app.py").write_text("def clean(items=None):\n    return items\n", encoding="utf-8", newline="\n")

            rc_check, payload_check = _run_cli_json(["check", "--repo", str(repo), "--format", "json"])
            self.assertNotEqual(rc_check, 0)
            self.assertTrue(
                any(
                    v["rule_id"] == "PY_MUTABLE_DEFAULT_ARG" and v.get("pack_id") == "python-pytest"
                    for v in payload_check["violations"]
                ),
                payload_check,
            )

            rc_gate, payload_gate = _run_git_gate_json(repo)
            self.assertNotEqual(rc_gate, 0)
            self.assertTrue(
                any(
                    v["rule_id"] == "PY_MUTABLE_DEFAULT_ARG" and v.get("pack_id") == "python-pytest"
                    for v in payload_gate["violations"]
                ),
                payload_gate,
            )

    def test_enabling_pack_invalidates_cached_clean_check_verdict(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = _init_repo(Path(tmp) / "repo", {"app.py": "VALUE = 1\n"})
            _write_and_stage(repo, "app.py", "def bad(items=[]):\n    return items\n")

            # Before enabling pack: check passes and populates the incremental receipt cache.
            rc_before, payload_before = _run_cli_json(["check", "--repo", str(repo), "--format", "json"])
            self.assertEqual(rc_before, 0, payload_before)

            # Enable python-pytest pack without touching the staged file.
            rc_enable, enable_out = _run_cli_json(["pack", "enable", "python-pytest", "--repo", str(repo), "--json"])
            self.assertEqual(rc_enable, 0, enable_out)

            # Re-running riglock check MUST miss cache and fail on the staged violation.
            rc_after, payload_after = _run_cli_json(["check", "--repo", str(repo), "--format", "json"])
            self.assertNotEqual(rc_after, 0, payload_after)
            self.assertTrue(
                any(
                    v["rule_id"] == "PY_MUTABLE_DEFAULT_ARG" and v.get("pack_id") == "python-pytest"
                    for v in payload_after["violations"]
                ),
                payload_after,
            )

    def test_clean_staged_file_passes_even_with_dirty_working_tree(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = _init_repo(Path(tmp) / "repo", {"app.py": "VALUE = 1\n"})
            rc_enable, _ = _run_cli_json(["pack", "enable", "python-pytest", "--repo", str(repo), "--json"])
            self.assertEqual(rc_enable, 0)

            _write_and_stage(repo, "app.py", "def clean(items: list[str] | None = None) -> list[str]:\n    return items or []\n")

            sqg_clean = sqg.evaluate_repo(repo, typecheck=False)
            self.assertTrue(sqg_clean["passed"], sqg_clean["violations"])

            # Introduce an unstaged violation in working tree; staged index remains clean.
            (repo / "app.py").write_text("def dirty(items=[]):\n    return items\n", encoding="utf-8", newline="\n")

            rc_check, payload_check = _run_cli_json(["check", "--repo", str(repo), "--format", "json"])
            self.assertEqual(rc_check, 0, payload_check)

            rc_gate, payload_gate = _run_git_gate_json(repo)
            self.assertEqual(rc_gate, 0, payload_gate)

    def test_non_python_packs_enforced_in_check_pre_commit_and_static_gate(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = _init_repo(
                Path(tmp) / "repo",
                {"src/App.tsx": "export function App() { return <div>ok</div>; }\n", "scripts/run.sh": "echo ok\n"},
            )
            rc_ts, _ = _run_cli_json(["pack", "enable", "ts-react", "--repo", str(repo), "--json"])
            rc_win, _ = _run_cli_json(["pack", "enable", "windows-git", "--repo", str(repo), "--json"])
            self.assertEqual(rc_ts, 0)
            self.assertEqual(rc_win, 0)

            _write_and_stage(
                repo,
                "src/App.tsx",
                "export function App({ s }: { s: string }) { return <div dangerouslySetInnerHTML={{__html: s}} />; }\n",
            )
            _write_and_stage(repo, "scripts/run.sh", "HOOKS='.git/hooks'\n")

            rc_check, payload_check = _run_cli_json(["check", "--repo", str(repo), "--format", "json"])
            self.assertNotEqual(rc_check, 0)
            check_rules = {(v.get("pack_id"), v["rule_id"]) for v in payload_check["violations"]}
            self.assertIn(("ts-react", "TS_DANGEROUS_HTML"), check_rules)
            self.assertIn(("windows-git", "WIN_HARDCODED_GIT_HOOKS"), check_rules)

            rc_gate, payload_gate = _run_git_gate_json(repo)
            self.assertNotEqual(rc_gate, 0)
            gate_rules = {(v.get("pack_id"), v["rule_id"]) for v in payload_gate["violations"]}
            self.assertIn(("ts-react", "TS_DANGEROUS_HTML"), gate_rules)
            self.assertIn(("windows-git", "WIN_HARDCODED_GIT_HOOKS"), gate_rules)

            sqg_report = sqg.evaluate_repo(repo, typecheck=False)
            self.assertFalse(sqg_report["passed"])
            sqg_rules = {(v.get("pack_id"), v["rule_id"]) for v in sqg_report["violations"]}
            self.assertIn(("ts-react", "TS_DANGEROUS_HTML"), sqg_rules)
            self.assertIn(("windows-git", "WIN_HARDCODED_GIT_HOOKS"), sqg_rules)

    def test_invalid_utf8_pack_state_does_not_crash_check_or_static_gate(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = _init_repo(Path(tmp) / "repo", {"app.py": "VALUE = 1\n"})
            state_path = repo / failure_packs.PACK_STATE_REL
            state_path.parent.mkdir(parents=True, exist_ok=True)
            state_path.write_bytes(b"\xff")
            _write_and_stage(repo, "app.py", "def bad(items=[]):\n    return items\n")

            rc_check, payload_check = _run_cli_json(["check", "--repo", str(repo), "--format", "json"])
            self.assertEqual(rc_check, 0, payload_check)

            rc_gate, payload_gate = _run_git_gate_json(repo)
            self.assertEqual(rc_gate, 0, payload_gate)

            sqg_report = sqg.evaluate_repo(repo, typecheck=False)
            self.assertTrue(sqg_report["passed"], sqg_report["violations"])

    def test_pre_scan_pack_digest_prevents_mid_run_enable_from_poisoning_receipt(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = _init_repo(Path(tmp) / "repo", {"app.py": "VALUE = 1\n"})
            _write_and_stage(repo, "app.py", "def bad(items=[]):\n    return items\n")

            orig_scan = git_gate._staged_failure_pack_violations

            def _scan_then_enable(
                staged_files: list[str],
                source_loader: Any,
                pack_ids: Any,
            ) -> list[dict[str, Any]]:
                hits = orig_scan(staged_files, source_loader, pack_ids)
                failure_packs.save_pack_state(repo, {"python-pytest": "enforce"})
                return hits

            with patch.object(git_gate, "_staged_failure_pack_violations", side_effect=_scan_then_enable):
                rc_first, payload_first = _run_cli_json(["check", "--repo", str(repo), "--format", "json"])
            self.assertEqual(rc_first, 0, payload_first)

            # Next check MUST NOT reuse the cached clean receipt stamped with the pre-scan digest.
            rc_second, payload_second = _run_cli_json(["check", "--repo", str(repo), "--format", "json"])
            self.assertNotEqual(rc_second, 0, payload_second)
            self.assertTrue(
                any(
                    v["rule_id"] == "PY_MUTABLE_DEFAULT_ARG" and v.get("pack_id") == "python-pytest"
                    for v in payload_second["violations"]
                ),
                payload_second,
            )

    def test_leading_dot_paths_preserved_and_real_tests_dir_still_excluded(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = _init_repo(Path(tmp) / "repo", {"README.md": "ok\n"})
            failure_packs.save_pack_state(repo, {"rust-cli": "enforce", "windows-git": "enforce"})

            _write_and_stage(repo, ".tests/app.rs", "fn run() { todo!(); }\n")
            _write_and_stage(repo, ".github/x.sh", "HOOKS='.git/hooks'\n")

            rc_check, payload_check = _run_cli_json(["check", "--repo", str(repo), "--format", "json"])
            self.assertNotEqual(rc_check, 0, payload_check)
            by_file = {(v["file"], v["rule_id"]) for v in payload_check["violations"]}
            self.assertIn((".tests/app.rs", "RS_TODO_UNIMPLEMENTED"), by_file)
            self.assertIn((".github/x.sh", "WIN_HARDCODED_GIT_HOOKS"), by_file)

            sqg_report = sqg.evaluate_repo(repo, typecheck=False)
            self.assertFalse(sqg_report["passed"])
            sqg_by_file = {(v["file"], v["rule_id"]) for v in sqg_report["violations"]}
            self.assertIn((".tests/app.rs", "RS_TODO_UNIMPLEMENTED"), sqg_by_file)
            self.assertIn((".github/x.sh", "WIN_HARDCODED_GIT_HOOKS"), sqg_by_file)

            # Normal tests/app.rs remains excluded under rust-cli.
            repo_excl = _init_repo(Path(tmp) / "repo_excl", {"README.md": "ok\n"})
            failure_packs.save_pack_state(repo_excl, {"rust-cli": "enforce"})
            _write_and_stage(repo_excl, "tests/app.rs", "fn run() { todo!(); }\n")
            rc_excl, payload_excl = _run_cli_json(["check", "--repo", str(repo_excl), "--format", "json"])
            self.assertEqual(rc_excl, 0, payload_excl)

    def test_task_level_run_static_quality_check_enforces_python_and_non_python_packs(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = _init_repo(Path(tmp) / "repo", {"app.py": "def bad(items=[]):\n    return items\n"})
            failure_packs.save_pack_state(repo, {"python-pytest": "enforce", "rust-cli": "enforce"})
            (repo / "src").mkdir(parents=True, exist_ok=True)
            (repo / "src" / "lib.rs").write_text("pub fn run() { todo!(); }\n", encoding="utf-8", newline="\n")

            py_v, py_status = git_gate._run_static_quality_check(repo, {}, ["app.py"])
            self.assertEqual(py_status["status"], "FAIL")
            self.assertTrue(
                any(v["rule_id"] == "PY_MUTABLE_DEFAULT_ARG" and v.get("pack_id") == "python-pytest" for v in py_v),
                py_v,
            )

            rs_v, rs_status = git_gate._run_static_quality_check(repo, {}, ["src/lib.rs"])
            self.assertEqual(rs_status["status"], "FAIL")
            self.assertTrue(
                any(v["rule_id"] == "RS_TODO_UNIMPLEMENTED" and v.get("pack_id") == "rust-cli" for v in rs_v),
                rs_v,
            )

    def test_mutable_default_arg_reports_exact_def_line_after_blank_lines(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = _init_repo(Path(tmp) / "repo", {"app.py": "VALUE = 1\n"})
            failure_packs.save_pack_state(repo, {"python-pytest": "enforce"})
            _write_and_stage(repo, "app.py", "VALUE = 1\n\n\ndef bad(items=[]):\n    return items\n")

            rc_check, payload_check = _run_cli_json(["check", "--repo", str(repo), "--format", "json"])
            self.assertNotEqual(rc_check, 0, payload_check)
            matches = [v for v in payload_check["violations"] if v["rule_id"] == "PY_MUTABLE_DEFAULT_ARG"]
            self.assertEqual(len(matches), 1, payload_check)
            self.assertEqual(matches[0]["line"], 4)

    def test_falsy_custom_rule_pattern_is_skipped_and_binary_blobs_ignored(self) -> None:
        self.assertEqual(failure_packs.evaluate_rules_on_text([{"rule_id": "R1", "pattern": None}], "a.py", "None\n"), [])
        self.assertEqual(failure_packs.evaluate_rules_on_text([{"rule_id": "R2", "pattern": ""}], "a.py", "x\n"), [])
        self.assertIsNone(failure_packs.decode_pack_bytes(b"def bad(x=[]):\x00\n"))
        self.assertFalse(failure_packs.is_scannable_text("def bad(x=[]):\x00\n"))


if __name__ == "__main__":
    unittest.main()
