"""// CHANGED Regressions for the 15 PR #38 review threads."""
from __future__ import annotations

import json
import sqlite3
import subprocess
import sys
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any
from unittest.mock import Mock, patch

from riglock import bridge
from riglock.harnesses import git_gate
from riglock.storage.store import LeaseContentionError, StateStore
from riglock.tasks import claims, lander, mcp_server, prompt, state
from tests.test_stage3_audit_regressions import _git, _init_fixture


class ReviewTests(unittest.TestCase):
    def setUp(self) -> None:
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.repo = self.root / "repo"
        _init_fixture(self.repo)
        root = patch.object(git_gate, "WORKTREE_ROOT", self.root / "wt")
        root.start()
        self.addCleanup(root.stop)
        self.manager = state.TaskManager(self.repo, state_root=self.root / "tasks", hmac_key_file=self.root / "key")

    def commit(self, name: str, content: str, repo: Path | None = None) -> None:
        path = repo or self.repo
        (path / name).write_text(content, encoding="utf-8", newline="\n")
        _git(path, "add", name)
        _git(path, "commit", "-m", name)

    def test_fixed_effort_and_completion(self) -> None:
        store = StateStore(self.root / "state.db")
        bridge.register_host(store, "orca", [{"model": "gpt-5", "effort": "minimal"}],
                             capabilities={"can_select_model": False})
        profile = bridge.discover_host_level1("orca", store=store)["profile"]
        self.assertEqual(profile["tiers"]["TIER_BUILD"]["effort"], "minimal")
        packet = bridge.build_dispatch_packet(self.repo, task_id="t", goal="g", store=store, host_name="orca")
        self.assertEqual(packet["effort"], "minimal")
        completion = Path(packet["spec_file"]).read_text(encoding="utf-8").split("## Completion")[1]
        self.assertIn("riglock check", completion)

    def test_packet_id_validation(self) -> None:
        for name in ("a/b", "../outside", str(self.root), " bad", "a..b"):
            with self.assertRaises(bridge.BridgeError) as caught:
                bridge.build_dispatch_packet(self.repo, task_id=name, goal="g")
            self.assertEqual(caught.exception.code, "INVALID_TASK_ID")
        self.assertFalse((self.root / "spec.md").exists())
        self.assertFalse((self.repo / ".riglock").exists())
        paths = [bridge.build_dispatch_packet(self.repo, task_id=name, goal="g")["worktree"] for name in ("a", "a-")]
        self.assertNotEqual(*paths)

    def test_core_audit_family(self) -> None:
        store = StateStore(self.root / "state.db")
        bridge.register_host(store, "orca", ["claude-opus-4", "gpt-5-codex"])
        packet = bridge.build_dispatch_packet(self.repo, task_id="t", goal="g", store=store, host_name="orca",
                                              tier="CORE", risk="high")
        self.assertEqual(packet["handoff_capsule"]["builder_family"], "anthropic")
        for record in (packet, packet["handoff_capsule"]):
            self.assertEqual(record["audit_orthogonality"], "same_family")

    def test_cli_errors(self) -> None:
        for args, code in [
            (["claim", "acquire", "--owner", " ", "--issue", "1", "--paths", "a"], "INVALID_OWNER"),
            (["land", "enqueue", " "], "EMPTY_CANDIDATE"),
            (["bridge", "packet", "--task-id", "t", "--goal", "g", "--paths", "../a"], "INVALID_CLAIM_PATH"),
        ]:
            proc = subprocess.run([sys.executable, "-m", "riglock", *args, "--repo", str(self.repo), "--json"],
                                  capture_output=True, stdin=subprocess.DEVNULL, timeout=15)
            self.assertNotEqual(proc.returncode, 0)
            self.assertEqual(json.loads(proc.stdout)["code"], code)
            self.assertNotIn(b"Traceback", proc.stderr)

    def claim(self, owner: str, path: str) -> dict[str, Any]:
        return claims.acquire_claim(self.repo, owner=owner, issue_or_pr="1", paths=[path], check_semantic=False)

    def test_claim_path_contract(self) -> None:
        for name in ("/src/a.py", "src/../src/a.py", "C:\\src\\a.py", "//host/share/a"):
            with self.assertRaises(claims.ClaimError):
                self.claim("a", name)
        self.assertEqual(self.claim("a", ".")["claim"]["paths"], ["**"])
        for name in ("a.py", "src/a.py"):
            self.assertEqual(self.claim("b", name)["status"], "conflict")

    def test_reacquire_extends(self) -> None:
        first = self.claim("a", "a.py")["claim"]
        second = self.claim("a", "b.py")["claim"]
        self.assertEqual(first["claim_id"], second["claim_id"])
        self.assertEqual(claims.list_claims(self.repo)[0]["paths"], ["a.py", "b.py"])
        self.assertEqual(self.claim("b", "a.py")["status"], "conflict")

    def test_export_lock_and_atomic_replace(self) -> None:
        self.claim("a", "a.py")
        dest = self.repo / ".riglock/claims.json"
        original = Path.replace
        observed = threading.Event()

        def inspect(path: Path, target: Path) -> Path:
            if target == dest:
                self.assertEqual(len(json.loads(dest.read_bytes())["claims"]), 1)
                self.assertEqual(len(json.loads(path.read_bytes())["claims"]), 2)
                conn = sqlite3.connect(dest.parent / "state.db", timeout=0)
                try:
                    with self.assertRaisesRegex(sqlite3.OperationalError, "locked"):
                        conn.execute("BEGIN IMMEDIATE")
                finally:
                    conn.close()
                observed.set()
            return original(path, target)

        with patch.object(Path, "replace", inspect):
            self.claim("b", "b.py")
        self.assertTrue(observed.is_set())
        self.assertEqual(json.loads(dest.read_bytes())["claims"], claims.list_claims(self.repo))

    def test_ttl_after_graph(self) -> None:
        clock = Mock(return_value=10.0)

        def graph(*args: Any) -> dict[str, Any]:
            clock.return_value = 50.0
            return {}

        with patch.object(claims, "testmap", graph), patch("riglock.tasks.claims.time.time", clock):
            result = claims.acquire_claim(self.repo, owner="a", issue_or_pr="1", paths=["a"], ttl_sec=1)
        self.assertEqual(result["claim"]["expires_at"], 51.0)

    def test_second_parent_base(self) -> None:
        repo = self.repo
        _git(repo, "branch", "feature")
        self.commit("b", "v1")
        _git(repo, "switch", "feature")
        self.commit("a", "feature")
        _git(repo, "merge", "--no-edit", "main")
        _git(repo, "switch", "main")
        self.commit("b", "v2")
        _git(repo, "switch", "--detach")
        lander.enqueue_candidate(repo, "feature")
        self.assertEqual(lander.process_next(repo)["status"], "landed")
        self.assertEqual(_git(repo, "show", "main:b"), "v2")
        self.assertEqual(_git(repo, "show", "main:a"), "feature")

    def test_claim_during_gate(self) -> None:
        before = _git(self.repo, "rev-parse", "main")
        _git(self.repo, "switch", "-c", "feature")
        self.commit("a.py", "value = 1")
        lander.enqueue_candidate(self.repo, "feature")

        def gate(*args: Any) -> dict[str, Any]:
            self.assertEqual(self.claim("other", "a.py")["status"], "ok")
            return {"status": "pass"}

        self.assertEqual(lander.process_next(self.repo, gate_fn=gate)["code"], "SCOPE_CLAIM_CONFLICT")
        self.assertEqual(_git(self.repo, "rev-parse", "main"), before)

    def test_writer_held_at_publication(self) -> None:
        _git(self.repo, "switch", "-c", "feature")
        self.commit("x", "ok")
        lander.enqueue_candidate(self.repo, "feature")
        original = lander._git
        seen = threading.Event()

        def inspect(path: Path, *args: str, **kwargs: Any) -> subprocess.CompletedProcess[str]:
            if args[0] == "update-ref":
                conn = sqlite3.connect(self.repo / ".riglock/state.db", timeout=0)
                try:
                    with self.assertRaisesRegex(sqlite3.OperationalError, "locked"):
                        conn.execute("BEGIN IMMEDIATE")
                finally:
                    conn.close()
                seen.set()
            return original(path, *args, **kwargs)

        with patch.object(lander, "_git", inspect):
            self.assertEqual(lander.process_next(self.repo)["status"], "landed")
        self.assertTrue(seen.is_set())

    def test_invalid_git_bytes_do_not_block_fifo(self) -> None:
        _git(self.repo, "switch", "-c", "feature")
        self.commit("x", "ok")
        for _ in range(2):
            lander.enqueue_candidate(self.repo, "feature")
        original = lander._bytes

        def invalid(repo: Path, *args: str) -> bytes:
            return b"bad\xff.py\0" if args[0] == "diff" else original(repo, *args)

        with patch.object(lander, "_bytes", invalid):
            self.assertEqual(lander.process_next(self.repo)["code"], "INVALID_CANDIDATE_ENCODING")
        self.assertEqual(lander.process_next(self.repo)["status"], "landed")
        self.assertEqual([row["status"] for row in lander.list_queue(self.repo)], ["bounced", "landed"])

    def test_duplicate_during_write(self) -> None:
        server = mcp_server.RigLockMCPServer(self.repo)
        msg = {"jsonrpc": "2.0", "method": "tools/call", "id": 7,
               "params": {"name": "riglock_register_host", "arguments": {"host_name": "x", "models": ["gpt-5"]}}}
        entered, release = threading.Event(), threading.Event()

        def pause(*args: Any, **kwargs: Any) -> dict[str, Any]:
            entered.set()
            self.assertTrue(release.wait(5))
            return {"status": "ok"}

        with patch.object(mcp_server, "register_host", pause), ThreadPoolExecutor(1) as pool:
            first = pool.submit(server.handle_request, msg)
            try:
                self.assertTrue(entered.wait(5))
                server.handle_request({"jsonrpc": "2.0", "method": "notifications/cancelled", "params": {"requestId": 7}})
                duplicate = server.handle_request(msg)
                assert duplicate is not None
                self.assertEqual(duplicate["error"]["code"], -32600)
            finally:
                release.set()
            result = first.result()
            assert result is not None
            self.assertFalse(result["result"]["isError"])
        self.assertNotIn(7, server._in_flight)

    def test_optional_diff_timeout(self) -> None:
        timeout = subprocess.TimeoutExpired("git", 30)
        for effects in ([timeout], [subprocess.CompletedProcess([], 0, "", ""), timeout]):
            with patch.object(subprocess, "run", side_effect=effects):
                self.assertEqual(prompt._git_diff_summary(self.repo, "main"), "")

    def test_timeout_after_worktree_registration(self) -> None:
        original = state._git

        def timeout(path: Path, *args: str, **kwargs: Any) -> subprocess.CompletedProcess[str]:
            result = original(path, *args, **kwargs)
            if args[:2] == ("worktree", "add"):
                raise subprocess.TimeoutExpired(args, 30)
            return result

        with patch.object(state, "_git", timeout), self.assertRaises(state.TaskError) as caught:
            self.manager.init("example")
        self.assertEqual(caught.exception.code, "WORKTREE_TIMEOUT")
        self.assertFalse(self.manager._worktree_path("example").exists())
        self.assertNotIn("task/example", _git(self.repo, "branch", "--list"))
        self.assertEqual(self.manager.init("example")["state"], "approved")

    def test_rebase_timeout_aborts(self) -> None:
        init = self.manager.init("example")
        wt = Path(init["worktree"])
        self.commit("same", "task", wt)
        self.commit("same", "main")
        original = state._git

        def timeout(path: Path, *args: str, **kwargs: Any) -> subprocess.CompletedProcess[str]:
            result = original(path, *args, **kwargs)
            if args == ("rebase", "main"):
                self.assertNotEqual(result.returncode, 0)
                raise subprocess.TimeoutExpired(args, 30)
            return result

        with patch.object(state, "_git", timeout), self.assertRaises(state.TaskError) as caught:
            self.manager._prepare_worktree(self.manager.load("example"))
        self.assertEqual(caught.exception.code, "REBASE_FAILED")
        self.assertEqual(_git(wt, "branch", "--show-current"), "task/example")
        self.assertEqual(_git(wt, "status", "--porcelain"), "")

    def test_merge_timeout_reconciles_only_exact_parents(self) -> None:
        init = self.manager.init("example", paths=["notes.md"], author_dispatch_id="auth")
        self.commit("notes.md", "documentation only\n", Path(init["worktree"]))
        self.assertEqual(self.manager.gate("example", dispatch_id="auth")["state"], "ready_to_merge")
        original = state._git
        complete = False

        def timeout(path: Path, *args: str, **kwargs: Any) -> subprocess.CompletedProcess[str]:
            if args[0] == "merge":
                if complete:
                    original(path, *args, **kwargs).check_returncode()
                raise subprocess.TimeoutExpired(args, 30)
            return original(path, *args, **kwargs)

        with patch.object(state, "_git", timeout):
            with self.assertRaises(state.TaskError) as caught:
                self.manager.merge("example")
            self.assertEqual(caught.exception.code, "MERGE_FAILED")
            self.assertIsNotNone(self.manager.load("example")["lock"])
            complete = True
            result = self.manager.merge("example")
        self.assertEqual(result["merged_sha"], _git(self.repo, "rev-parse", "main"))
        saved = self.manager.load("example")
        self.assertEqual(saved["state"], "merged")
        self.assertIsNone(saved["lock"])

    def test_wal_promotion_contention(self) -> None:
        store = StateStore(self.root / "test.db")
        conn = Mock()
        conn.execute.side_effect = [None, sqlite3.OperationalError("database is locked"), None, None]
        with patch.object(sqlite3, "connect", return_value=conn):
            self.assertIs(store._connect(), conn)
        self.assertEqual([c.args[0] for c in conn.execute.call_args_list].count("PRAGMA journal_mode=WAL"), 2)
        conn.execute.side_effect = sqlite3.OperationalError("disk I/O error")
        with patch.object(sqlite3, "connect", return_value=conn), self.assertRaises(LeaseContentionError):
            store._connect()
        conn.close.assert_called_once()
