from pathlib import Path

from riglock.harnesses import codegen_engine as gen, rsi_engine as rsi


def test_drift_and_signoff(tmp_path: Path) -> None:
    outputs = [(tmp_path / "style.css",gen.compile_ui_tokens(dict(palette=dict(accent="#123")))[0])]
    assert gen._write_or_check_drift(outputs,False)[0]
    assert gen._write_or_check_drift(outputs,True)[0]
    outputs[0][0].write_bytes(b"changed")
    assert not gen._write_or_check_drift(outputs,True)[0]
    assert b"-m riglock.harnesses.artifact_checks" in gen.compile_report_contract({})
    for path in ["SOUL.md","CHARTER.md","PED_MANIFEST.json"]:
        assert rsi.requires_constitutional_signoff(path)
