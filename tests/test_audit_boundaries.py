from pathlib import Path
import subprocess
from types import SimpleNamespace
from typing import cast
from unittest.mock import patch
import json
import pytest
from riglock.harnesses import git_gate as g, ped_dispatch as d
from riglock.routing import resolve, inspect_instructions
from riglock.tasks.state import TaskManager

A = dict(provider="openai",agent="codex",model="a",effort="medium")
B = dict(A,provider="gemini",model="b",effort="high")
K = "TIER_VERIFY"
CFG = dict(model_tiers={K:dict(A,role="verify"),"TIER_AUDIT":dict(B,role="audit")},
           authorized_project_routes={K:B},authorized_fallbacks={K:[dict(A,model="c")]})


def test_state(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    p = tmp_path/"manifest"
    p.write_text(json.dumps(CFG))
    manager = cast(TaskManager, SimpleNamespace(_manifest_path=lambda:p))
    assert TaskManager._role_provider(manager,["openai","gemini"],"TIER_AUDIT") == "gemini"
    assert resolve("verify",CFG,[A,dict(A,model="c")],project={K:B})["model"] == "a"


def test_caller(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    p = tmp_path/"manifest"
    p.write_text(json.dumps(CFG))
    monkeypatch.setattr(d,"MANIFEST",p)
    c = tmp_path/"catalog"
    c.write_text(json.dumps([A,B]))
    monkeypatch.setenv("RIGLOCK_AVAILABLE_ROUTES",str(c))
    with pytest.raises(ValueError):
        d.select_role("verify",dict(B,reason="claimed"))
    for _ in range(2):
        assert d.main(["--role","verify","--dispatch-id","fake","--receipt",json.dumps(dict(A,tier=K,taskId="bad"))]) != 0


def test_native_failure() -> None:
    result = dict(dispatchId="d",taskId="wrong",state="failed",settings=dict(runtime=dict(model="unexpected")))
    with patch.object(subprocess,"run",return_value=SimpleNamespace(returncode=0,stdout=json.dumps(dict(ok=True,result=result)))):
        assert not g.verify_orca_dispatch_provenance("d",orca="stub",opt_in=True)


def test_scope_and_protected(tmp_path: Path) -> None:
    ev = [dict(name="test",verdict="PASS",exit_code=0)]
    for cmd in ("echo ok","python -m compileall","true","python -c 'print(1)'",
                "python -m pytest --version","pytest --collect-only","python -m pytest --help","pytest --co"):
        assert not g._oracle_scope([dict(name="test",cmd=cmd,covers=["src/*.py"])],["src/a.py"],ev)["eligible"]
    with patch.object(g,"out",return_value="A\tsecure/test_a.py"):
        r = g.classify(tmp_path,dict(protected_paths=["secure/"],test_paths=["secure/test_*.py"]),(1,0))
        assert r["protected_hits"] == ["secure/test_a.py"] and r["policy_or_test_modified"]


def test_fence() -> None:
    raw = b"prefix\r\n```\r\n<!-- riglock:begin -->\r\nexample\r\n<!-- riglock:end -->\r\n```"
    assert inspect_instructions(raw,True)[0] == raw


def test_stale_summary_cannot_skip(tmp_path: Path) -> None:
    from riglock.harnesses import ped_runner
    receipt = dict(task="demo",repo_root=str(tmp_path.resolve()),head="a"*40,risk_tier="standard",
                   oracle_passed=True,oracle_scope=dict(eligible=True))
    (tmp_path/"gate_summary.json").write_text(json.dumps(dict(receipt,head_sha=receipt["head"],all_passed=True,skipped_commands=[])))
    with patch.object(g,"coordinator_hmac_key",return_value=b""), patch.object(g,"_read_signed_record",return_value=receipt):
        assert ped_runner._conditional_verifier(tmp_path,tmp_path,"demo","review") == "review"
