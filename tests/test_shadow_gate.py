"""Regression tests for Shadow Gate root commit replay and NUL-delimited path parsing."""

from __future__ import annotations

import subprocess
import tempfile
import unittest
from pathlib import Path

from riglock.tasks import shadow_gate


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


def _init_repo(root: Path) -> Path:
    root.mkdir(parents=True, exist_ok=True)
    _git(root, "init", "-b", "main")
    _git(root, "config", "user.name", "RigLock Test")
    _git(root, "config", "user.email", "test@riglock.invalid")
    _git(root, "config", "core.quotePath", "true")
    return root


def _commit_file(repo: Path, rel_path: str, content: str, message: str) -> str:
    dest = repo / rel_path
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_text(content, encoding="utf-8", newline="\n")
    _git(repo, "add", rel_path)
    _git(repo, "commit", "--no-gpg-sign", "-m", message)
    return _git(repo, "rev-parse", "HEAD")


class TestShadowGateRootAndPaths(unittest.TestCase):
    def test_root_commit_only_repo_detects_rule_violation(self) -> None:
        custom_rule = {
            "rule_id": "CUSTOM_FORBIDDEN_MARKER",
            "pattern": r"FORBIDDEN_TOKEN",
            "message": "Forbidden marker detected.",
            "file_globs": ["*.py"],
        }
        with tempfile.TemporaryDirectory() as tmp:
            repo = _init_repo(Path(tmp) / "root_only_bad")
            root_sha = _commit_file(
                repo,
                "src/app.py",
                "VALUE = 'FORBIDDEN_TOKEN'\n",
                "feat: initial root commit",
            )

            report = shadow_gate.replay_rules(repo, [custom_rule], max_commits=10)
            self.assertEqual(report["commits_scanned"], 1)
            self.assertEqual(report["files_scanned"], 1)
            self.assertEqual(report["false_positives"], 1)
            self.assertGreater(report["fp_rate"], 0.0)
            self.assertFalse(report["promotable"])
            self.assertEqual(report["reason"], "false_positives_detected")
            self.assertEqual(len(report["violations"]), 1)
            self.assertEqual(report["violations"][0]["commit"], root_sha)
            self.assertEqual(report["violations"][0]["path"], "src/app.py")

    def test_non_ascii_and_spaced_filenames_scanned_without_mangling(self) -> None:
        rel_path = "src/测试 'quoted' file.py"
        with tempfile.TemporaryDirectory() as tmp:
            repo = _init_repo(Path(tmp) / "unicode_paths")
            root_sha = _commit_file(
                repo,
                rel_path,
                "def bad(items=[]):\n    return items\n",
                "feat: add non-ascii spaced python file",
            )

            report = shadow_gate.replay_pack(repo, "python-pytest", max_commits=10)
            self.assertEqual(report["commits_scanned"], 1)
            self.assertEqual(report["files_scanned"], 1)
            self.assertGreater(report["fp_rate"], 0.0)
            self.assertFalse(report["promotable"])
            self.assertEqual(len(report["violations"]), 1)
            self.assertEqual(report["violations"][0]["commit"], root_sha)
            self.assertEqual(report["violations"][0]["path"], rel_path)
            self.assertEqual(report["violations"][0]["rule_id"], "PY_MUTABLE_DEFAULT_ARG")

    def test_clean_single_and_multi_commit_repos_remain_promotable(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = _init_repo(Path(tmp) / "clean_repo")
            _commit_file(
                repo,
                "src/clean.py",
                "def add(a: int, b: int) -> int:\n    return a + b\n",
                "feat: clean root commit",
            )

            single = shadow_gate.replay_pack(repo, "python-pytest", max_commits=10)
            self.assertEqual(single["commits_scanned"], 1)
            self.assertEqual(single["files_scanned"], 1)
            self.assertEqual(single["fp_rate"], 0.0)
            self.assertTrue(single["promotable"])
            self.assertEqual(single["reason"], "ok")

            _commit_file(
                repo,
                "src/测试 clean file.py",
                "def mul(a: int, b: int) -> int:\n    return a * b\n",
                "feat: clean non-ascii second commit",
            )

            multi = shadow_gate.replay_pack(repo, "python-pytest", max_commits=10)
            self.assertEqual(multi["commits_scanned"], 2)
            self.assertEqual(multi["files_scanned"], 2)
            self.assertEqual(multi["fp_rate"], 0.0)
            self.assertTrue(multi["promotable"])
            self.assertEqual(multi["reason"], "ok")


if __name__ == "__main__":
    unittest.main()
