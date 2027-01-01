"""Tests for `riglock snapshot` (`riglock-snapshot-v1`), stats exit-1 parity, and strict patch-only auto-update."""

from __future__ import annotations

import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from typing import Any
from unittest.mock import patch

from riglock import events
from riglock.cli import main as cli_main
from riglock.selfupdate import _classify_tier, _handle_auto_mode
from riglock.storage.store import StateStore
from riglock.tasks import claims, lander
from riglock.tasks.ledger import repo_state_dir
from riglock.tasks.gate_snapshot import SNAPSHOT_SCHEMA, collect_snapshot, exit_code_for_snapshot_status
from riglock.updater import classify_update_tier, maybe_notify_update


def _init_git_repo(repo: Path, *, commit_initial: bool = True) -> None:
    repo.mkdir(parents=True, exist_ok=True)
    subprocess.run(["git", "init", str(repo)], check=True, capture_output=True)
    subprocess.run(["git", "-C", str(repo), "config", "user.email", "t@example.com"], check=True)
    subprocess.run(["git", "-C", str(repo), "config", "user.name", "Test"], check=True)
    if commit_initial:
        (repo / "README.md").write_text("# Demo\n", encoding="utf-8")
        subprocess.run(["git", "-C", str(repo), "add", "README.md"], check=True)
        subprocess.run(["git", "-C", str(repo), "commit", "-m", "init"], check=True, capture_output=True)


class SnapshotCommandTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.state_root = self.root / "state"
        self.riglock_home = self.root / "home"
        self.state_root.mkdir()
        self.riglock_home.mkdir()
        self._env_patch = patch.dict(
            os.environ,
            {
                "RIGLOCK_TASK_STATE_ROOT": str(self.state_root),
                "RIGLOCK_HOME": str(self.riglock_home),
            },
            clear=False,
        )
        self._env_patch.start()

    def tearDown(self) -> None:
        self._env_patch.stop()
        self._tmp.cleanup()

    def test_idle_empty_stage_with_unstaged_edits_never_false_green(self) -> None:
        repo = self.root / "idle-repo"
        _init_git_repo(repo)
        (repo / "README.md").write_text("# Unstaged change\n", encoding="utf-8")
        snap = collect_snapshot(repo)
        self.assertEqual(snap["schema"], SNAPSHOT_SCHEMA)
        self.assertEqual(snap["status"], "idle")
        self.assertEqual(snap["staged_files"], 0)
        self.assertEqual(snap["checked_files"], 0)
        self.assertFalse(snap["unborn_head"])
        self.assertIsNotNone(snap["head"])
        self.assertEqual(exit_code_for_snapshot_status(snap["status"]), 0)
        self.assertEqual(list(self.state_root.rglob("*")), [])
        self.assertFalse((repo / ".riglock" / "state.db").exists())

    def test_non_applicable_staged_diff_never_reports_pass(self) -> None:
        repo = self.root / "txt-repo"
        _init_git_repo(repo)
        (repo / "notes.txt").write_text("hello world\n", encoding="utf-8")
        subprocess.run(["git", "-C", str(repo), "add", "notes.txt"], check=True)
        snap = collect_snapshot(repo)
        self.assertEqual(snap["status"], "unavailable")
        self.assertEqual(snap["staged_files"], 1)
        self.assertEqual(snap["checked_files"], 0)
        self.assertIn("0 applicable checks", snap["unavailable_reason"] or "")
        self.assertEqual(exit_code_for_snapshot_status(snap["status"]), 2)

    def test_pass_and_fail_and_unborn_head(self) -> None:
        repo = self.root / "unborn-repo"
        _init_git_repo(repo, commit_initial=False)
        (repo / "ok.py").write_text("def add(a: int, b: int) -> int:\n    return a + b\n", encoding="utf-8")
        subprocess.run(["git", "-C", str(repo), "add", "ok.py"], check=True)
        snap_ok = collect_snapshot(repo)
        self.assertTrue(snap_ok["unborn_head"])
        self.assertIsNone(snap_ok["head"])
        self.assertEqual(snap_ok["status"], "pass")
        self.assertEqual(snap_ok["checked_files"], 1)
        self.assertEqual(exit_code_for_snapshot_status(snap_ok["status"]), 0)

        (repo / "bad.py").write_text("def broken(:\n    pass\n", encoding="utf-8")
        subprocess.run(["git", "-C", str(repo), "add", "bad.py"], check=True)
        snap_fail = collect_snapshot(repo)
        self.assertEqual(snap_fail["status"], "fail")
        self.assertGreaterEqual(snap_fail["violation_count"], 1)
        self.assertEqual(snap_fail["violations"][0]["rule"], "SYNTAX_ERROR")
        self.assertEqual(snap_fail["violations"][0]["path"], "bad.py")
        self.assertEqual(exit_code_for_snapshot_status(snap_fail["status"]), 1)

    def test_before_after_fingerprint_mismatch_returns_stale_even_when_empty(self) -> None:
        repo = self.root / "stale-repo"
        _init_git_repo(repo)
        fp_a = {
            "head": "a" * 40,
            "unborn_head": False,
            "index_generation": (1, 2, 3),
            "raw_meta": "",
            "cached_diff": "",
            "staged_fingerprint": "1" * 64,
            "policy": {},
            "policy_fingerprint": "2" * 64,
        }
        fp_b = {**fp_a, "staged_fingerprint": "9" * 64}
        with patch("riglock.tasks.gate_snapshot._read_fingerprints", side_effect=[(fp_a, None), (fp_b, None)]):
            snap = collect_snapshot(repo)
        self.assertEqual(snap["status"], "stale")
        self.assertEqual(exit_code_for_snapshot_status(snap["status"]), 2)

    def test_details_missing_empty_ok_unverified_and_error_never_overwrite_gate(self) -> None:
        repo = self.root / "details-repo"
        _init_git_repo(repo)
        (repo / "ok.py").write_text("x = 1\n", encoding="utf-8")
        subprocess.run(["git", "-C", str(repo), "add", "ok.py"], check=True)

        # Missing coordination DB & missing ledger
        s_missing = collect_snapshot(repo, details=True)
        self.assertEqual(s_missing["status"], "pass")
        self.assertEqual(s_missing["coordination"]["source_status"], "missing")
        self.assertEqual(s_missing["ledger"]["source_status"], "missing")
        self.assertFalse((repo / ".riglock" / "state.db").exists())

        # Create DB with active claim + expired claim + queued + bounced land entries
        db_path = repo / ".riglock" / "state.db"
        store = StateStore(db_path)
        claims._ensure_table(store)
        lander._ensure_table(store)
        with closing(sqlite3.connect(db_path)) as conn:
            conn.execute("INSERT INTO scope_claims VALUES ('c1','o','i','[]',0,9999999999,'active')")
            conn.execute("INSERT INTO scope_claims VALUES ('c2','o','i','[]',0,1,'active')")
            conn.execute("INSERT INTO land_queue (entry_id,candidate_ref,target_branch,owner,issue_or_pr,status,result_json,enqueued_at,updated_at) VALUES ('l1','r','main','o','i','queued','{}',0,0)")
            conn.execute("INSERT INTO land_queue (entry_id,candidate_ref,target_branch,owner,issue_or_pr,status,result_json,enqueued_at,updated_at) VALUES ('l2','r','main','o','i','bounced','{}',0,0)")
            conn.commit()

        # Record valid event then verify ok
        events.record(repo, "chg1", True, 12.0, [])
        s_ok = collect_snapshot(repo, details=True)
        self.assertEqual(s_ok["status"], "pass")
        self.assertEqual(s_ok["coordination"]["source_status"], "ok")
        self.assertEqual(s_ok["coordination"]["active_claims"], 1)
        self.assertEqual(s_ok["coordination"]["queued_land"], 1)
        self.assertEqual(s_ok["ledger"]["source_status"], "ok")
        self.assertIs(s_ok["ledger"]["ledger_verified"], True)
        self.assertEqual(s_ok["ledger"]["event_count"], 1)

        # Tamper ledger -> UNVERIFIED, gate status MUST remain pass
        ev_file = repo_state_dir(repo, self.state_root) / "checks" / "events.jsonl"
        ev_file.write_text(ev_file.read_text(encoding="utf-8") + "{corrupt}\n", encoding="utf-8")
        s_tampered = collect_snapshot(repo, details=True)
        self.assertEqual(s_tampered["status"], "pass")
        self.assertEqual(s_tampered["ledger"]["source_status"], "unverified")
        self.assertIs(s_tampered["ledger"]["ledger_verified"], False)

        # Corrupt DB -> coordination error, gate status MUST remain pass
        db_path.write_bytes(b"not a sqlite database")
        s_db_err = collect_snapshot(repo, details=True)
        self.assertEqual(s_db_err["status"], "pass")
        self.assertEqual(s_db_err["coordination"]["source_status"], "error")

    def test_cli_snapshot_short_circuits_before_updater_and_lazy_refresh(self) -> None:
        repo = self.root / "cli-repo"
        _init_git_repo(repo)
        with patch("riglock.updater.maybe_notify_update") as mock_upd, patch(
            "riglock.lifecycle.maybe_lazy_refresh_repo"
        ) as mock_lazy:
            code = cli_main(["snapshot", "--repo", str(repo), "--json"])
        self.assertEqual(code, 0)
        mock_upd.assert_not_called()
        mock_lazy.assert_not_called()

    def test_stats_json_tampered_ledger_exits_1_with_ledger_verified_false(self) -> None:
        repo = self.root / "stats-tamper-repo"
        _init_git_repo(repo)
        events.record(repo, "chg1", True, 10.0, [])
        ev_file = repo_state_dir(repo, self.state_root) / "checks" / "events.jsonl"
        ev_file.write_text(ev_file.read_text(encoding="utf-8") + "{bad}\n", encoding="utf-8")

        env = os.environ.copy()
        env["PYTHONPATH"] = str(Path(__file__).resolve().parent.parent)
        env["RIGLOCK_NO_UPDATE_CHECK"] = "1"
        env["RIGLOCK_NO_AUTO_UPDATE"] = "1"
        proc = subprocess.run(
            [sys.executable, "-B", "-m", "riglock", "stats", "--repo", str(repo), "--json"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            check=False,
            env=env,
        )
        self.assertEqual(proc.returncode, 1, proc.stderr)
        payload = json.loads(proc.stdout)
        self.assertIs(payload["ledger_verified"], False)

    def test_patch_only_semver_tiering_and_no_auto_update_env(self) -> None:
        cases = [
            ("0.6.0", "0.6.1", "minor"),
            ("0.6.0", "0.7.0", "major"),
            ("0.9.9", "1.0.0", "major"),
            ("1.0.0", "1.0.1", "minor"),
            ("1.0.0", "1.1.0", "major"),
            ("1.2.3", "2.0.0", "major"),
            ("0.6.0", "0.6.0", "none"),
            ("0.6.1", "0.6.0", "none"),
        ]
        for cur, lat, expected in cases:
            self.assertEqual(classify_update_tier(cur, lat), expected, f"updater {cur}->{lat}")
            self.assertEqual(_classify_tier(cur, lat), expected, f"selfupdate {cur}->{lat}")

        with patch.dict(
            os.environ,
            {"CI": "", "GITHUB_ACTIONS": "", "PYTEST_CURRENT_TEST": "", "RIGLOCK_NO_AUTO_UPDATE": "1"},
        ):
            with patch("riglock.updater.spawn_background_updater") as mock_spawn:
                res = maybe_notify_update(interactive_tty=False)
            self.assertFalse(res["spawned"])
            mock_spawn.assert_not_called()

            # Detached selfupdate also honors RIGLOCK_NO_AUTO_UPDATE=1 BEFORE transport or state writes
            state_path = self.riglock_home / "update_state.json"
            state_bytes = json.dumps({"update_check": True, "auto_update": True}).encode("utf-8")
            state_path.write_bytes(state_bytes)
            fake_args = type(
                "Args",
                (),
                {"method": "archive", "current_version": "0.6.0", "install_dir": str(self.root)},
            )()
            journal: dict[str, object] = {}
            with patch(
                "riglock.selfupdate._fetch_release_versions",
                return_value={
                    "source": "github",
                    "latest_stable": "0.6.1",
                    "latest_stable_headline": "",
                    "latest_patch": "0.6.1",
                    "latest_patch_headline": "",
                },
            ) as mock_fetch, patch(
                "riglock.selfupdate._install_archive_exact"
            ) as mock_inst:
                out = _handle_auto_mode(
                    fake_args,
                    self.riglock_home,
                    self.root,
                    state_path,
                    {"update_check": True, "auto_update": True},
                    journal,
                )
            self.assertIsNone(out)
            self.assertEqual(journal.get("last_result"), "blocked_by_env")
            mock_fetch.assert_not_called()
            self.assertEqual(state_path.read_bytes(), state_bytes)
            mock_inst.assert_not_called()

    def test_b1_zero_temp_writes_with_toolchain_policy_and_live_wal(self) -> None:
        repo = self.root / "b1-repo"
        _init_git_repo(repo)
        (repo / "bad.py").write_text("def broken(:\n    pass\n", encoding="utf-8")
        subprocess.run(["git", "-C", str(repo), "add", "bad.py"], check=True)
        policy = repo / ".project" / "RISK_POLICY.json"
        policy.parent.mkdir(parents=True, exist_ok=True)
        policy.write_text('{"toolchain":{"require_tools":["ruff"]}}', encoding="utf-8")

        db_path = repo / ".riglock" / "state.db"
        db_path.parent.mkdir(parents=True, exist_ok=True)
        writer = sqlite3.connect(db_path)
        try:
            writer.execute("PRAGMA journal_mode=WAL")
            writer.execute("CREATE TABLE scope_claims(status, expires_at)")
            writer.execute("INSERT INTO scope_claims VALUES (?, ?)", ("active", 9999999999.0))
            writer.commit()
            self.assertTrue(db_path.with_name("state.db-wal").is_file())
            before = {p.name: (p.read_bytes(), p.stat().st_mtime_ns) for p in sorted(db_path.parent.iterdir())}

            tracked: list[tuple[str, str]] = []

            def watch(event: str, args: tuple[object, ...]) -> None:
                if event in {"os.mkdir", "shutil.copyfile"}:
                    tracked.append((event, str(args[0])))

            sys.addaudithook(watch)
            snap = collect_snapshot(repo, details=True)
            after = {p.name: (p.read_bytes(), p.stat().st_mtime_ns) for p in sorted(db_path.parent.iterdir())}
            self.assertEqual(snap["status"], "fail")
            if hasattr(sqlite3.Connection, "deserialize"):
                self.assertEqual(snap["coordination"]["active_claims"], 1)
            else:
                self.assertEqual(snap["coordination"]["source_status"], "error")
                self.assertIsNone(snap["coordination"]["active_claims"])
                self.assertIsNone(snap["coordination"]["queued_land"])
            self.assertEqual(before, after)
            self.assertEqual(tracked, [], f"Unexpected filesystem writes during snapshot: {tracked}")
        finally:
            writer.close()

    def test_b2_missing_head_mac_anchor_emits_unverified(self) -> None:
        repo = self.root / "b2-repo"
        _init_git_repo(repo)
        (repo / "bad.py").write_text("def broken(:\n    pass\n", encoding="utf-8")
        subprocess.run(["git", "-C", str(repo), "add", "bad.py"], check=True)
        events.record(repo, "chg1", True, 5.0, [])
        check_dir = repo_state_dir(repo, self.state_root) / "checks"
        (check_dir / "head.mac").unlink()

        snap = collect_snapshot(repo, details=True)
        self.assertEqual(snap["status"], "fail")
        self.assertEqual(exit_code_for_snapshot_status(snap["status"]), 1)
        self.assertEqual(snap["ledger"]["source_status"], "unverified")
        self.assertIs(snap["ledger"]["ledger_verified"], False)

    def test_b5_prerelease_blocked_and_exact_major_consent_required(self) -> None:
        from riglock.updater import run_self_upgrade

        self.assertEqual(classify_update_tier("0.6.0", "0.6.1-rc.1"), "major")
        self.assertEqual(_classify_tier("0.6.0", "0.6.1-rc.1"), "major")

        state_path = self.riglock_home / "update_state.json"
        state_path.write_text(json.dumps({"update_check": True, "auto_update": True}), encoding="utf-8")
        fake_args = type(
            "Args",
            (),
            {"method": "npm-global", "current_version": "0.6.0", "install_dir": str(self.root)},
        )()
        with patch.dict(
            os.environ,
            {"RIGLOCK_NO_AUTO_UPDATE": "", "CI": "", "GITHUB_ACTIONS": "", "PYTEST_CURRENT_TEST": ""},
        ), patch(
            "riglock.selfupdate._fetch_release_versions",
            return_value={
                "source": "npm",
                "latest_stable": "0.6.1-rc.1",
                "latest_stable_headline": "",
                "latest_patch": None,
                "latest_patch_headline": "",
            },
        ), patch("riglock.selfupdate._install_npm_exact") as mock_inst:
            journal: dict[str, object] = {}
            _handle_auto_mode(
                fake_args, self.riglock_home, self.root, state_path, {"update_check": True, "auto_update": True}, journal
            )
            mock_inst.assert_not_called()

        # Newer 0.7.0 MUST NOT hide eligible same-line security patch 0.6.2
        with patch.dict(
            os.environ,
            {"RIGLOCK_NO_AUTO_UPDATE": "", "CI": "", "GITHUB_ACTIONS": "", "PYTEST_CURRENT_TEST": ""},
        ), patch(
            "riglock.selfupdate._fetch_release_versions",
            return_value={
                "source": "github",
                "latest_stable": "0.7.0",
                "latest_stable_headline": "New minor",
                "latest_patch": "0.6.2",
                "latest_patch_headline": "Security patch",
            },
        ), patch(
            "riglock.selfupdate._install_npm_exact",
            return_value={"status": "upgraded", "install_method": "npm-global", "latest": "0.6.2"},
        ) as mock_patch_inst:
            patch_journal: dict[str, Any] = {}
            notif = _handle_auto_mode(
                fake_args,
                self.riglock_home,
                self.root,
                state_path,
                {"update_check": True, "auto_update": True},
                patch_journal,
            )
            mock_patch_inst.assert_called_once_with("0.6.2")
            assert notif is not None
            self.assertEqual(notif["kind"], "minor_installed")
            self.assertEqual(patch_journal["installed_version"], "0.6.2")
            self.assertEqual(patch_journal["major_offer"]["version"], "0.7.0")

        for target in ("0.7.0", "1.0.0"):
            with patch("riglock.updater.load_journal", return_value={}), patch(
                "riglock.updater.check_for_update",
                return_value={"status": "ok", "latest": target, "update_available": True},
            ), patch("riglock.updater.install_version", return_value={"status": "upgraded"}) as mock_install:
                alias = run_self_upgrade(
                    current_version="0.6.0",
                    yes=True,
                    accept_major=f"{target}-rc.1",
                    install_method="npm-global",
                    package_root=self.root,
                )
                self.assertEqual(alias["status"], "major_consent_required")
                mock_install.assert_not_called()

                exact = run_self_upgrade(
                    current_version="0.6.0",
                    accept_major=target,
                    install_method="npm-global",
                    package_root=self.root,
                )
                self.assertEqual(exact["status"], "upgraded")
                mock_install.assert_called_once()

    def test_b7_release_workflow_sets_gh_repo(self) -> None:
        wf = (Path(__file__).resolve().parent.parent / ".github" / "workflows" / "release.yml").read_text(
            encoding="utf-8"
        )
        self.assertIn("GH_REPO: ${{ github.repository }}", wf)
        self.assertIn('--repo "$GH_REPO"', wf)
        self.assertIn("ref: ${{ inputs.tag && format('refs/tags/{0}', inputs.tag) || github.ref }}", wf)
        self.assertIn("--verify-tag", wf)
        self.assertIn("--draft", wf)
        self.assertIn("refs/tags/{tag}", wf)
        self.assertNotIn("draft_flag=", wf)

    def test_cr1_manual_dispatch_tag_ref_validation_semantics(self) -> None:
        repo = self.root / "tag-repo"
        _init_git_repo(repo)
        subprocess.run(["git", "-C", str(repo), "branch", "v0.6.0-branch"], check=True)
        branch_only = subprocess.run(
            ["git", "-C", str(repo), "show-ref", "--verify", "--quiet", "refs/tags/v0.6.0-branch"],
            check=False,
        )
        self.assertNotEqual(branch_only.returncode, 0)
        missing_tag = subprocess.run(
            ["git", "-C", str(repo), "show-ref", "--verify", "--quiet", "refs/tags/v9.9.9"],
            check=False,
        )
        self.assertNotEqual(missing_tag.returncode, 0)
        subprocess.run(["git", "-C", str(repo), "tag", "v0.6.0"], check=True)
        real_tag = subprocess.run(
            ["git", "-C", str(repo), "show-ref", "--verify", "--quiet", "refs/tags/v0.6.0"],
            check=False,
        )
        self.assertEqual(real_tag.returncode, 0)

    def test_p1_2_subdirectory_root_mismatch_returns_unavailable(self) -> None:
        repo = self.root / "parent-repo"
        _init_git_repo(repo)
        sub = repo / "sub"
        sub.mkdir()
        (repo / "a.py").write_text("x = 1\n", encoding="utf-8")
        subprocess.run(["git", "-C", str(repo), "add", "a.py"], check=True)
        snap = collect_snapshot(sub)
        self.assertEqual(snap["status"], "unavailable")
        self.assertEqual(exit_code_for_snapshot_status(snap["status"]), 2)
        self.assertIn("not the git repository root", snap["unavailable_reason"] or "")

    def test_p1_4_corrupt_packs_json_and_drift_never_pass(self) -> None:
        repo = self.root / "corrupt-packs-repo"
        _init_git_repo(repo)
        (repo / "a.py").write_text("x = 1\n", encoding="utf-8")
        subprocess.run(["git", "-C", str(repo), "add", "a.py"], check=True)
        packs_file = repo / ".riglock" / "packs.json"
        packs_file.parent.mkdir(parents=True, exist_ok=True)
        for bad_content in ("{", "[]", '"str"'):
            packs_file.write_text(bad_content, encoding="utf-8")
            snap = collect_snapshot(repo)
            self.assertEqual(snap["status"], "unavailable", f"content={bad_content!r}")
            self.assertEqual(exit_code_for_snapshot_status(snap["status"]), 2)

        packs_file.write_text('{"schema":"riglock-packs-v1","packs":{}}', encoding="utf-8")
        from riglock.harnesses import git_gate

        real_eval = git_gate.evaluate_staged_read_only

        def drifting_eval(*args: Any, **kwargs: Any) -> dict[str, Any]:
            res: dict[str, Any] = real_eval(*args, **kwargs)
            res["pack_digest"] = "0" * 64
            return res

        with patch("riglock.harnesses.git_gate.evaluate_staged_read_only", side_effect=drifting_eval):
            drifted = collect_snapshot(repo)
        self.assertEqual(drifted["status"], "stale")
        self.assertEqual(exit_code_for_snapshot_status(drifted["status"]), 2)

    def test_cr10_pytest_ini_dotfile_is_applicable(self) -> None:
        repo = self.root / "dotpytest-repo"
        _init_git_repo(repo)
        (repo / ".pytest.ini").write_text("[pytest]\naddopts = -q\n", encoding="utf-8")
        subprocess.run(["git", "-C", str(repo), "add", ".pytest.ini"], check=True)
        snap = collect_snapshot(repo)
        self.assertEqual(snap["status"], "pass")
        self.assertEqual(snap["staged_files"], 1)
        self.assertEqual(snap["checked_files"], 1)

    def test_cr12_missing_git_returns_unavailable_json_exit_2(self) -> None:
        repo = self.root / "nogit-repo"
        _init_git_repo(repo)
        with patch.dict(os.environ, {"PATH": ""}, clear=False):
            snap = collect_snapshot(repo)
        self.assertEqual(snap["status"], "unavailable")
        self.assertEqual(exit_code_for_snapshot_status(snap["status"]), 2)
        self.assertTrue(snap["unavailable_reason"])

        with patch("riglock.tasks.gate_snapshot._git_readonly", side_effect=subprocess.TimeoutExpired(["git"], 10)):
            snap_to = collect_snapshot(repo)
        self.assertEqual(snap_to["status"], "unavailable")
        self.assertEqual(exit_code_for_snapshot_status(snap_to["status"]), 2)

    def test_cr13_nonce_check_zero_write_and_fails_closed(self) -> None:
        from riglock import dispatch
        from riglock.policy.authorization import issue_authorization_ticket, verify_authorization_ticket

        repo = self.root / "nonce-repo"
        _init_git_repo(repo)
        test_file = repo / "tests" / "test_demo.py"
        test_file.parent.mkdir(parents=True, exist_ok=True)
        test_file.write_text("def test_ok():\n    assert 1 == 1\n    assert 2 == 2\n", encoding="utf-8")
        subprocess.run(["git", "-C", str(repo), "add", "tests/test_demo.py"], check=True)
        subprocess.run(["git", "-C", str(repo), "commit", "-m", "add test"], check=True, capture_output=True)

        key_file = self.root / "hmac.key"
        dispatch.ensure_hmac_key(key_file)
        ticket = issue_authorization_ticket(
            repo, paths=["tests/test_demo.py"], scope="test_edit", key_file=key_file
        )
        test_file.write_text("def test_ok():\n    assert 1 == 1\n", encoding="utf-8")
        subprocess.run(["git", "-C", str(repo), "add", "tests/test_demo.py"], check=True)

        nonces_db = repo / ".git" / "riglock" / "nonces.db"
        store = StateStore(nonces_db)
        self.assertFalse(store.is_nonce_consumed(ticket["nonce"]))
        nonce_dir = nonces_db.parent
        before_files = {p.name: p.read_bytes() for p in sorted(nonce_dir.iterdir())}
        before_mtime = nonce_dir.stat().st_mtime_ns

        with patch.dict(os.environ, {"RIGLOCK_HMAC_KEY_FILE": str(key_file)}):
            with patch("riglock.storage.store.StateStore", side_effect=AssertionError("StateStore must not be constructed")):
                snap = collect_snapshot(repo)
        self.assertEqual(snap["status"], "pass")
        self.assertEqual(nonce_dir.stat().st_mtime_ns, before_mtime)
        self.assertEqual({p.name: p.read_bytes() for p in sorted(nonce_dir.iterdir())}, before_files)

        # Consuming the nonce blocks subsequent non-consuming verification
        self.assertTrue(store.consume_nonce(ticket["nonce"]))
        ok, reason = verify_authorization_ticket(
            repo, ["tests/test_demo.py"], scope="test_edit", key_file=key_file, consume=False
        )
        self.assertFalse(ok)
        self.assertIn("consumed", reason.lower())

        # Corrupt nonce DB must fail closed (never default to authorized)
        nonces_db.write_bytes(b"corrupt sqlite bytes")
        ok_bad, reason_bad = verify_authorization_ticket(
            repo, ["tests/test_demo.py"], scope="test_edit", key_file=key_file, consume=False
        )
        self.assertFalse(ok_bad)
        self.assertIn("unreadable", reason_bad.lower())

    def test_cr14_pure_deletion_counts_staged_file(self) -> None:
        repo = self.root / "delete-repo"
        _init_git_repo(repo)
        subprocess.run(["git", "-C", str(repo), "rm", "README.md"], check=True, capture_output=True)
        snap = collect_snapshot(repo)
        self.assertEqual(snap["status"], "unavailable")
        self.assertEqual(snap["staged_files"], 1)
        self.assertEqual(snap["checked_files"], 0)
        self.assertIn("1 file(s)", snap["unavailable_reason"] or "")

    def test_p2_corrupt_wal_and_shared_root_timeout_isolated(self) -> None:
        repo = self.root / "wal-corrupt-repo"
        _init_git_repo(repo)
        (repo / "ok.py").write_text("x = 1\n", encoding="utf-8")
        subprocess.run(["git", "-C", str(repo), "add", "ok.py"], check=True)
        db_path = repo / ".riglock" / "state.db"
        store = StateStore(db_path)
        claims._ensure_table(store)
        wal_path = db_path.with_name("state.db-wal")
        wal_path.write_bytes(b"\xde\xad\xbe\xef" + b"\x00" * 64)

        snap = collect_snapshot(repo, details=True)
        self.assertEqual(snap["status"], "pass")
        self.assertEqual(snap["coordination"]["source_status"], "error")

        with patch("riglock.tasks.claims._shared_repo_root", side_effect=subprocess.TimeoutExpired(["git"], 15)):
            snap_to = collect_snapshot(repo, details=True)
        self.assertEqual(snap_to["status"], "pass")
        self.assertEqual(snap_to["coordination"]["source_status"], "error")

    def test_cr11_selfupdate_auto_opt_out_zero_writes(self) -> None:
        from riglock.selfupdate import main as selfupdate_main

        iso_home = self.root / "iso-home"
        iso_home.mkdir()
        with patch.dict(
            os.environ,
            {"RIGLOCK_HOME": str(iso_home), "RIGLOCK_NO_AUTO_UPDATE": "1"},
            clear=False,
        ):
            rc = selfupdate_main(
                ["--current-version", "0.6.0", "--install-dir", str(self.root), "--method", "archive", "--mode", "auto"]
            )
        self.assertEqual(rc, 0)
        self.assertEqual(list(iso_home.iterdir()), [])

    def test_p2_protocol_offer_binding_and_semver_parity(self) -> None:
        from riglock.selfupdate import _is_stable_semver, _parse_semver_key
        from riglock.updater import is_newer_version, is_stable_semver, parse_semver_key, run_self_upgrade

        # Leading zeros rejected identically in both modules
        for bad in ("01.0.0", "0.06.0", "0.6.01", "0.6.1-01"):
            self.assertIsNone(parse_semver_key(bad), bad)
            self.assertIsNone(_parse_semver_key(bad), bad)
        self.assertFalse(is_stable_semver("0.06.0"))
        self.assertFalse(_is_stable_semver("0.06.0"))

        # Prerelease ordering parity
        ordered = ["0.6.1-alpha", "0.6.1-alpha.1", "0.6.1-alpha.beta", "0.6.1-beta", "0.6.1-beta.2", "0.6.1-beta.11", "0.6.1-rc.1", "0.6.1"]
        for i in range(len(ordered) - 1):
            a, b = ordered[i], ordered[i + 1]
            self.assertTrue(is_newer_version(b, a), f"{b} > {a}")
            self.assertTrue(_parse_semver_key(b) > _parse_semver_key(a), f"selfupdate {b} > {a}")  # type: ignore[operator]
        self.assertEqual(classify_update_tier("0.6.1-rc.1", "0.6.1"), "major")
        self.assertEqual(_classify_tier("0.6.1-rc.1", "0.6.1"), "major")

        # Protocol entry MUST enforce exact offer match even for patch-tier latest
        with patch("riglock.updater.load_journal", return_value={"major_offer": {"version": "0.6.1"}}), patch(
            "riglock.updater.check_for_update",
            return_value={"status": "ok", "latest": "0.6.2", "update_available": True},
        ), patch("riglock.updater.install_version") as mock_install:
            res = run_self_upgrade(
                current_version="0.6.0",
                from_protocol="riglock://upgrade",
                install_method="npm-global",
                package_root=self.root,
            )
            self.assertEqual(res["status"], "major_consent_required")
            mock_install.assert_not_called()

        # Non-JSON maybe_notify_update does not write journal when RIGLOCK_NO_AUTO_UPDATE=1
        journal_path = self.riglock_home / "updater_journal.json"
        orig_journal = json.dumps({"agent_notice": "riglock_updated: 0.5.0 -> 0.6.0"}).encode("utf-8")
        journal_path.write_bytes(orig_journal)
        with patch.dict(
            os.environ,
            {"CI": "", "GITHUB_ACTIONS": "", "PYTEST_CURRENT_TEST": "", "RIGLOCK_NO_AUTO_UPDATE": "1"},
        ):
            import io

            maybe_notify_update(interactive_tty=False, stream=io.StringIO())
        self.assertEqual(journal_path.read_bytes(), orig_journal)

    def test_audit_eb7e643_pack_schema_strictness(self) -> None:
        repo = self.root / "pack-schema-repo"
        _init_git_repo(repo)
        (repo / "a.py").write_text("def f(a=[]):\n    return a\n", encoding="utf-8")
        subprocess.run(["git", "-C", str(repo), "add", "a.py"], check=True)
        packs_file = repo / ".riglock" / "packs.json"
        packs_file.parent.mkdir(parents=True, exist_ok=True)

        # Valid enforced config catches PY_MUTABLE_DEFAULT_ARG
        packs_file.write_text('{"schema":"riglock-packs-v1","packs":{"python-pytest":"enforce"}}', encoding="utf-8")
        enforced_snap = collect_snapshot(repo)
        self.assertEqual(enforced_snap["status"], "fail")

        # Corrupted container or invalid mode on known pack MUST return unavailable (never pass)
        for bad_content in (
            '{"schema":"riglock-packs-v1","packs":[]}',
            '{"schema":"riglock-packs-v1","packs":{"python-pytest":"enforc"}}',
            '{"schema":"riglock-packs-v1","packs":{"python-pytest":123}}',
            '{"python-pytest":"enforc"}',
        ):
            packs_file.write_text(bad_content, encoding="utf-8")
            snap = collect_snapshot(repo)
            self.assertEqual(snap["status"], "unavailable", bad_content)
            self.assertEqual(exit_code_for_snapshot_status(snap["status"]), 2)

        # Valid empty configs and valid legacy flat config remain supported
        for ok_empty in ('{"schema":"riglock-packs-v1","packs":{}}', "{}"):
            packs_file.write_text(ok_empty, encoding="utf-8")
            snap = collect_snapshot(repo)
            self.assertEqual(snap["status"], "pass", ok_empty)
        packs_file.write_text('{"python-pytest":"enforce"}', encoding="utf-8")
        self.assertEqual(collect_snapshot(repo)["status"], "fail")

    def test_audit_eb7e643_riglock_dir_junction_escape_degrades_coordination(self) -> None:
        repo = self.root / "junction-repo"
        outside = self.root / "outside-db-dir"
        _init_git_repo(repo)
        outside.mkdir()
        (repo / "ok.py").write_text("x = 1\n", encoding="utf-8")
        subprocess.run(["git", "-C", str(repo), "add", "ok.py"], check=True)
        ext_db = outside / "state.db"
        with closing(sqlite3.connect(ext_db)) as conn:
            conn.execute("CREATE TABLE land_queue(status TEXT)")
            conn.execute("INSERT INTO land_queue VALUES ('queued')")
            conn.commit()

        riglock_link = repo / ".riglock"
        if sys.platform == "win32":
            subprocess.run(
                [
                    "powershell",
                    "-NoProfile",
                    "-Command",
                    f"New-Item -ItemType Junction -Path '{riglock_link}' -Target '{outside}' | Out-Null",
                ],
                check=True,
                capture_output=True,
            )
        else:
            riglock_link.symlink_to(outside, target_is_directory=True)
        try:
            snap = collect_snapshot(repo, details=True)
            self.assertEqual(snap["status"], "pass")
            self.assertEqual(snap["coordination"]["source_status"], "error")
            self.assertIsNone(snap["coordination"]["queued_land"])
        finally:
            if riglock_link.is_symlink():
                riglock_link.unlink()
            elif riglock_link.exists():
                riglock_link.rmdir()

    def test_audit_eb7e643_ascii_only_semver_digits(self) -> None:
        from riglock.selfupdate import _is_stable_semver, _parse_semver_key
        from riglock.updater import is_stable_semver, parse_semver_key

        for bad in ("0.6.1\u0662", "\u0661.0.0", "0.\u0666.0", "0.6.1-rc.\u0661", "0.6.1\uff12"):
            self.assertFalse(is_stable_semver(bad), bad)
            self.assertFalse(_is_stable_semver(bad), bad)
            self.assertIsNone(parse_semver_key(bad), bad)
            self.assertIsNone(_parse_semver_key(bad), bad)
            self.assertEqual(classify_update_tier("0.6.0", bad), "none", bad)
            self.assertEqual(_classify_tier("0.6.0", bad), "none", bad)

    def test_round2_cr4_mixed_pack_config_never_bypasses_enforcing_gates(self) -> None:
        from riglock.harnesses import git_gate, tree_index
        from riglock.policy import failure_packs

        repo = self.root / "mixed-packs-repo"
        _init_git_repo(repo)
        (repo / "a.py").write_text("def f(a=[]):\n    return a\n", encoding="utf-8")
        subprocess.run(["git", "-C", str(repo), "add", "a.py"], check=True)
        packs_file = repo / ".riglock" / "packs.json"
        packs_file.parent.mkdir(parents=True, exist_ok=True)
        packs_file.write_text(
            '{"schema":"riglock-packs-v1","packs":{"python-pytest":"enforce","ts-react":"enforc"}}',
            encoding="utf-8",
        )

        # Snapshot remains strict and returns unavailable on malformed entry
        snap = collect_snapshot(repo)
        self.assertEqual(snap["status"], "unavailable")
        self.assertEqual(exit_code_for_snapshot_status(snap["status"]), 2)

        # Non-snapshot enforcing callers preserve valid enforced packs
        self.assertEqual(failure_packs.enforced_pack_ids(repo), ("python-pytest",))
        raw_diff = subprocess.run(
            ["git", "-C", str(repo), *tree_index.DIFF_ARGS],
            capture_output=True, text=True, encoding="utf-8", check=True,
        ).stdout
        raw_meta, _, cached_diff = raw_diff.partition("\0\0")
        eval_res = git_gate.evaluate_staged_read_only(
            repo, raw_meta, cached_diff, {}, run_toolchain=False,
        )
        self.assertEqual(eval_res["pack_digest"], "unreadable")
        rules = {v["rule_id"] for v in eval_res["violations"]}
        self.assertIn("PY_MUTABLE_DEFAULT_ARG", rules)

    def test_round2_cr5_no_commit_wal_prevents_torn_read(self) -> None:
        import struct
        from riglock.storage.store import _wal_checksum, open_sqlite_zero_write

        db_path = self.root / "nocommit.db"
        with closing(sqlite3.connect(db_path)) as writer:
            writer.execute("PRAGMA journal_mode=WAL")
            writer.execute("CREATE TABLE items(val INT)")
            writer.execute("INSERT INTO items VALUES (1)")
            writer.commit()
            writer.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        db_raw = db_path.read_bytes()
        page_size = struct.unpack_from(">H", db_raw, 16)[0]
        if page_size == 1:
            page_size = 65536
        # Valid 32-byte big-endian WAL header with 0 committed frames
        header24 = struct.pack(">IIIIII", 0x377F0683, 3007000, page_size, 0, 1, 2)
        ck0, ck1 = _wal_checksum(header24, 0, 0, True)
        wal_path = db_path.with_name("nocommit.db-wal")
        wal_path.write_bytes(header24 + struct.pack(">II", ck0, ck1))

        if hasattr(sqlite3.Connection, "deserialize"):
            with open_sqlite_zero_write(db_path, allowed_root=self.root) as ro_conn:
                first_count = ro_conn.execute("SELECT COUNT(*) FROM items").fetchone()[0]
                # Mutate on-disk WAL/DB mid-read; in-memory deserialized snapshot stays consistent
                with closing(sqlite3.connect(db_path)) as writer:
                    writer.execute("INSERT INTO items VALUES (2)")
                    writer.commit()
                second_count = ro_conn.execute("SELECT COUNT(*) FROM items").fetchone()[0]
            self.assertEqual(first_count, 1)
            self.assertEqual(second_count, 1)

        # Also verify Python 3.10 fallback (no deserialize) detects concurrent change post-yield
        with closing(sqlite3.connect(db_path)) as writer:
            writer.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        wal_path.write_bytes(header24 + struct.pack(">II", ck0, ck1))
        real_connect = sqlite3.connect

        class _NoDeserializeConn:
            def __init__(self, inner: sqlite3.Connection) -> None:
                self._inner = inner

            @property
            def row_factory(self) -> object:
                return self._inner.row_factory

            @row_factory.setter
            def row_factory(self, value: Any) -> None:
                self._inner.row_factory = value

            def execute(self, *args: Any, **kwargs: Any) -> sqlite3.Cursor:
                return self._inner.execute(*args, **kwargs)

            def close(self) -> None:
                self._inner.close()

        def fake_connect(*args: Any, **kwargs: Any) -> Any:
            conn = real_connect(*args, **kwargs)
            if args and args[0] == ":memory:":
                return _NoDeserializeConn(conn)
            return conn

        with self.assertRaises(sqlite3.DatabaseError):
            with patch("riglock.storage.store.sqlite3.connect", side_effect=fake_connect):
                with open_sqlite_zero_write(db_path, allowed_root=self.root) as ro_conn:
                    ro_conn.execute("SELECT COUNT(*) FROM items").fetchone()
                    with closing(real_connect(db_path)) as writer:
                        writer.execute("INSERT INTO items VALUES (3)")
                        writer.commit()

    def test_round2_cr6_toplevel_preserves_trailing_space_on_rstrip(self) -> None:
        from riglock.tasks import gate_snapshot

        repo = self.root / "rstrip-repo"
        _init_git_repo(repo)
        fake_proc = subprocess.CompletedProcess(
            args=["git", "rev-parse", "--show-toplevel"],
            returncode=0,
            stdout=f"{repo} \n",
            stderr="",
        )
        seen_paths: list[object] = []
        real_path = Path

        def recording_path(p: object) -> Path:
            seen_paths.append(p)
            return real_path(str(p))

        with patch.object(gate_snapshot, "_git_readonly", return_value=fake_proc), patch.object(
            gate_snapshot, "Path", side_effect=recording_path
        ):
            _head, _unborn, err = gate_snapshot._read_head_state(repo)
        self.assertIn(f"{repo} ", seen_paths)
        if os.name != "nt":
            self.assertIsNotNone(err)
            self.assertIn("not the git repository root", err or "")

    def test_round3_unscannable_pack_file_is_unavailable_not_pass(self) -> None:
        repo = self.root / "unscannable-pack-repo"
        _init_git_repo(repo)
        policy = repo / ".project" / "RISK_POLICY.json"
        policy.parent.mkdir(parents=True, exist_ok=True)
        policy.write_text('{"comment_noise": false}', encoding="utf-8")
        packs_file = repo / ".riglock" / "packs.json"
        packs_file.parent.mkdir(parents=True, exist_ok=True)
        packs_file.write_text('{"schema":"riglock-packs-v1","packs":{"ts-react":"enforce"}}', encoding="utf-8")
        subprocess.run(["git", "-C", str(repo), "add", ".project/RISK_POLICY.json"], check=True)
        subprocess.run(["git", "-C", str(repo), "commit", "-m", "policy"], check=True, capture_output=True)

        # Oversized (>512 KiB) pack-only staged file must produce checked_files=0 -> unavailable
        ui = repo / "ui.tsx"
        ui.write_text("export const x = <div dangerouslySetInnerHTML={{__html: s}} />;\n" + (" " * (512 * 1024 + 64)), encoding="utf-8")
        subprocess.run(["git", "-C", str(repo), "add", "ui.tsx"], check=True)
        big_snap = collect_snapshot(repo)
        self.assertEqual(big_snap["status"], "unavailable")
        self.assertEqual(big_snap["checked_files"], 0)
        self.assertEqual(exit_code_for_snapshot_status(big_snap["status"]), 2)

        # CRLF raw staged blob >512 KiB (532,000 bytes -> 456,000 after CRLF->LF) must stay skipped
        subprocess.run(["git", "-C", str(repo), "config", "core.autocrlf", "false"], check=True)
        (repo / ".gitattributes").write_text("ui.tsx -text\n", encoding="utf-8")
        subprocess.run(["git", "-C", str(repo), "add", ".gitattributes"], check=True)
        subprocess.run(["git", "-C", str(repo), "commit", "-m", "gitattributes"], check=True, capture_output=True)
        ui.write_bytes(b"// hi\r\n" * 76000)
        subprocess.run(["git", "-C", str(repo), "add", "ui.tsx"], check=True)
        raw_sz = int(
            subprocess.run(
                ["git", "-C", str(repo), "cat-file", "-s", ":ui.tsx"],
                capture_output=True, text=True, check=True,
            ).stdout.strip()
        )
        self.assertEqual(raw_sz, 532000)
        crlf_snap = collect_snapshot(repo)
        self.assertEqual(crlf_snap["status"], "unavailable")
        self.assertEqual(crlf_snap["checked_files"], 0)
        self.assertEqual(exit_code_for_snapshot_status(crlf_snap["status"]), 2)

        # Exactly 512 KiB (524,288 bytes) ASCII blob remains scannable -> pass
        ui.write_bytes(b"a" * (512 * 1024))
        subprocess.run(["git", "-C", str(repo), "add", "ui.tsx"], check=True)
        exact_snap = collect_snapshot(repo)
        self.assertEqual(exact_snap["status"], "pass")
        self.assertEqual(exact_snap["checked_files"], 1)

        # NUL-containing pack-only staged file must also produce checked_files=0 -> unavailable
        ui.write_bytes(b"export const x = 1;\x00\n")
        subprocess.run(["git", "-C", str(repo), "add", "ui.tsx"], check=True)
        nul_snap = collect_snapshot(repo)
        self.assertEqual(nul_snap["status"], "unavailable")
        self.assertEqual(nul_snap["checked_files"], 0)

        # Mixed staged files: only the scannable pack file is counted as checked
        small = repo / "small.tsx"
        small.write_text("export const ok = 1;\n", encoding="utf-8")
        subprocess.run(["git", "-C", str(repo), "add", "small.tsx"], check=True)
        mixed_snap = collect_snapshot(repo)
        self.assertEqual(mixed_snap["status"], "pass")
        self.assertEqual(mixed_snap["staged_files"], 2)
        self.assertEqual(mixed_snap["checked_files"], 1)

    def test_round4_chmod_only_not_counted_as_checked(self) -> None:
        repo = self.root / "chmod-repo"
        _init_git_repo(repo)
        (repo / "tests").mkdir()
        (repo / "tests" / "fixture.txt").write_text("hello\n", encoding="utf-8")
        (repo / ".pytest.ini").write_text("[pytest]\naddopts = -q\n", encoding="utf-8")
        (repo / "plain.txt").write_text("plain\n", encoding="utf-8")
        (repo / "tests" / "drop.test.ts").write_text("expect(1).toBe(1);\nexpect(2).toBe(2);\n", encoding="utf-8")
        subprocess.run(
            ["git", "-C", str(repo), "add", "tests/fixture.txt", ".pytest.ini", "plain.txt", "tests/drop.test.ts"],
            check=True,
        )
        subprocess.run(["git", "-C", str(repo), "commit", "-m", "fixtures"], check=True, capture_output=True)

        # Metadata-only mode changes (no diff hunks) must NOT be counted as checked
        for rel in ("tests/fixture.txt", ".pytest.ini", "plain.txt"):
            subprocess.run(["git", "-C", str(repo), "update-index", "--chmod=+x", rel], check=True)
            snap = collect_snapshot(repo)
            self.assertEqual(snap["status"], "unavailable", rel)
            self.assertEqual(snap["checked_files"], 0, rel)
            self.assertEqual(exit_code_for_snapshot_status(snap["status"]), 2, rel)
            subprocess.run(["git", "-C", str(repo), "update-index", "--chmod=-x", rel], check=True)

        # Deletion-only assertion removal in a non-.py test file MUST still be checked and fail
        (repo / "tests" / "drop.test.ts").write_text("expect(1).toBe(1);\n", encoding="utf-8")
        subprocess.run(["git", "-C", str(repo), "add", "tests/drop.test.ts"], check=True)
        drop_snap = collect_snapshot(repo)
        self.assertEqual(drop_snap["status"], "fail")
        self.assertEqual(drop_snap["checked_files"], 1)
        self.assertEqual(drop_snap["violations"][0]["rule"], "anti_gaming_assertion_drop")


if __name__ == "__main__":
    unittest.main()
