import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from riglock.harnesses import static_quality_gate as gate
from riglock.lifecycle import run_doctor


class ToolDiagnostics(unittest.TestCase):
    def test_missing_tools(self) -> None:
        tools = ["ruff", "mypy", "pytest", "tsc"]
        with tempfile.TemporaryDirectory() as tmp, patch.object(gate, "_resolve_tool_executable", return_value=None):
            root = Path(tmp)
            (root / ".project").mkdir()
            policy = root / ".project/RISK_POLICY.json"
            for required in ([], tools):
                policy.write_text(json.dumps({"toolchain": {"require_tools": required}}))
                report = run_doctor(repo_root=root)
                checks = {c["name"]: c for c in report["checks"]}
                for tool in tools:
                    with self.subTest(tool=tool, required=bool(required)):
                        check = checks[tool]
                        self.assertEqual(check["status"], "fail" if required else "skip")
                        self.assertIn("install", check["fix_hint"])
                gate_report = gate.evaluate_repo(root)
                self.assertEqual(gate_report["passed"], not required)
                if required:
                    self.assertEqual(report["status"], "fail")
                    self.assertEqual([v["rule_id"] for v in gate_report["violations"]], ["REQUIRED_TOOL_MISSING"] * 4)
            results = gate_report["tool_checks"]
            self.assertEqual(len(results), 4)
            for result in results:
                self.assertEqual(result["status"], "FAIL")
                self.assertIn("install", result["reason"])
