from pathlib import Path
import tempfile
import unittest

from riglock.harnesses import check_dept_sync as guard


class DepartmentGuardTests(unittest.TestCase):
    def test_department_guard(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            tmp_path = Path(td)
            findings = guard.Findings()
            guard.check_model_tiers({}, findings)
            self.assertTrue(findings.for_check("f"))
            guard.check_version_declarations("version", tmp_path, tmp_path, findings)
            self.assertEqual(len(findings.for_check("b")), 4)
            (tmp_path / "SOUL.md").write_text("line\n" * 51)
            guard.check_soul_line_budget(tmp_path, findings)
            self.assertTrue(findings.for_check("g"))

    def test_bot_owned_orchestrate_allows_null_catalog_fields(self) -> None:
        from riglock.solver import TIERS, solve_tiers

        findings = guard.Findings()
        guard.check_model_tiers(solve_tiers(["openai"], enable_external_research=True)["tiers"], findings)
        self.assertFalse(findings.for_check("f"))

        bad = solve_tiers(["openai"], enable_external_research=True)["tiers"]
        bad["TIER_BUILD"] = {**bad["TIER_BUILD"], "model": None}
        findings = guard.Findings()
        guard.check_model_tiers(bad, findings)
        self.assertTrue(findings.for_check("f"))
        self.assertTrue(all(name in TIERS for name in bad))
