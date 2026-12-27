import argparse
from pathlib import Path
from unittest.mock import patch
import pytest
from riglock.harnesses import git_gate as gate


def test_scope() -> None:
    ev = [dict(name="test",verdict="PASS",exit_code=0)]
    cmd = dict(name="test",cmd="python -m pytest",covers=["src/*.py"])
    assert gate._oracle_scope([cmd],["src/a.py"],ev)["eligible"]
    for files in [["else.py"],[".project/RISK_POLICY.json"],[]]:
        assert not gate._oracle_scope([cmd],files,ev)["eligible"]
    assert not gate._oracle_scope([dict(cmd,cmd="python -m compileall")],["src/a.py"],ev)["eligible"]


def test_provenance(tmp_path: Path) -> None:
    binding = dict(author_dispatch_id="a", verifier_dispatch_id="v")
    with patch.dict("os.environ",{"RIGLOCK_PED_PROFILE":"1"},clear=True), patch.object(
        gate,"_verifier_binding",return_value=binding), patch.object(gate,"gate_metadata_path",return_value=tmp_path), patch.object(
        gate,"_read_signed_record",return_value=binding), patch.object(gate,"verify_orca_dispatch_provenance",side_effect=[True,False]) as verify:
        with pytest.raises(gate.GateError):
            gate._verify_merge_binding(argparse.Namespace(merge_audit={}),tmp_path,{},dict(task_id="demo"),{},b"",True)
        assert verify.call_count == 2
