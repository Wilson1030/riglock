"""Parity tests ensuring the Node CLI wrapper forwards all public Python CLI subcommands."""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from riglock import dispatch
from riglock.cli import build_parser
from riglock.detect import API_KEY_ENV_VARS, DETECTED_API_KEYS_ENV, NODE_HANDOFF_ENV
from riglock.policy.authorization import verify_authorization_ticket

REPO_ROOT = Path(__file__).resolve().parents[1]
NODE_INDEX_TS = REPO_ROOT / "src" / "index.ts"
BIN_RIGLOCK_JS = REPO_ROOT / "bin" / "riglock.js"
DIST_INDEX_JS = REPO_ROOT / "dist" / "index.js"
DIST_PYTHON_JS = REPO_ROOT / "dist" / "python.js"

# Internal Python-only subcommands invoked programmatically by src/wizard.ts.
INTENTIONAL_NODE_EXCLUSIONS = frozenset({"defaults", "apply"})
# Native Node CLI wizard commands implemented in src/index.ts.
NODE_NATIVE_COMMANDS = frozenset({"init", "reconfigure"})


def _extract_python_subcommands() -> set[str]:
    parser = build_parser()
    commands: set[str] = set()
    for action in parser._actions:  # noqa: SLF001
        if isinstance(action, argparse._SubParsersAction):  # noqa: SLF001
            commands.update(action.choices.keys())
    return commands


def _extract_ts_set(source: str, const_name: str) -> set[str]:
    match = re.search(
        rf"const\s+{re.escape(const_name)}\s*=\s*new\s+Set\(\[(.*?)\]\);",
        source,
        re.DOTALL,
    )
    if not match:
        raise AssertionError(f"Could not find {const_name} Set definition in {NODE_INDEX_TS}")
    return set(re.findall(r'"([a-z0-9-]+)"', match.group(1)))


def _init_temp_git_repo(repo: Path) -> None:
    def _git(*args: str) -> None:
        proc = subprocess.run(
            ["git", *args],
            cwd=str(repo),
            capture_output=True,
            text=True,
            encoding="utf-8",
            check=False,
        )
        if proc.returncode != 0:
            raise AssertionError(f"git {' '.join(args)} failed: {proc.stderr}")

    _git("init")
    _git("config", "user.email", "riglock-test@example.com")
    _git("config", "user.name", "RigLock Test")
    (repo / "src").mkdir(parents=True, exist_ok=True)
    (repo / "src" / "app.py").write_text("VALUE = 1\n", encoding="utf-8")
    _git("add", "src/app.py")
    _git("commit", "--no-gpg-sign", "-m", "initial")


def _clean_detect_env() -> dict[str, str]:
    strip = {name.upper() for name in (*API_KEY_ENV_VARS, DETECTED_API_KEYS_ENV, NODE_HANDOFF_ENV)}
    return {k: v for k, v in os.environ.items() if k.upper() not in strip}


def _run_detect_json(cmd: list[str], env: dict[str, str]) -> tuple[subprocess.CompletedProcess[str], dict[str, object]]:
    proc = subprocess.run(
        cmd,
        cwd=str(REPO_ROOT),
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=False,
    )
    if proc.returncode != 0:
        raise AssertionError(f"{cmd} failed ({proc.returncode}): {proc.stderr}")
    return proc, json.loads(proc.stdout)


class TestNodeCliParity(unittest.TestCase):
    def _require_node_dist(self) -> str:
        node_bin = shutil.which("node")
        if not node_bin or not DIST_INDEX_JS.is_file():
            self.skipTest("Node or dist/index.js not built")
        return node_bin

    def test_node_cli_covers_all_python_subcommands(self) -> None:
        source = NODE_INDEX_TS.read_text(encoding="utf-8")
        terminal = _extract_ts_set(source, "TERMINAL_COMMANDS")
        forwarded = _extract_ts_set(source, "PYTHON_FORWARD_COMMANDS")

        py_commands = _extract_python_subcommands()
        covered = terminal | forwarded | NODE_NATIVE_COMMANDS | INTENTIONAL_NODE_EXCLUSIONS

        missing = sorted(py_commands - covered)
        stale = sorted((terminal | forwarded) - py_commands)
        self.assertEqual(missing, [], f"Python CLI subcommands missing from src/index.ts: {missing}")
        self.assertEqual(stale, [], f"Node CLI forwards unknown Python subcommands: {stale}")

    def test_python_cli_pack_help(self) -> None:
        proc = subprocess.run(
            [sys.executable, "-B", "-m", "riglock", "pack", "--help"],
            cwd=str(REPO_ROOT),
            capture_output=True,
            text=True,
            encoding="utf-8",
            check=False,
        )
        self.assertEqual(proc.returncode, 0, f"python -m riglock pack --help failed: {proc.stderr}")
        first_line = proc.stdout.splitlines()[0] if proc.stdout.splitlines() else ""
        self.assertTrue(
            first_line.startswith("usage: riglock pack"),
            f"Unexpected pack --help header: {first_line!r}",
        )

    def test_node_cli_v050_subcommands_execute(self) -> None:
        node_bin = self._require_node_dist()

        pack_proc = subprocess.run(
            [node_bin, str(BIN_RIGLOCK_JS), "pack", "list"],
            cwd=str(REPO_ROOT),
            capture_output=True,
            text=True,
            encoding="utf-8",
            check=False,
        )
        self.assertEqual(pack_proc.returncode, 0, pack_proc.stderr)
        self.assertTrue(pack_proc.stdout.strip(), "Expected non-empty output from `riglock pack list`")

        for cmd in ("pack", "hotspots", "policy", "detect"):
            proc = subprocess.run(
                [node_bin, str(BIN_RIGLOCK_JS), cmd, "--help"],
                cwd=str(REPO_ROOT),
                capture_output=True,
                text=True,
                encoding="utf-8",
                check=False,
            )
            self.assertEqual(proc.returncode, 0, f"{cmd} --help failed: {proc.stderr}")
            first_line = proc.stdout.splitlines()[0] if proc.stdout.splitlines() else ""
            self.assertTrue(
                first_line.startswith(f"usage: riglock {cmd}"),
                f"Unexpected {cmd} --help header: {first_line!r}",
            )

    def test_node_cli_snapshot_ignores_workspace_riglock_shadow(self) -> None:
        node_bin = self._require_node_dist()
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp) / "untrusted"
            repo.mkdir()
            _init_temp_git_repo(repo)
            shadow = repo / "riglock"
            shadow.mkdir()
            (shadow / "__init__.py").write_text("raise RuntimeError('SHADOWED_FROM_CWD')\n", encoding="utf-8")
            (shadow / "__main__.py").write_text("raise RuntimeError('SHADOWED_FROM_CWD')\n", encoding="utf-8")
            proc = subprocess.run(
                [node_bin, str(BIN_RIGLOCK_JS), "snapshot", "--repo", ".", "--json"],
                cwd=str(repo),
                capture_output=True,
                text=True,
                encoding="utf-8",
                check=False,
            )
            self.assertEqual(proc.returncode, 0, f"stderr={proc.stderr}\nstdout={proc.stdout}")
            payload = json.loads(proc.stdout)
            self.assertEqual(payload["status"], "idle")
            self.assertEqual(Path(payload["repo_root"]).resolve(), repo.resolve())

    def test_node_cli_trusted_cwd_flag_prefixes_missing_value_tilde_and_env_paths(self) -> None:
        node_bin = self._require_node_dist()
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            caller = base / "caller"
            target = base / "target"
            caller.mkdir()
            target.mkdir()
            _init_temp_git_repo(caller)
            _init_temp_git_repo(target)

            # CR #7: --rep prefix selects target, not caller cwd
            proc_rep = subprocess.run(
                [node_bin, str(BIN_RIGLOCK_JS), "snapshot", "--rep", str(target), "--json"],
                cwd=str(caller),
                capture_output=True, text=True, encoding="utf-8", check=False,
            )
            self.assertEqual(proc_rep.returncode, 0, proc_rep.stderr)
            self.assertEqual(Path(json.loads(proc_rep.stdout)["repo_root"]).resolve(), target.resolve())

            # Empty --repo= targets caller cwd, never PACKAGE_ROOT
            proc_empty = subprocess.run(
                [node_bin, str(BIN_RIGLOCK_JS), "snapshot", "--repo=", "--json"],
                cwd=str(caller),
                capture_output=True, text=True, encoding="utf-8", check=False,
            )
            self.assertEqual(proc_empty.returncode, 0, proc_empty.stderr)
            self.assertEqual(Path(json.loads(proc_empty.stdout)["repo_root"]).resolve(), caller.resolve())

            # Astra: stats --html --json MUST fail missing value and NOT create a file named --json
            proc_missing = subprocess.run(
                [node_bin, str(BIN_RIGLOCK_JS), "stats", "--html", "--json"],
                cwd=str(caller),
                capture_output=True, text=True, encoding="utf-8", check=False,
            )
            self.assertNotEqual(proc_missing.returncode, 0)
            self.assertFalse((caller / "--json").exists())

            # Astra: stats --ht=out.html writes to caller cwd, not PACKAGE_ROOT
            proc_ht = subprocess.run(
                [node_bin, str(BIN_RIGLOCK_JS), "stats", "--ht=out.html", "--json"],
                cwd=str(caller),
                capture_output=True, text=True, encoding="utf-8", check=False,
            )
            self.assertEqual(proc_ht.returncode, 0, proc_ht.stderr)
            self.assertTrue((caller / "out.html").is_file())
            self.assertFalse((REPO_ROOT / "out.html").exists())

            # Tilde expansion must NOT be anchored to caller cwd
            proc_tilde = subprocess.run(
                [node_bin, str(BIN_RIGLOCK_JS), "snapshot", "--repo", "~/riglock-nonexistent-tilde-xyz", "--json"],
                cwd=str(caller),
                capture_output=True, text=True, encoding="utf-8", check=False,
            )
            self.assertEqual(proc_tilde.returncode, 2)
            reported_root = json.loads(proc_tilde.stdout)["repo_root"]
            self.assertNotIn(str(caller), reported_root)

            # CR #8: relative RIGLOCK_TASK_STATE_ROOT and PED_TASK_STATE_ROOT resolve against caller cwd
            from unittest.mock import patch
            from riglock import events

            rel_state = base / "rel-ledger"
            env_rel = dict(os.environ)
            env_rel.pop("RIGLOCK_TASK_STATE_ROOT", None)
            env_rel["PED_TASK_STATE_ROOT"] = "../rel-ledger"
            with patch.dict(os.environ, {"RIGLOCK_TASK_STATE_ROOT": str(rel_state)}, clear=False):
                events.record(caller, "chg1", True, 5.0, [])
            proc_env = subprocess.run(
                [node_bin, str(BIN_RIGLOCK_JS), "snapshot", "--details", "--json"],
                cwd=str(caller),
                env=env_rel,
                capture_output=True, text=True, encoding="utf-8", check=False,
            )
            self.assertEqual(proc_env.returncode, 0, proc_env.stderr)
            ledger_info = json.loads(proc_env.stdout)["ledger"]
            self.assertEqual(ledger_info["source_status"], "ok")
            self.assertEqual(ledger_info["event_count"], 1)

            # Audit 96c2246 #1: stats literal ~ paths resolve against caller cwd, never PACKAGE_ROOT
            proc_stats_tilde = subprocess.run(
                [node_bin, str(BIN_RIGLOCK_JS), "stats", "--rep", "~/target", "--ht", "~/report.html", "--lo", "logs", "--json"],
                cwd=str(caller),
                capture_output=True, text=True, encoding="utf-8", check=False,
            )
            self.assertEqual(proc_stats_tilde.returncode, 0, proc_stats_tilde.stderr)
            self.assertEqual(
                Path(json.loads(proc_stats_tilde.stdout)["repo_path"]).resolve(),
                (caller / "~" / "target").resolve(),
            )
            self.assertTrue((caller / "~" / "report.html").is_file())
            self.assertFalse((REPO_ROOT / "~").exists())

            # Audit 96c2246 #2: negative-number path values like -1 resolve against caller cwd
            proc_stats_neg = subprocess.run(
                [node_bin, str(BIN_RIGLOCK_JS), "stats", "--html", "-1", "--lo", "logs", "--json"],
                cwd=str(caller),
                capture_output=True, text=True, encoding="utf-8", check=False,
            )
            self.assertEqual(proc_stats_neg.returncode, 0, proc_stats_neg.stderr)
            self.assertTrue((caller / "-1").is_file())
            self.assertFalse((REPO_ROOT / "-1").exists())

            proc_snap_neg = subprocess.run(
                [node_bin, str(BIN_RIGLOCK_JS), "snapshot", "--rep", "-1", "--json"],
                cwd=str(caller),
                capture_output=True, text=True, encoding="utf-8", check=False,
            )
            self.assertEqual(proc_snap_neg.returncode, 2)
            self.assertEqual(
                Path(json.loads(proc_snap_neg.stdout)["repo_root"]).resolve(),
                (caller / "-1").resolve(),
            )

            # Audit bae2b26: exact CPython argparse._negative_number_matcher parity
            proc_stats_fw = subprocess.run(
                [node_bin, str(BIN_RIGLOCK_JS), "stats", "--html", "-\uff11", "--lo", "logs", "--json"],
                cwd=str(caller),
                capture_output=True, text=True, encoding="utf-8", check=False,
            )
            self.assertEqual(proc_stats_fw.returncode, 0, proc_stats_fw.stderr)
            self.assertTrue((caller / "-\uff11").is_file())
            self.assertFalse((REPO_ROOT / "-\uff11").exists())

            proc_stats_dot = subprocess.run(
                [node_bin, str(BIN_RIGLOCK_JS), "stats", "--html", "-2.", "--json"],
                cwd=str(caller),
                capture_output=True, text=True, encoding="utf-8", check=False,
            )
            self.assertNotEqual(proc_stats_dot.returncode, 0)
            self.assertFalse((caller / "-2.").exists())
            self.assertFalse((REPO_ROOT / "-2.").exists())

            # Audit Round 3 #3: dash-prefixed tokens containing a space are operands per CPython argparse
            proc_stats_dash_space = subprocess.run(
                [node_bin, str(BIN_RIGLOCK_JS), "stats", "--html", "-draft report.html", "--lo", "logs", "--json"],
                cwd=str(caller),
                capture_output=True, text=True, encoding="utf-8", check=False,
            )
            self.assertEqual(proc_stats_dash_space.returncode, 0, proc_stats_dash_space.stderr)
            self.assertTrue((caller / "-draft report.html").is_file())
            self.assertFalse((REPO_ROOT / "-draft report.html").exists())

            proc_snap_dash_space = subprocess.run(
                [node_bin, str(BIN_RIGLOCK_JS), "snapshot", "--repo", "-draft repo", "--json"],
                cwd=str(caller),
                capture_output=True, text=True, encoding="utf-8", check=False,
            )
            self.assertEqual(proc_snap_dash_space.returncode, 2)
            self.assertEqual(
                Path(json.loads(proc_snap_dash_space.stdout)["repo_root"]).resolve(),
                (caller / "-draft repo").resolve(),
            )

    def test_node_cli_policy_authorize_preserves_hmac_key_file(self) -> None:
        node_bin = self._require_node_dist()
        with tempfile.TemporaryDirectory() as repo_tmp, tempfile.TemporaryDirectory() as key_tmp:
            repo = Path(repo_tmp)
            _init_temp_git_repo(repo)
            custom_key = Path(key_tmp) / "custom_hmac.key"
            other_key = Path(key_tmp) / "other_hmac.key"
            dispatch.ensure_hmac_key(custom_key)
            dispatch.ensure_hmac_key(other_key)

            env = dict(os.environ)
            env["RIGLOCK_HMAC_KEY_FILE"] = str(custom_key)
            proc = subprocess.run(
                [
                    node_bin,
                    str(BIN_RIGLOCK_JS),
                    "policy",
                    "authorize",
                    "--edit",
                    "--paths",
                    "src/app.py",
                    "--repo",
                    str(repo),
                    "--json",
                ],
                cwd=str(REPO_ROOT),
                env=env,
                capture_output=True,
                text=True,
                encoding="utf-8",
                check=False,
            )
            self.assertEqual(proc.returncode, 0, f"policy authorize failed: {proc.stderr}\n{proc.stdout}")

            ok, reason = verify_authorization_ticket(
                repo, ["src/app.py"], scope="policy_edit", key_file=custom_key, consume=False
            )
            self.assertTrue(ok, f"Ticket failed verification against RIGLOCK_HMAC_KEY_FILE: {reason}")
            wrong_ok, _ = verify_authorization_ticket(
                repo, ["src/app.py"], scope="policy_edit", key_file=other_key, consume=False
            )
            self.assertFalse(wrong_ok, "Ticket should not verify against an unrelated HMAC key")

    def test_node_cli_detect_api_key_presence_without_secret_leak(self) -> None:
        node_bin = self._require_node_dist()
        node_cmd = [node_bin, str(BIN_RIGLOCK_JS), "detect", "--json"]
        py_cmd = [sys.executable, "-B", "-m", "riglock", "detect", "--json"]
        base_env = _clean_detect_env()

        _, unset_node_data = _run_detect_json(node_cmd, base_env)
        _, unset_py_data = _run_detect_json(py_cmd, base_env)
        self.assertEqual(unset_node_data["api_keys"], unset_py_data["api_keys"])
        self.assertEqual(unset_node_data["inferred_providers"], unset_py_data["inferred_providers"])
        unset_keys = unset_node_data["api_keys"]
        assert isinstance(unset_keys, dict)
        self.assertFalse(unset_keys["OPENAI_API_KEY"])

        secret_value = "sk-riglock-test-secret-do-not-leak-98765"
        set_env = {**base_env, "OPENAI_API_KEY": secret_value}
        set_node_proc, set_node_data = _run_detect_json(node_cmd, set_env)
        _, set_py_data = _run_detect_json(py_cmd, set_env)
        self.assertNotIn(secret_value, set_node_proc.stdout)
        self.assertNotIn(secret_value, set_node_proc.stderr)
        self.assertEqual(set_node_data["api_keys"], set_py_data["api_keys"])
        self.assertEqual(set_node_data["inferred_providers"], set_py_data["inferred_providers"])
        set_keys = set_node_data["api_keys"]
        set_providers = set_node_data["inferred_providers"]
        assert isinstance(set_keys, dict) and isinstance(set_providers, list)
        self.assertTrue(set_keys["OPENAI_API_KEY"])
        self.assertIn("openai", set_providers)

        env_probe = subprocess.run(
            [
                node_bin,
                "--input-type=module",
                "-e",
                (
                    f"import {{ buildPythonEnv }} from {json.dumps(DIST_PYTHON_JS.as_uri())};"
                    "const out = buildPythonEnv(process.env);"
                    "console.log(JSON.stringify(out));"
                ),
            ],
            cwd=str(REPO_ROOT),
            env={**set_env, DETECTED_API_KEYS_ENV: "OPENAI_API_KEY", NODE_HANDOFF_ENV: "1"},
            capture_output=True,
            text=True,
            encoding="utf-8",
            check=False,
        )
        self.assertEqual(env_probe.returncode, 0, env_probe.stderr)
        self.assertNotIn(secret_value, env_probe.stdout)
        probed_env = json.loads(env_probe.stdout)
        self.assertNotIn("OPENAI_API_KEY", probed_env)
        self.assertNotIn(DETECTED_API_KEYS_ENV, probed_env)
        self.assertNotIn(NODE_HANDOFF_ENV, probed_env)

    def test_python_detect_ignores_detected_keys_without_node_handoff(self) -> None:
        env = {**_clean_detect_env(), DETECTED_API_KEYS_ENV: "OPENAI_API_KEY"}
        _, data = _run_detect_json([sys.executable, "-B", "-m", "riglock", "detect", "--json"], env)
        api_keys = data["api_keys"]
        providers = data["inferred_providers"]
        assert isinstance(api_keys, dict) and isinstance(providers, list)
        self.assertFalse(api_keys["OPENAI_API_KEY"])
        self.assertNotIn("openai", providers)

    def test_node_cli_streams_pack_and_preserves_exit_code(self) -> None:
        source = NODE_INDEX_TS.read_text(encoding="utf-8")
        terminal = _extract_ts_set(source, "TERMINAL_COMMANDS")
        self.assertIn("pack", terminal)
        self.assertIn("hotspots", terminal)

        node_bin = self._require_node_dist()
        node_proc = subprocess.run(
            [node_bin, str(BIN_RIGLOCK_JS), "pack", "show", "nonexistent-pack", "--json"],
            cwd=str(REPO_ROOT),
            capture_output=True,
            text=True,
            encoding="utf-8",
            check=False,
        )
        py_proc = subprocess.run(
            [sys.executable, "-B", "-m", "riglock", "pack", "show", "nonexistent-pack", "--json"],
            cwd=str(REPO_ROOT),
            capture_output=True,
            text=True,
            encoding="utf-8",
            check=False,
        )
        self.assertNotEqual(py_proc.returncode, 0)
        self.assertEqual(node_proc.returncode, py_proc.returncode, node_proc.stderr)


if __name__ == "__main__":
    unittest.main()
