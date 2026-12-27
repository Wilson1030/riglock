"""Regression checks for PED dispatch, repair and task-specific usage."""
import io
import json
import subprocess
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from typing import Any
from unittest.mock import patch

from riglock.harnesses import ped_dispatch as route


def listing(*records: tuple[str, Any], more: bool = False, total: int | None = None, cursor: str | None = None) -> dict[str, Any]:
    return dict(scope={"run": "r"}, page=dict(total=len(records) if total is None else total,
                hasMore=more, nextCursor=cursor), workers=[dict(runId="r", taskId=t, dispatchId=d) for t, d in records])


def tasks(*states: tuple[str, str]) -> dict[str, Any]:
    return dict(runId="r", tasks=[dict(id=k, status=v, title="PRIVATE") for k, v in states])


class RouteTests(unittest.TestCase):
    def test_manifest_only_selected_routes(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            manifest = Path(td) / "routing.json"
            entry = dict(provider="test",agent="host", model="test", effort="high", role="review")
            manifest.write_text(json.dumps(dict(model_tiers=dict(TIER_CORE=entry))))
            catalog = Path(td) / "catalog.json"
            catalog.write_text(json.dumps([entry]))
            with patch.object(route, "MANIFEST", manifest), patch.dict("os.environ", {"RIGLOCK_AVAILABLE_ROUTES":str(catalog)}):
                self.assertEqual(route.select_role("core"), dict(entry,tier="TIER_CORE",source="manifest",reason=""))
                with self.assertRaises(ValueError):
                    route.select_role("missing")

    def test_wave_defers_prior_dispatch_even_on_later_page(self) -> None:
        records = [tasks(("a", "ready"), ("b", "ready"), ("c", "completed"), ("d", "blocked")),
                   listing(("c", "D1"), more=True, total=2, cursor="opaque +"), listing(("a", "D2"), total=2)]
        with patch.object(route, "_read_orca", side_effect=records) as cli:
            reply = route.preflight("r")
        self.assertEqual(reply, dict(states={"ready": 2, "completed": 1, "blocked": 1},
                                     ready=["b"], inspect={"a": "D2"}))
        self.assertEqual(cli.call_args.args[-2:], ("--cursor", "opaque +"))

    def test_closed_task_never_reads_history_or_returns_route(self) -> None:
        out = io.StringIO()
        with patch.object(route, "_read_orca", return_value=tasks(("a", "completed"))) as cli, redirect_stdout(out):
            self.assertEqual(route.main(["--run", "r", "--role", "BUILD", "--task", "a"]), 0)
        cli.assert_called_once_with("task-list", "r")
        self.assertEqual(json.loads(out.getvalue()), dict(states={"completed": 1}, ready=[], inspect={}))

    def test_unknown_or_partial_state_cannot_recommend_a_start(self) -> None:
        todo = tasks(("x", "ready"))
        for responses in [
                [tasks(("y", "ready"))], [tasks(("x", "ready"), ("x", "blocked"))],
                [dict(todo, runId="elsewhere")], [todo, listing(more=True, total=1, cursor="same")],
                [dict(todo, page={"hasMore": True})], [dict(todo, page={"total": 2})],
                [todo, listing(("x", 123))], [todo, listing((" ", "d"))],
                [todo, dict(listing(), warnings=["lost"])], [todo, listing(total=1)],
                [todo, listing(("a", "d"), more=True, total=2, cursor="n"), listing(("a", "d"), total=2)],
                [todo, dict(listing(), scope={"run": "wrong"})], [todo, subprocess.TimeoutExpired("read", 1)]]:
            out = io.StringIO()
            with patch.object(route, "_read_orca", side_effect=responses), redirect_stderr(out):
                self.assertEqual(route.main(["--run", "r", "--task", "x", "--role", "CORE"]), 1)
            result = json.loads(out.getvalue())
            self.assertEqual(result["ready"], [])
            self.assertNotIn("routing", result)

    def test_orca_calls_are_read_only_and_local(self) -> None:
        def mock(argv: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
            self.assertIn(argv[2], ("task-list", "worker-list"))
            self.assertEqual(argv[3:8], ["--environment", "local", "--run", "r", "--json"])
            result = tasks(("x", "ready")) if argv[2] == "task-list" else listing()
            return subprocess.CompletedProcess(argv, 0, json.dumps(dict(ok=True, result=result)), "")
        with patch.object(subprocess, "run", side_effect=mock) as child:
            self.assertEqual(route.preflight("r")["ready"], ["x"])
            self.assertEqual(child.call_count, 2)
