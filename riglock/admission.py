"""Validate native local worker admission against coordinator-owned dispatch bindings."""
from typing import Any
import hashlib
import json
import os
from pathlib import Path
import subprocess

from riglock.routing import admit, resolve


def validate(row: dict[str, Any], binding: dict[str, Any], route: dict[str, Any]) -> None:
    try:
        dispatch, worker, projection = row["dispatch"], row["worker"], row["projection"]
        expected = (binding["dispatch"], binding["task"], binding["run"])
        actual = (dispatch["id"], dispatch["taskId"], dispatch["runId"])
        projected = (projection["dispatchId"], projection["taskId"], projection["runId"])
        if not all(expected) or actual != expected or projected != expected or worker["dispatchId"] != expected[0]:
            raise ValueError("Dispatch, task or run mismatch")
        if projection["host"] != {"id":"local", "kind":"local"} or binding["tier"] != route["tier"]:
            raise ValueError("Host or bound role mismatch")
        state = (dispatch["status"], projection["outcome"])
        if state != ("dispatched","in_progress") or dispatch["capabilityRevokedAt"] is not None:
            raise ValueError("Inactive or revoked dispatch")
        options = worker["startOptions"]
        launch, runtime = options["launch"]["effective"], options["runtime"]
        provider = projection["provider"]
        if runtime["source"] != "admitted" or provider["model"] != route["model"]:
            raise ValueError("Missing admitted runtime")
        for record, agent in ((launch, launch["agent"]), (runtime, options["agent"])):
            admit(route, dict(tier=binding["tier"], provider=provider["id"], agent=agent,
                              model=record["model"], effort=record["effort"]))
    except (KeyError, TypeError) as exc:
        raise ValueError("Incomplete native admission") from exc


def pinned(path: str, digest: str) -> bytes:
    source = Path(path)
    if not source.is_absolute() or not digest:
        raise ValueError("Absolute trusted input and SHA256 required")
    raw = source.read_bytes()
    if hashlib.sha256(raw).hexdigest() != digest:
        raise ValueError("Trusted input drift")
    return raw


def native(cli: str, digest: str, binding: dict[str, Any], route: dict[str, Any]) -> None:
    pinned(cli, digest)
    args = [cli,"orchestration","worker-show","--environment","local","--dispatch",binding["dispatch"],"--full","--json"]
    proc = subprocess.run(args, capture_output=True, check=True, timeout=15)
    data = json.loads(proc.stdout)
    if not isinstance(data, dict) or data.get("ok") is not True:
        raise ValueError("Unconfirmed native dispatch")
    validate(data.get("result", {}), binding, route)


def require(dispatch: str, task: str, purpose: str, requested: dict[str, Any] | None = None) -> dict[str, Any]:
    try:
        plan = json.loads(pinned(os.environ["RIGLOCK_BINDINGS"], os.environ["RIGLOCK_BINDINGS_SHA256"]))
        rows = [r for r in plan["bindings"] if r["dispatch"] == dispatch]
        if len(rows) != 1 or not dispatch:
            raise ValueError("Missing or reused dispatch")
        row = rows[0]
        if (row["project_task"],row["purpose"]) != (task,purpose):
            raise ValueError("Dispatch belongs to another task or purpose")
        if (row["tier"] in ("TIER_VERIFY","TIER_AUDIT")) != (purpose == "review"):
            raise ValueError("Wrong review role")
        config = json.loads(pinned(plan["manifest"],plan["manifest_sha256"]))
        catalog = json.loads(pinned(plan["catalog"],plan["catalog_sha256"]))
        route = resolve(row["tier"],config,catalog,row.get("override"),row.get("project"))
        if row["tier"] in config.get("workflow_pins", {}):
            admit(route, config["workflow_pins"][row["tier"]])
        admit(route,row["final"])
        if requested is not None:
            admit(route,requested)
        native(plan["orca"], plan["orca_sha256"], row, route)
        return route
    except (KeyError, TypeError, OSError, subprocess.SubprocessError) as exc:
        raise ValueError("Missing trusted admission inputs") from exc


def claim(directory: Path, dispatch: str, task: str) -> None:
    """Reserve an author dispatch once across spawn attempts, including concurrent starts."""
    path = directory / ("riglock-admission-" + hashlib.sha256(dispatch.encode()).hexdigest())
    try:
        with path.open("x", encoding="utf-8") as stream:
            stream.write(task)
    except FileExistsError as exc:
        raise ValueError("Author dispatch already consumed") from exc
