from pathlib import Path

from riglock.harnesses import check_dept_sync as guard


def test_department_guard(tmp_path: Path) -> None:
    findings = guard.Findings()
    guard.check_model_tiers({}, findings)
    assert findings.for_check("f")
    guard.check_version_declarations("version", tmp_path, tmp_path, findings)
    assert len(findings.for_check("b")) == 4
    (tmp_path / "SOUL.md").write_text("line\n"*51)
    guard.check_soul_line_budget(tmp_path, findings)
    assert findings.for_check("g")
