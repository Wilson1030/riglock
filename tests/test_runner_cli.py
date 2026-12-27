import json
from pathlib import Path
import subprocess
import sys
from typing import Any
from unittest.mock import patch


def test_planner_and_pipeline(tmp_path: Path) -> None:
    folder = tmp_path / ".project"
    folder.mkdir()
    (folder / "FEATURE_MAP.json").write_text(json.dumps({"features":{"a":{"shared_locks":["l"]},"b":{"shared_locks":["l"]}}}))
    def invoke(*args: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run([sys.executable, "-B", "-m", "riglock.harnesses.ped_runner", "--repo", str(tmp_path), *args],
                              text=True, capture_output=True)
    plan = invoke("--plan-parallel", "--features", "a,b", "--summary")
    assert plan.returncode == 0, plan.stderr
    assert json.loads(plan.stdout)["conflict_count"] == 1
    (folder / "FEATURE_MAP.json").unlink()
    args = ["--run","--task","demo","--feature","a","--dry-run","--simulate-gate"]
    result = invoke(*args,"fail,pass")
    assert result.returncode == 0, result.stderr + result.stdout
    assert json.loads(result.stdout)["retries"] == 1
    assert invoke(*args,"fail,fail").returncode != 0
    assert not (folder / "03_EVIDENCE").exists()


def test_conditional_verifier(tmp_path: Path) -> None:
    from riglock.harnesses import git_gate, ped_runner
    receipt = dict(worktree=str(tmp_path),task="demo",repo_root=str(tmp_path.resolve()),head="a"*40,risk_tier="standard",
                   oracle_passed=True,oracle_scope=dict(eligible=True))
    path = tmp_path / "gate_summary.json"
    def write() -> None:
        path.write_text(json.dumps(dict(receipt,head_sha=receipt["head"],all_passed=True,skipped_commands=[])))
    write()
    with patch.object(git_gate,"coordinator_hmac_key",return_value=b""), patch.object(git_gate,"_read_signed_record",return_value=receipt), patch.object(git_gate,"verify_receipt_state",return_value=({},receipt)), patch.dict("os.environ",{},clear=True):
        check = ped_runner._conditional_verifier
        assert check(tmp_path,tmp_path,"demo","review") == ""
        receipt["risk_tier"] = "high"
        write()
        assert check(tmp_path,tmp_path,"demo","review") == "review"
        receipt["head"] = "b"*40
        import pytest
        with pytest.raises(ValueError):
            check(tmp_path,tmp_path,"demo","review")


def test_merge_envelope_and_telemetry(tmp_path: Path) -> None:
    from riglock.harnesses import ped_runner as runner
    (tmp_path / "gate_summary.json").write_text(json.dumps(dict(oracle_passed=True,risk_tier="fast")))
    meta: dict[str, Any] = {}
    reply = subprocess.CompletedProcess([],0,json.dumps(dict(head="a"*40,data={})),"")
    with patch.object(runner,"_run_py",return_value=reply) as gate:
        assert runner._stage_verify_and_merge(tmp_path,tmp_path,"demo",False,"",None,"stage.json",[],meta) is None
        assert "--telemetry" in gate.call_args.args[1]
        assert meta["merged_sha"] == "a"*40


def test_no_paper_repair(tmp_path: Path) -> None:
    from riglock.harnesses import ped_runner as runner, spine_adapter
    failure = dict(backend="python",exit_code=1,fallback_used=False,stderr="",
                   stdout=json.dumps(dict(violations=[dict(rule_id="LINT",file="app.py",line=1)])))
    for repair in ("","noop"):
        with patch.object(spine_adapter,"run_with_spine",return_value=failure) as gate, patch.object(
            runner,"_run_shell_step",return_value=subprocess.CompletedProcess([],0)):
            result = runner._stage_gate_and_heal(tmp_path,tmp_path,"t","f",False,1,repair,None,[],{},{}, "python")
            assert result[2] == "awaiting_repair"
            assert gate.call_count == 1
