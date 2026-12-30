"""Validation tests for the first-party thin-shell plugin plugins/orca-riglock."""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import subprocess
import unittest
from pathlib import Path
from typing import Any

from riglock.events import _check_root

REPO_ROOT = Path(__file__).resolve().parent.parent
PLUGIN_DIR = REPO_ROOT / "plugins" / "orca-riglock"
TSC_JS = REPO_ROOT / "node_modules" / "typescript" / "bin" / "tsc"


def _load_json(path: Path) -> dict[str, Any]:
    raw = json.loads(path.read_text(encoding="utf-8"))
    assert isinstance(raw, dict)
    return raw


class OrcaRigLockPluginTests(unittest.TestCase):
    def test_manifest_and_thin_shell_contract(self) -> None:
        plugin_json = _load_json(PLUGIN_DIR / "plugin.json")
        pkg_json = _load_json(PLUGIN_DIR / "package.json")

        self.assertEqual(plugin_json["id"], "orca-riglock")
        self.assertEqual(plugin_json["architecture"]["thinShell"], True)
        self.assertEqual(plugin_json["architecture"]["duplicatedBusinessLogic"], False)
        self.assertEqual(plugin_json["architecture"]["envelopeSchema"], "riglock-envelope-v1")

        # Zero external npm runtime dependencies.
        self.assertEqual(pkg_json.get("dependencies", {}), {})
        self.assertEqual(pkg_json.get("devDependencies", {}), {})

        # Exactly 1 status-bar chip and 4 right-panel cards.
        contributes = plugin_json["contributes"]
        self.assertEqual(len(contributes["statusBar"]), 1)
        cards = contributes["rightPanelCards"]
        self.assertEqual(len(cards), 4)
        self.assertEqual(
            [c["id"] for c in cards],
            ["gate-acceptance", "kpis", "ratchet-hotspots", "gate-health"],
        )

    def test_state_dir_hash_matches_python_kernel(self) -> None:
        node = shutil.which("node")
        if not node or not TSC_JS.is_file():
            self.skipTest("node or local TypeScript compiler unavailable")
        repo = (REPO_ROOT / "plugins" / "orca-riglock").resolve()
        py_checks_dir = _check_root(repo)
        digest = hashlib.sha256(str(repo).encode("utf-8")).hexdigest()[:10]
        self.assertIn(digest, py_checks_dir.parent.name)
        env = os.environ.copy()
        env["NO_COLOR"] = "1"
        env["RIGLOCK_TASK_STATE_ROOT"] = str(py_checks_dir.parent.parent)
        js = (
            "import { resolveChecksDir } from './dist/stateReader.js';"
            f"console.log(resolveChecksDir({json.dumps(str(repo))}));"
        )
        build = subprocess.run(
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
        self.assertEqual(build.returncode, 0, f"tsc build failed:\n{build.stdout}\n{build.stderr}")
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
        self.assertEqual(Path(proc.stdout.strip()).resolve(), py_checks_dir.resolve())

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
