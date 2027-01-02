"""Validation tests for the slimmed v2 plugins/orca-riglock plugin."""

from __future__ import annotations

import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from typing import Any

from riglock.storage.store import StateStore
from riglock.tasks import claims, lander
from riglock.tasks.ledger import repo_state_dir

REPO_ROOT = Path(__file__).resolve().parent.parent
PLUGIN_DIR = REPO_ROOT / "plugins" / "orca-riglock"
TSC_JS = REPO_ROOT / "node_modules" / "typescript" / "bin" / "tsc"


def _load_json(path: Path) -> dict[str, Any]:
    raw = json.loads(path.read_text(encoding="utf-8"))
    assert isinstance(raw, dict)
    return raw


def _run_build(env: dict[str, str]) -> None:
    node = shutil.which("node")
    assert node is not None
    proc = subprocess.run(
        [node, str(TSC_JS), "-p", str(PLUGIN_DIR / "tsconfig.json")],
        cwd=str(REPO_ROOT),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=60,
        check=False,
        env=env,
    )
    if proc.returncode != 0:
        raise AssertionError(f"tsc build failed:\n{proc.stdout}\n{proc.stderr}")


class OrcaRigLockPluginTests(unittest.TestCase):
    def test_manifest_and_slim_contract(self) -> None:
        manifest_path = PLUGIN_DIR / "orca-plugin.json"
        self.assertTrue(manifest_path.is_file(), "orca-plugin.json must exist")
        self.assertFalse((PLUGIN_DIR / "src" / "index.ts").exists(), "legacy index.ts must be deleted")
        self.assertFalse((PLUGIN_DIR / "src" / "stateReader.ts").exists(), "legacy stateReader.ts must be deleted")
        self.assertFalse((PLUGIN_DIR / "src" / "cards.ts").exists(), "legacy cards.ts must be deleted")
        self.assertFalse((PLUGIN_DIR / "src" / "hooks.ts").exists(), "legacy hooks.ts must be deleted")

        manifest = _load_json(manifest_path)
        pkg_json = _load_json(PLUGIN_DIR / "package.json")

        self.assertEqual(manifest["manifestVersion"], 2)
        self.assertEqual(manifest["id"], "riglock")
        self.assertEqual(pkg_json["name"], "riglock")
        self.assertTrue((PLUGIN_DIR / "src" / "pluginSync.ts").is_file(), "pluginSync.ts must exist")
        self.assertEqual(manifest["execution"], "trusted-worker")
        self.assertEqual(manifest["main"], "src/worker.ts")
        self.assertEqual(manifest["engines"]["orca"], ">=1.4.248")

        caps = {c["kind"] for c in manifest["capabilities"]}
        self.assertEqual(
            caps,
            {"workspace:read", "workspace:write", "agent:read", "notifications:show", "settings:own"},
        )
        self.assertNotIn("hooks", manifest["contributes"])
        self.assertEqual(pkg_json.get("dependencies", {}), {})
        self.assertEqual(pkg_json.get("devDependencies", {}), {})
        self.assertNotIn("main", pkg_json)
        self.assertNotIn("exports", pkg_json)

        contributes = manifest["contributes"]
        self.assertEqual(len(contributes["statusBarItems"]), 1)
        self.assertEqual(len(contributes["panels"]), 1)
        self.assertEqual(contributes["panels"][0]["ui"], "components")
        self.assertEqual(len(contributes["commands"]), 1)
        self.assertEqual(contributes["commands"][0]["id"], "refresh")

        settings = {s["key"]: s for s in contributes["settings"]}
        self.assertEqual(settings["autoUpdateMode"]["type"], "string")
        self.assertEqual(settings["autoUpdateMode"]["enum"], ["patch", "all", "off"])
        self.assertEqual(settings["autoUpdateMode"]["default"], "patch")
        self.assertEqual(settings["autoSyncPlugin"]["type"], "boolean")
        self.assertIs(settings["autoSyncPlugin"]["default"], True)
        self.assertIn("SHA-256", manifest["description"])
        self.assertIn("RIGLOCK_NO_AUTO_UPDATE=1", manifest["description"])
        self.assertIn("RIGLOCK_NO_AUTO_BOOTSTRAP=1", manifest["description"])

        orca = shutil.which("orca")
        if orca:
            env = os.environ.copy()
            env["NO_COLOR"] = "1"
            for subcmd in ("validate", "check"):
                proc = subprocess.run(
                    [orca, "plugin", subcmd, str(PLUGIN_DIR), "--json"],
                    cwd=str(REPO_ROOT),
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    timeout=60,
                    check=False,
                    env=env,
                )
                self.assertEqual(
                    proc.returncode,
                    0,
                    f"orca plugin {subcmd} failed:\n{proc.stdout}\n{proc.stderr}",
                )
                payload = json.loads(proc.stdout)
                self.assertTrue(payload.get("ok"))
                self.assertTrue(payload["result"]["valid"])
                self.assertEqual(payload["result"]["errors"], [])
                if subcmd == "check":
                    for panel_res in payload["result"]["panels"]:
                        self.assertEqual(panel_res["issues"], [])
                        self.assertEqual(panel_res["warnings"], [])

    def test_live_snapshot_cli_runner_is_strictly_read_only(self) -> None:
        node = shutil.which("node")
        if not node or not TSC_JS.is_file():
            self.skipTest("node or local TypeScript compiler unavailable")
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp) / "staged-repo"
            state_root = Path(tmp) / "state-root"
            repo.mkdir()
            state_root.mkdir()
            subprocess.run(["git", "init", str(repo)], check=True, capture_output=True)
            subprocess.run(["git", "-C", str(repo), "config", "user.email", "t@example.com"], check=True)
            subprocess.run(["git", "-C", str(repo), "config", "user.name", "Test"], check=True)
            (repo / "ok.py").write_text("x = 1\n", encoding="utf-8")
            subprocess.run(["git", "-C", str(repo), "add", "ok.py"], check=True)

            env = os.environ.copy()
            env["NO_COLOR"] = "1"
            env["RIGLOCK_TASK_STATE_ROOT"] = str(state_root)
            env["PYTHONPATH"] = str(REPO_ROOT)
            _run_build(env)

            js = (
                "import { runSnapshotCli } from './dist/cliRunner.js';"
                f"const res = await runSnapshotCli({json.dumps(str(repo))}, {{"
                f"  cliCommand: {json.dumps(sys.executable)},"
                "  cliPrefixArgs: ['-B', '-m', 'riglock'],"
                "  details: true,"
                "  timeoutMs: 15000,"
                "});"
                "console.log(JSON.stringify(res));"
            )
            proc = subprocess.run(
                [node, "--input-type=module", "-e", js],
                cwd=str(PLUGIN_DIR),
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=30,
                check=False,
                env=env,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            out = json.loads(proc.stdout.strip())
            self.assertEqual(out["snapshot"]["status"], "pass", out.get("error"))
            self.assertEqual(out["snapshot"]["checked_files"], 1)
            self.assertEqual(out["snapshot"]["coordination"]["source_status"], "missing")
            self.assertEqual(out["snapshot"]["ledger"]["source_status"], "missing")
            self.assertEqual(list(state_root.rglob("*")), [])
            self.assertFalse((repo / ".riglock" / "state.db").exists())

    def test_existing_state_wal_and_unverified_ledger_read_only(self) -> None:
        node = shutil.which("node")
        if not node or not TSC_JS.is_file():
            self.skipTest("node or local TypeScript compiler unavailable")
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp) / "repo"
            repo.mkdir()
            root = Path(tmp) / "state"
            subprocess.run(["git", "init", str(repo)], check=True, capture_output=True)
            env = dict(os.environ, PYTHONPATH=str(REPO_ROOT), RIGLOCK_TASK_STATE_ROOT=str(root))
            _run_build(env)

            db = repo / ".riglock" / "state.db"
            store = StateStore(db)
            claims._ensure_table(store)
            lander._ensure_table(store)
            directory = repo_state_dir(repo, root) / "checks"
            directory.mkdir(parents=True)
            (directory / "events.lock").touch()

            js = (
                "import { runSnapshotCli } from './dist/cliRunner.js';"
                f"const res = await runSnapshotCli({json.dumps(str(repo))}, {{"
                f"  cliCommand: {json.dumps(sys.executable)},"
                "  cliPrefixArgs: ['-B', '-m', 'riglock'],"
                "  details: true,"
                "  timeoutMs: 15000,"
                "});"
                "console.log(JSON.stringify({ snapshot: res.snapshot, error: res.error }));"
            )
            before = db.read_bytes()
            output = subprocess.check_output(
                [node, "--input-type=module", "-e", js], cwd=PLUGIN_DIR, env=env, timeout=30
            )
            out = json.loads(output)
            snap = out["snapshot"]
            self.assertEqual(snap["status"], "idle", out.get("error"))
            self.assertEqual(snap["coordination"]["source_status"], "empty")
            self.assertEqual(snap["ledger"]["source_status"], "unverified")
            self.assertIs(snap["ledger"]["ledger_verified"], False)
            self.assertEqual(list(directory.iterdir()), [directory / "events.lock"])
            self.assertEqual(list(db.parent.iterdir()), [db])
            self.assertEqual(db.read_bytes(), before)

    def test_active_wal_is_visible_without_modifying_sidecars(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            db = Path(tmp) / "state.db"
            claims._ensure_table(StateStore(db))
            with closing(sqlite3.connect(db)) as writer:
                writer.execute("INSERT INTO scope_claims VALUES ('a','test','1','[]',0,99,'active')")
                writer.commit()
                before = {p: p.read_bytes() for p in db.parent.iterdir()}
                self.assertIn(db.with_name("state.db-wal"), before)
                rows = claims.list_claims(tmp, db_path=db, now=1)
                self.assertEqual([row["claim_id"] for row in rows], ["a"])
                self.assertEqual({p: p.read_bytes() for p in db.parent.iterdir()}, before)

    def test_typescript_strict_typecheck_and_node_tests(self) -> None:
        node = shutil.which("node")
        if not node or not TSC_JS.is_file():
            self.skipTest("node or local TypeScript compiler unavailable")

        env = os.environ.copy()
        env["NO_COLOR"] = "1"

        for cfg in ("tsconfig.json", "tsconfig.test.json"):
            proc = subprocess.run(
                [node, str(TSC_JS), "-p", str(PLUGIN_DIR / cfg), "--noEmit"],
                cwd=str(REPO_ROOT),
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=60,
                check=False,
                env=env,
            )
            self.assertEqual(
                proc.returncode,
                0,
                f"tsc --noEmit failed for {cfg}:\n{proc.stdout}\n{proc.stderr}",
            )

        build_proc = subprocess.run(
            [node, str(TSC_JS), "-p", str(PLUGIN_DIR / "tsconfig.test.json")],
            cwd=str(REPO_ROOT),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=60,
            check=False,
            env=env,
        )
        self.assertEqual(
            build_proc.returncode,
            0,
            f"tsc build failed:\n{build_proc.stdout}\n{build_proc.stderr}",
        )

        test_file = PLUGIN_DIR / "dist" / "test-build" / "test" / "plugin.test.js"
        test_proc = subprocess.run(
            [node, "--test", str(test_file)],
            cwd=str(PLUGIN_DIR),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=60,
            check=False,
            env=env,
        )
        self.assertEqual(
            test_proc.returncode,
            0,
            f"node --test failed:\n{test_proc.stdout}\n{test_proc.stderr}",
        )


if __name__ == "__main__":
    unittest.main()
