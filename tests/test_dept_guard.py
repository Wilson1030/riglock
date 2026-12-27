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
