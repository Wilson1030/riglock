from copy import deepcopy
from pathlib import Path
import tempfile
from typing import Any
import unittest
from unittest.mock import patch

from riglock.admission import claim, validate

ROUTE = dict(agent="host", provider="p", model="m", effort="medium", tier="TIER_VERIFY")
BIND = dict(dispatch="d", task="t", run="r", tier="TIER_VERIFY")
OPTS = dict(
    agent="host",
    launch=dict(effective=dict(agent="host", model="m", effort="medium")),
    runtime=dict(model="m", effort="medium", source="admitted"),
)
ROW = dict(
    dispatch=dict(id="d", taskId="t", runId="r", status="dispatched", capabilityRevokedAt=None),
    worker=dict(dispatchId="d", startOptions=OPTS),
    projection=dict(
        dispatchId="d",
        taskId="t",
        runId="r",
        provider=dict(id="p", model="m"),
        host=dict(kind="local", id="local"),
        outcome="in_progress",
    ),
)


class AdmissionTests(unittest.TestCase):
    def test_native(self) -> None:
        validate(ROW, BIND, ROUTE)
        for path in (
            "dispatch.id",
            "dispatch.taskId",
            "dispatch.runId",
            "dispatch.capabilityRevokedAt",
            "worker.dispatchId",
            "worker.startOptions.runtime.source",
            "worker.startOptions.runtime.model",
            "worker.startOptions.runtime.effort",
            "worker.startOptions.launch.effective.effort",
            "worker.startOptions.launch.effective.agent",
            "projection.provider.id",
            "projection.outcome",
        ):
            row = deepcopy(ROW)
            obj: dict[str, Any] = row
            for field in path.split(".")[:-1]:
                obj = obj[field]
            obj[path.split(".")[-1]] = "wrong"
            with self.assertRaises(ValueError):
                validate(row, BIND, ROUTE)
        with self.assertRaises(ValueError):
            validate(ROW, dict(BIND, tier="TIER_AUDIT"), ROUTE)
        with self.assertRaises(ValueError):
            validate({}, BIND, ROUTE)

    def test_once(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            tmp_path = Path(td)
            claim(tmp_path, "d", "task")
            with self.assertRaises(ValueError):
                claim(tmp_path, "d", "task")
            with self.assertRaises(ValueError):
                claim(tmp_path, "d", "other")

    def test_no_json_receipt(self) -> None:
        from riglock.harnesses import ped_dispatch

        with patch.object(ped_dispatch, "MANIFEST", None):
            with self.assertRaises(ValueError):
                ped_dispatch.select_role("verify", dispatch_id="d", receipt=ROW)
