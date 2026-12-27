"""Read-only PED routing and dispatch preflight. Never starts or messages a worker."""
from __future__ import annotations
from typing import Any

import argparse
from collections import Counter
import json
import os
from pathlib import Path
import subprocess
import sys

MANIFEST = Path(os.environ["PED_MANIFEST"]) if os.environ.get("PED_MANIFEST") else None  # CHANGED


def select_role(role: str, override: dict[str, Any] | None = None, requested: dict[str, Any] | None = None, dispatch_id: str | None = None, receipt: dict[str, Any] | None = None, project: dict[str, Any] | None = None) -> dict[str, Any]:
    from riglock.routing import admit, check_pins, resolve
    if receipt is not None:
        raise ValueError("Caller-supplied receipts are not trusted.")
    if MANIFEST is None or not MANIFEST.is_absolute():
        raise ValueError("Set PED_MANIFEST to an absolute RigLock config path.")
    config = json.loads(MANIFEST.read_bytes())
    catalog = json.loads(Path(os.environ["RIGLOCK_AVAILABLE_ROUTES"]).read_bytes())
    if override is not None and dispatch_id is None:
        raise ValueError("Override requires trusted dispatch binding.")
    pins = config.get("workflow_pins", {})
    check_pins(pins, {key: resolve(key, config, catalog) for key in pins})
    route = resolve(role, config, catalog, override, project)
    if route["tier"] in pins:
        admit(route, pins[route["tier"]])
    if requested is not None:
        admit(route, requested)
    if dispatch_id is not None:
        if not dispatch_id:
            raise ValueError("Admission requires dispatch ID")
        from riglock.admission import require
        purpose = "review" if route["tier"] in ("TIER_VERIFY","TIER_AUDIT") else "author"
        return require(dispatch_id, os.environ["PED_TASK"], purpose, route)
    return route


def _read_orca(command: str, run: str, *options: str) -> dict[str, Any]:
    cli = os.environ.get("ORCA_CLI_COMMAND") or ("orca-dev" if os.environ.get("ORCA_DEV_REPO_ROOT") else
                                                 "orca-ide" if sys.platform.startswith("linux") else "orca")
    argv = [cli, "orchestration", command, "--environment", "local", "--run", run, "--json", *options]
    proc = subprocess.run(argv, capture_output=True, encoding="utf-8", timeout=20, check=False)
    if proc.returncode:
        raise ValueError(f"{command} failed. Inspect Orca before dispatch.")
    envelope = json.loads(proc.stdout)
    if not isinstance(envelope, dict) or envelope.get("ok") is not True or not isinstance(envelope.get("result"), dict):
        raise ValueError(f"Unconfirmed {command} result.")
    return dict(envelope["result"])


def _history(run: str, pending: set[str]) -> dict[str, Any]:
    """An existing dispatch always requires inspection, even with a recycled terminal."""
    found: dict[str,str] = {}
    cursors = set()
    cursor = None
    seen = set()
    total = None
    while pending - found.keys():
        options = ["--full", "--limit", "100"] + (["--cursor", cursor] if cursor else [])
        data = _read_orca("worker-list", run, *options)
        page = data["page"]
        if data["scope"]["run"] != run or data.get("warnings") or not isinstance(data["workers"], list):
            raise ValueError("Worker history scope is uncertain.")
        if total is None:
            total = page["total"]
        if total != page["total"] or type(total) is not int:
            raise ValueError("Worker history changed during preflight.")
        for worker in data["workers"]:
            if (worker["runId"] != run or not all(isinstance(worker[k], str) and worker[k].strip()
                                                  for k in ("taskId", "dispatchId"))):
                raise ValueError("Worker history is inconsistent.")
            if worker["taskId"] in pending:
                found.setdefault(worker["taskId"], worker["dispatchId"])
            if worker["dispatchId"] in seen:
                raise ValueError("Repeated dispatch in worker history.")
            seen.add(worker["dispatchId"])
        count = len(seen)
        if page["hasMore"] is False and count == total and not page.get("nextCursor"):
            break
        cursor = page.get("nextCursor")
        if (page["hasMore"] is not True or not isinstance(cursor, str) or not cursor
                or cursor in cursors or not data["workers"] or count >= total):
            raise ValueError("Incomplete worker history.")
        cursors.add(cursor)
    return found


def preflight(run: str, task: str = "") -> dict[str, Any]:
    """Return only exceptions and ready IDs. Omit titles, specs, mail, results and terminal data."""
    data = _read_orca("task-list", run)
    page = data.get("page", {})  # an incomplete snapshot cannot authorize a dispatch.
    if (data["runId"] != run or data.get("warnings") or not isinstance(data["tasks"], list)
            or not isinstance(page, dict) or data.get("hasMore") or data.get("nextCursor")
            or page.get("hasMore") or page.get("nextCursor")
            or page.get("total", len(data["tasks"])) != len(data["tasks"])):
        raise ValueError("Task list scope is uncertain.")
    tasks = {row["id"]: row["status"] for row in data["tasks"]}
    if len(tasks) != len(data["tasks"]) or any(not isinstance(t, str) or not t.strip() for t in tasks):
        raise ValueError("Task identity is uncertain.")
    if task:
        if task not in tasks:
            raise ValueError("Task missing from this run.")
        tasks = {task: tasks[task]}
    if any(not isinstance(state, str) or not state for state in tasks.values()):
        raise ValueError("Task status is uncertain.")
    pending = {t for t, state in tasks.items() if state == "ready"}
    prior = _history(run, pending) if pending else {}
    return {"states": dict(Counter(tasks.values())), "ready": [t for t in tasks if t in pending and t not in prior],
            "inspect": prior}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--role", help="Manifest role, e.g. BUILD, CORE, VERIFY, RESEARCH_EXTERNAL.")
    parser.add_argument("--run", help="Local Orca run ID. Read once per scheduling decision.")
    parser.add_argument("--task", help="Restrict the run to one existing task ID.")
    parser.add_argument("--project-routes", type=json.loads)
    parser.add_argument("--override", type=json.loads)
    parser.add_argument("--requested", type=json.loads)
    parser.add_argument("--dispatch-id")
    parser.add_argument("--receipt", type=json.loads)
    args = parser.parse_args(argv)
    if any(x is not None for x in (args.override,args.requested,args.dispatch_id,args.receipt)) and not args.role:
        parser.error("Admission requires a role.")
    if args.run is not None and not args.run.strip():
        parser.error("--run cannot be blank.")
    if not (args.role or args.run) or (args.task is not None and (not args.run or not args.task.strip())):
        parser.error("Use --role or --run. A specific --task requires its --run.")
    try:
        result = preflight(args.run, args.task or "") if args.run else {}
        if result.get("ready") and not args.role:
            raise ValueError("Ready tasks require a resolved role before dispatch.")
        if args.dispatch_id is not None or args.receipt is not None or (args.role and (not args.run or result["ready"])):
            result["routing"] = select_role(args.role, args.override, args.requested, args.dispatch_id, args.receipt, args.project_routes)
    except (KeyError, TypeError, OSError, ValueError, subprocess.SubprocessError) as exc:
        print(json.dumps({"ready": [], "hold": str(exc)}, separators=(",", ":")), file=sys.stderr)
        return 1
    print(json.dumps(result, separators=(",", ":"), ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
