# Isolated final-accounting and dry-run regressions.
import json
import os
from pathlib import Path
import tempfile
from typing import Any
import unittest
from unittest.mock import patch

from riglock.harnesses import ped_runner, token_accountant


def _usage(path: Path, count: int, cost: float) -> None:
    row = {"message": {"provider": "test", "usage": {
        "input": count, "output": count // 10, "cacheRead": count // 2, "cost": {"total": cost},
    }}}
    with path.open("a", encoding="utf-8") as stream:
        stream.write(json.dumps(row) + "\n")


class RunnerMetricsTests(unittest.TestCase):
    def test_failures_record_once_without_accounting_and_preserve_unknowns(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            target = root / "telemetry.jsonl"
            with patch.object(ped_runner, "_stage_spawn_and_slice", return_value={"stage": "spawn"}):
                code, report = ped_runner.run_pipeline(root, "task", "feature", telemetry_file=str(target))
            rows = [json.loads(line) for line in target.read_text().splitlines()]
            self.assertEqual(code, 1)
            self.assertEqual(len(rows), 1)
            self.assertEqual(rows[0]["status"], "HALTED")
            self.assertIsNone(rows[0]["tokens_in"])
            self.assertIsNone(rows[0]["estimated_cost"])
            self.assertEqual(rows[0]["stage_ms"], report["telemetry"]["stage_ms"])
            self.assertIn("total", rows[0]["stage_ms"])

    def test_logs_are_read_after_work_and_replace_stale_merge_metrics(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            source, target = root / "task.jsonl", root / "telemetry.jsonl"
            def spawn(repo: Path, active: Path, *args: Any, **kwargs: Any) -> None:
                active.mkdir(parents=True)
                _usage(source, 100, 0.1)
            def verify(repo: Path, active: Path, task: str, dry_run: bool, command: str, sim: Any, output: str, stages: list[dict[str, Any]], *args: Any, **kwargs: Any) -> None:
                _usage(source, 200, 0.2)
                Path(output).write_text(json.dumps({"tokens_in": 1, "estimated_cost": 99, "risk_tier": "fast"}))
            with patch.object(ped_runner, "_stage_spawn_and_slice", side_effect=spawn), \
                 patch.object(ped_runner, "_stage_gate_and_heal", return_value=(0, None, "")), \
                 patch.object(ped_runner, "_stage_verify_and_merge", side_effect=verify):
                code, report = ped_runner.run_pipeline(root, "task", "feature",  # mock a successful gate, never enable live simulation.
                    session_files=[source], telemetry_file=str(target), tokens_out=77)
            row = json.loads(target.read_text())
            self.assertEqual(code, 0)
            self.assertEqual(row["tokens_in"], 300)
            self.assertEqual(row["tokens_out"], 77)
            self.assertEqual(row["cache_read_tokens"], 150)
            self.assertAlmostEqual(row["estimated_cost"], 0.3)
            self.assertEqual(row["risk_tier"], "fast")
            self.assertGreater(row["stage_ms"]["verify_merge"], 0)
            self.assertEqual(row["stage_ms"], report["telemetry"]["stage_ms"])
            self.assertNotIn("_merge_record", report["telemetry"])

    def test_no_explicit_logs_never_discovers_global_sessions(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            with patch.dict(os.environ, {"PED_SESSION_FILE": ""}), \
                 patch.object(token_accountant, "account_session_logs") as account, \
                 patch.object(ped_runner, "_stage_spawn_and_slice", return_value={"stage": "spawn"}):
                _, report = ped_runner.run_pipeline(root, "task", "feature", account_logs=True,
                    telemetry_file=str(root / "telemetry.jsonl"), tokens_in=123)
            account.assert_not_called()
            self.assertEqual(report["telemetry"]["tokens_in"], 123)
            self.assertIsNone(report["telemetry"]["tokens_out"])

    def test_task_session_env_and_deduplicated_explicit_sources(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            logs = root / "logs"
            logs.mkdir()
            source = logs / "task.jsonl"
            _usage(source, 100, 0.1)
            with patch.dict(os.environ, {"PED_SESSION_FILE": str(source)}), \
                 patch.object(ped_runner, "_stage_spawn_and_slice", return_value={"stage": "spawn"}):
                _, report = ped_runner.run_pipeline(root, "task", "feature",
                    telemetry_file=str(root / "telemetry.jsonl"))
            self.assertEqual(report["telemetry"]["tokens_in"], 100)
            result = token_accountant.account_session_logs(log_dirs=[logs], session_files=[source, source])
            self.assertEqual(result["tokens_in"], 100)
            self.assertEqual(result["source_files_scanned"], 1)

    def test_missing_or_unsupported_source_is_unknown(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            source = root / "unsupported.jsonl"
            source.write_text(json.dumps({"unrecognized_usage": 0}) + "\n")
            with patch.object(ped_runner, "_stage_spawn_and_slice", return_value={"stage": "spawn"}):
                for source_path in (source, root / "missing.jsonl"):
                    _, report = ped_runner.run_pipeline(root, "task", "feature", session_files=[source_path],
                        telemetry_file=str(root / "telemetry.jsonl"))
                    self.assertIsNone(report["telemetry"]["tokens_in"])
                    self.assertIsNone(report["telemetry"]["estimated_cost"])

    def test_dry_run_has_no_repo_artifacts_commands_or_telemetry(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            with patch.object(ped_runner, "_run_py") as command, \
                 patch.object(ped_runner, "_run_shell_step") as shell:
                code, report = ped_runner.run_pipeline(root, "task", "feature", dry_run=True,
                    simulate_gate=["fail", "pass"], telemetry_file=str(root / "telemetry.jsonl"))
            self.assertEqual(code, 0)
            self.assertEqual(report["status"], "DRY_RUN_OK")
            self.assertEqual(report["dry_run_mode"], "simulation")
            command.assert_not_called()
            shell.assert_not_called()
            self.assertEqual(list(root.iterdir()), [])

    def test_codex_snapshots_and_message_usage_are_not_double_counted(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            source = Path(td) / "rollout-task.jsonl"
            usage = {"input_tokens": 100, "output_tokens": 10, "cached_input_tokens": 50}
            event = {"type": "event_msg", "payload": {"type": "token_count", "cost": 0.1,
                     "estimated_cost": 0.1, "info": {"total_token_usage": usage, "last_token_usage": usage}}}
            message = {"type": "message", "message": {"usage": dict(usage, cost=0.1)}}
            source.write_text("\n".join(json.dumps(row) for row in [message, event, event]) + "\n")
            result = token_accountant.account_session_logs(session_files=[source])
            self.assertEqual(result["tokens_in"], 100)
            self.assertEqual(result["tokens_out"], 10)
            self.assertEqual(result["turns"], 1)
            self.assertEqual(result["estimated_cost"], 0.1)

    def test_accounting_error_preserves_manual_totals_and_pipeline_result(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            with patch.object(token_accountant, "account_session_logs", side_effect=OSError("unreadable")), \
                 patch.object(ped_runner, "_stage_spawn_and_slice", return_value={"stage": "spawn"}):
                code, report = ped_runner.run_pipeline(root, "task", "feature", account_logs=True,
                    session_files=[root / "task.jsonl"], telemetry_file=str(root / "telemetry.jsonl"), tokens_in=99)
            self.assertEqual(code, 1)
            self.assertEqual(report["telemetry"]["tokens_in"], 99)
            self.assertIsNone(report["telemetry"]["estimated_cost"])
            self.assertEqual(report["telemetry"]["accounting_error"], "unreadable")

    # Missing measurements never masquerade as complete zero totals.
    def test_null_codex_info_is_not_counted_as_usage(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            source = root / "rollout-task.jsonl"
            source.write_text(json.dumps({"type": "event_msg", "payload": {"type": "token_count", "info": None}}))
            parsed = token_accountant._parse_session_file(source)
            self.assertFalse(parsed["counted"])
            with patch.object(ped_runner, "_stage_spawn_and_slice", return_value={"stage": "spawn"}):
                _, report = ped_runner.run_pipeline(root, "task", "feature", session_files=[source],
                    telemetry_file=str(root / "telemetry.jsonl"))
            self.assertIsNone(report["telemetry"]["tokens_in"])
            self.assertIsNone(report["telemetry"]["tokens_out"])

    def test_partial_fields_and_cost_are_marked_incomplete(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            source = root / "task.jsonl"
            _usage(source, 100, 0.1)
            with source.open("a") as stream:
                stream.write(json.dumps({"message": {"usage": {"output": 10, "cacheRead": 5}}}) + "\n")
            account = token_accountant.account_session_logs(session_files=[source])
            self.assertEqual(account["tokens_in"], 100)
            self.assertFalse(account["completeness"]["tokens_in"])
            self.assertFalse(account["completeness"]["estimated_cost"])
            with patch.object(ped_runner, "_stage_spawn_and_slice", return_value={"stage": "spawn"}):
                _, report = ped_runner.run_pipeline(root, "task", "feature", session_files=[source],
                    tokens_in=999, telemetry_file=str(root / "telemetry.jsonl"))
            self.assertEqual(report["telemetry"]["tokens_in"], 999)
            self.assertEqual(report["telemetry"]["tokens_out"], 20)
            self.assertIsNone(report["telemetry"]["estimated_cost"])

    def test_missing_source_invalidates_full_aggregate_claim(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            source = root / "task.jsonl"
            _usage(source, 100, 0.1)
            with patch.object(ped_runner, "_stage_spawn_and_slice", return_value={"stage": "spawn"}):
                _, report = ped_runner.run_pipeline(root, "task", "feature",
                    session_files=[source, root / "missing.jsonl"], telemetry_file=str(root / "telemetry.jsonl"))
            self.assertIsNone(report["telemetry"]["tokens_in"])
            self.assertIsNone(report["telemetry"]["estimated_cost"])
            self.assertTrue(report["telemetry"]["accounting_source_errors"])

    def test_dry_run_verification_preserves_existing_evidence(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            for name in ("VERDICT.md", "AUDIT_BRIEF.md"):
                (root / name).write_bytes(b"original verifier evidence\r\n")
            stages: list[dict[str, Any]] = []
            with patch.object(ped_runner, "_run_shell_step") as command:
                error = ped_runner._stage_verify_and_merge(root, root, "task", True,
                    "must not run", ["pass"], str(root / "telemetry.jsonl"), stages)
            self.assertIsNone(error)
            command.assert_not_called()
            for name in ("VERDICT.md", "AUDIT_BRIEF.md"):
                self.assertEqual((root / name).read_bytes(), b"original verifier evidence\r\n")
            self.assertEqual(stages[0]["status"], "skipped")
            self.assertFalse((root / "telemetry.jsonl").exists())

    def test_missing_merge_telemetry_preserves_success(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            with patch.object(ped_runner, "_stage_spawn_and_slice", return_value=None), \
                 patch.object(ped_runner, "_stage_gate_and_heal", return_value=(0, None, "")), \
                 patch.object(ped_runner, "_stage_verify_and_merge", return_value=None):
                code, report = ped_runner.run_pipeline(root, "task", "feature",  # mock a successful gate, never enable live simulation.
                    telemetry_file=str(root / "telemetry.jsonl"))
            self.assertEqual(code, 0)
            self.assertEqual(report["status"], "MERGED")
            self.assertTrue(report["telemetry_error"])
            self.assertEqual(json.loads((root / "telemetry.jsonl").read_text())["status"], "MERGED")

    def test_telemetry_append_failure_preserves_success(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            with patch.object(ped_runner, "_stage_spawn_and_slice", return_value=None), \
                 patch.object(ped_runner, "_stage_gate_and_heal", return_value=(0, None, "")), \
                 patch.object(ped_runner, "_stage_verify_and_merge", return_value=None):
                code, report = ped_runner.run_pipeline(root, "task", "feature",  # mock a successful gate, never enable live simulation.
                    telemetry_file=str(root))
            self.assertEqual(code, 0)
            self.assertEqual(report["status"], "MERGED")
            self.assertTrue(report["telemetry_error"])


if __name__ == "__main__":
    unittest.main()
