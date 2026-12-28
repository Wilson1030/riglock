"""Parity tests ensuring the Node CLI wrapper forwards all public Python CLI subcommands."""

from __future__ import annotations

import argparse
import re
import shutil
import subprocess
import sys
import unittest
from pathlib import Path

from riglock.cli import build_parser

REPO_ROOT = Path(__file__).resolve().parents[1]
NODE_INDEX_TS = REPO_ROOT / "src" / "index.ts"
BIN_RIGLOCK_JS = REPO_ROOT / "bin" / "riglock.js"
DIST_INDEX_JS = REPO_ROOT / "dist" / "index.js"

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


class TestNodeCliParity(unittest.TestCase):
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
        node_bin = shutil.which("node")
        if not node_bin or not DIST_INDEX_JS.is_file():
            return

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


if __name__ == "__main__":
    unittest.main()
