from copy import deepcopy
from pathlib import Path
from typing import Any
import pytest
from riglock.admission import validate

ROUTE = dict(agent="host",provider="p",model="m",effort="medium",tier="TIER_VERIFY")
BIND = dict(dispatch="d",task="t",run="r",tier="TIER_VERIFY")
OPTS = dict(agent="host",launch=dict(effective=dict(agent="host",model="m",effort="medium")),
            runtime=dict(model="m",effort="medium",source="admitted"))
ROW = dict(dispatch=dict(id="d",taskId="t",runId="r",status="dispatched",capabilityRevokedAt=None),
           worker=dict(dispatchId="d",startOptions=OPTS),
           projection=dict(dispatchId="d",taskId="t",runId="r",provider=dict(id="p",model="m"),
                           host=dict(kind="local",id="local"),outcome="in_progress"))


def test_native() -> None:
    validate(ROW,BIND,ROUTE)
    for path in ("dispatch.id","dispatch.taskId","dispatch.runId","dispatch.capabilityRevokedAt",
                 "worker.dispatchId","worker.startOptions.runtime.source","worker.startOptions.runtime.model",
                 "worker.startOptions.runtime.effort","worker.startOptions.launch.effective.effort",
                 "worker.startOptions.launch.effective.agent","projection.provider.id","projection.outcome"):
        row = deepcopy(ROW)
        obj: dict[str, Any] = row
        for field in path.split(".")[:-1]:
            obj = obj[field]
        obj[path.split(".")[-1]] = "wrong"
        with pytest.raises(ValueError):
            validate(row,BIND,ROUTE)
    with pytest.raises(ValueError):
        validate(ROW,dict(BIND,tier="TIER_AUDIT"),ROUTE)
    with pytest.raises(ValueError):
        validate({},BIND,ROUTE)

def test_once(tmp_path: Path) -> None:
    from riglock.admission import claim
    claim(tmp_path,"d","task")
    with pytest.raises(ValueError):
        claim(tmp_path,"d","task")
    with pytest.raises(ValueError):
        claim(tmp_path,"d","other")


def test_no_json_receipt(monkeypatch: pytest.MonkeyPatch) -> None:
    from riglock.harnesses import ped_dispatch
    monkeypatch.setattr(ped_dispatch,"MANIFEST",None)
    with pytest.raises(ValueError):
        ped_dispatch.select_role("verify",dispatch_id="d",receipt=ROW)
