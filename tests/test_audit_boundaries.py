import json
from pathlib import Path
import subprocess
import tempfile
from types import SimpleNamespace
from typing import cast
import unittest
from unittest.mock import patch

from riglock.harnesses import git_gate as g, ped_dispatch as d
from riglock.routing import inspect_instructions, resolve
from riglock.tasks.state import TaskManager

A = dict(provider="openai", agent="codex", model="a", effort="medium")
B = dict(A, provider="gemini", model="b", effort="high")
K = "TIER_VERIFY"
CFG = dict(
    model_tiers={K: dict(A, role="verify"), "TIER_AUDIT": dict(B, role="audit")},
    authorized_project_routes={K: B},
    authorized_fallbacks={K: [dict(A, model="c")]},
)


class AuditBoundaryTests(unittest.TestCase):
    def test_state(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            p = Path(td) / "manifest"
            p.write_text(json.dumps(CFG))
            manager = cast(TaskManager, SimpleNamespace(_manifest_path=lambda: p))
            self.assertEqual(TaskManager._role_provider(manager, ["openai", "gemini"], "TIER_AUDIT"), "gemini")
            self.assertEqual(resolve("verify", CFG, [A, dict(A, model="c")], project={K: B})["model"], "a")

    def test_caller(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            tmp_path = Path(td)
            p = tmp_path / "manifest"
            p.write_text(json.dumps(CFG))
            c = tmp_path / "catalog"
            c.write_text(json.dumps([A, B]))
            with patch.object(d, "MANIFEST", p), patch.dict("os.environ", {"RIGLOCK_AVAILABLE_ROUTES": str(c)}):
                with self.assertRaises(ValueError):
                    d.select_role("verify", dict(B, reason="claimed"))
                for _ in range(2):
                    self.assertNotEqual(
                        d.main(["--role", "verify", "--dispatch-id", "fake", "--receipt", json.dumps(dict(A, tier=K, taskId="bad"))]),
                        0,
                    )

    def test_native_failure(self) -> None:
        result = dict(dispatchId="d", taskId="wrong", state="failed", settings=dict(runtime=dict(model="unexpected")))
        with patch.object(subprocess, "run", return_value=SimpleNamespace(returncode=0, stdout=json.dumps(dict(ok=True, result=result)))):
            self.assertFalse(g.verify_orca_dispatch_provenance("d", orca="stub", opt_in=True))

    def test_scope_and_protected(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            tmp_path = Path(td)
            ev = [dict(name="test", verdict="PASS", exit_code=0)]
            for cmd in (
                "echo ok",
                "python -m compileall",
                "true",
                "python -c 'print(1)'",
                "python -m pytest --version",
                "pytest --collect-only",
                "python -m pytest --help",
                "pytest --co",
            ):
                self.assertFalse(g._oracle_scope([dict(name="test", cmd=cmd, covers=["src/*.py"])], ["src/a.py"], ev)["eligible"])
            with patch.object(g, "out", return_value="A\tsecure/test_a.py"):
                r = g.classify(tmp_path, dict(protected_paths=["secure/"], test_paths=["secure/test_*.py"]), (1, 0))
                self.assertEqual(r["protected_hits"], ["secure/test_a.py"])
                self.assertTrue(r["policy_or_test_modified"])

    def test_fence(self) -> None:
        raw = b"prefix\r\n```\r\n<!-- riglock:begin -->\r\nexample\r\n<!-- riglock:end -->\r\n```"
        self.assertEqual(inspect_instructions(raw, True)[0], raw)

    def test_stale_summary_cannot_skip(self) -> None:
        from riglock.harnesses import ped_runner

        with tempfile.TemporaryDirectory() as td:
            tmp_path = Path(td)
            receipt = dict(
                task="demo",
                repo_root=str(tmp_path.resolve()),
                head="a" * 40,
                risk_tier="standard",
                oracle_passed=True,
                oracle_scope=dict(eligible=True),
            )
            (tmp_path / "gate_summary.json").write_text(
                json.dumps(dict(receipt, head_sha=receipt["head"], all_passed=True, skipped_commands=[]))
            )
            with patch.object(g, "coordinator_hmac_key", return_value=b""), patch.object(
                g, "_read_signed_record", return_value=receipt
            ):
                self.assertEqual(ped_runner._conditional_verifier(tmp_path, tmp_path, "demo", "review"), "review")
