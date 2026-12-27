"""PED v6.0 focused dispatch and measurement regressions."""
import hashlib
import json
from riglock.harnesses import git_gate
import subprocess
import tempfile
import unittest
from pathlib import Path
from typing import Any
from unittest.mock import patch

from riglock.harnesses import context_audit_monitor as monitor
from riglock.harnesses import context_slice as ctx
from riglock.harnesses import ped_runner
from riglock.harnesses import run_check


@patch.dict("os.environ", {"RIGLOCK_PED_PROFILE":"1"})
class DispatchTests(unittest.TestCase):
    def setUp(self) -> None:
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.repo = Path(folder.name)
        self.file = self.repo / "a space.py"
        self.file.write_text("@cache\ndef data():\n    return 125\n", encoding="utf8")
        cfg = self.repo / ctx.FEATURE_MAP_REL
        cfg.parent.mkdir()
        cfg.write_text(json.dumps({"version": 1, "features": {"core": {
            "summary": "starter", "risk_tier": "high", "shared_locks": ["schema"],
            "entrypoints": [], "owned_files": [], "invariants": ["stable"]}}}), encoding="utf8")

    def test_starter_map_and_runner_keep_scope(self) -> None:
        text = ctx.build_feature_slice(self.repo, "core", files=[self.file.name])
        self.assertIn("return 125", text)
        active = self.repo / "active"
        result = ped_runner._stage_spawn_and_slice(
            self.repo, active, "probe", "core", True, ["pass"], [], files=self.file.name)
        self.assertIsNone(result)
        text = (active / "CONTEXT_SLICE.md").read_text(encoding="utf8")
        for token in ["high", "schema", "stable", self.file.name, "1-3 data", "callers not scanned"]:
            self.assertIn(token, text)
        self.assertNotIn("return 125", text)

    def test_full_slice_omits_only_invisible_work(self) -> None:
        with patch.object(ctx, "find_reverse_callers", return_value=["dep.py:1"]) as scan:
            text = ctx.build_fallback_slice(self.repo, [self.file.name])
            self.assertIn("dep.py:1", text)
            for limit in range(1, len(text.splitlines())+1):
                expected = ctx._truncate_slice_lines(text.splitlines(), limit)
                self.assertEqual(ctx.build_fallback_slice(self.repo, [self.file.name], max_lines=limit), expected)
            scan.reset_mock()
            ctx.build_fallback_slice(self.repo, [self.file.name], max_lines=2)
            scan.assert_not_called()

    def test_expand_keeps_explicit_target(self) -> None:
        cfg = self.repo / ctx.FEATURE_MAP_REL
        data = json.loads(cfg.read_text())
        data["features"]["core"].update(owned_files=["mapped.py"], entrypoints=["mapped.py"])
        (self.repo / "mapped.py").write_text("irrelevant = 1")
        cfg.write_text(json.dumps(data))
        expanded = ctx.build_feature_slice(self.repo, "core", files=[self.file.name])
        self.assertIn("return 125", expanded)
        self.assertNotIn("irrelevant", expanded)
        data["features"]["core"]["entrypoints"] = ["../outside.py"]
        cfg.write_text(json.dumps(data))
        self.assertEqual(ctx.validate_feature_map(self.repo)[0]["rule_id"], "FEATURE_MAP_SCHEMA")

    def test_bounds_and_escape(self) -> None:
        for compact in (True, False):
            with self.assertRaises(ValueError):
                ctx.build_feature_slice(self.repo, "", files=["../private.py"], compact=compact)
        self.file.write_text("".join(f"def fn{i}(): pass\n" for i in range(150)))
        text = ctx.build_feature_slice(self.repo, "core", files=[self.file.name], compact=True)
        self.assertEqual(len(text.splitlines()), 64)
        self.assertIn("truncated", text)
        self.assertIn("stable", text)
        with self.assertRaises(ValueError):
            ctx.build_feature_slice(self.repo, "core", files=[self.file.name], max_lines=3, compact=True)

    def test_git_status_one_snapshot(self) -> None:
        def git(*args: str) -> str:
            return subprocess.check_output(["git", *args], cwd=self.repo, text=True).strip()
        self.assertEqual(run_check.git_probe(self.repo), (None, False))
        git("init", "-q")
        git("add", ".")
        git("-c", "user.name=PED", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture")
        head = git("rev-parse", "HEAD")
        self.assertEqual(run_check.git_probe(self.repo), (head, False))
        git("checkout", "-q", "--detach")
        dest = "name \u03bb.py"
        git("mv", self.file.name, dest)
        (self.repo / ".env").write_text("fixture")
        self.assertEqual(run_check.git_probe(self.repo), (head, True))
        self.assertEqual(ctx._git_changed_files(self.repo), [dest])

    def test_concurrent_fingerprint_matches_serial_format(self) -> None:
        def git(*args: str) -> str:
            return subprocess.check_output(["git", *args], cwd=self.repo, text=True)
        git("init", "-q", "-b", "main")
        git("add", ".")
        git("-c", "user.name=PED", "-c", "user.email=test@example.invalid", "commit", "-qm", "init")
        for branch in ("main", "topic"):
            if branch == "topic":
                git("switch", "-qc", "topic")
                git("-c", "user.name=PED", "-c", "user.email=test@example.invalid", "commit", "-qam", "topic")
            self.file.write_text(branch + " staged")
            git("add", ".")
            self.file.write_text(branch + " unstaged")
            head = git("rev-parse", "HEAD").strip()
            parts = [("HEAD", head), ("BASE_DIFF", git("diff", "--no-color", "HEAD" if branch == "main" else "main..HEAD")),
                     ("WT_DIFF", "" if branch == "main" else git("diff", "--no-color")),
                     ("STAGED_DIFF", git("diff", "--cached", "--no-color")), ("STATUS", git("status", "--porcelain"))]
            payload = "".join(f"==={key}===\n{value}\n" for key, value in parts)
            self.assertEqual(git_gate.compute_tree_fingerprint(self.repo),
                             {"head": head, "diff_sha256": hashlib.sha256(payload.encode()).hexdigest()})

    def test_summary_excludes_missing_totals(self) -> None:
        rows: list[dict[str, Any]] = [{"tokens_in": 90, "tokens_out": 10, "stage_ms": {"build": 20, "total": 35}, "status": "MERGED"},
                {"tokens_in": 200}, {"tokens_in": None, "tokens_out": 0, "status": "HALTED"}]
        report = monitor._telemetry_summary(rows)
        perf = report["performance"]
        self.assertEqual((perf["median_stage_ms"], perf["median_tokens"]), (35, 100))
        self.assertEqual((perf["token_samples"], perf["unknown_token_rows"]), (1, 2))
        self.assertEqual((perf["merged"], perf["halted"]), (1, 1))
        self.assertIsNone(report["strikes"]["strike_rate"])


if __name__ == "__main__":
    unittest.main()
