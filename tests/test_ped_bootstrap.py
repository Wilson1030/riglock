from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


class PedBootstrapTests(unittest.TestCase):
    def test_bootstrap(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            tmp_path = Path(td)
            for lang in ("python", "ts", "rust"):
                root = tmp_path / lang
                args = [
                    sys.executable,
                    "-B",
                    "-m",
                    "riglock.tasks.new_project",
                    "--name",
                    "demo",
                    "--path",
                    str(root),
                    "--lang",
                    lang,
                    "--no-register",
                    "--no-git",
                ]
                subprocess.run(args, check=True)
                path = root / ".project/FEATURE_MAP.json"
                self.assertTrue(path.exists())
                path.write_bytes(b"owned")
                subprocess.run(args, check=True)
                self.assertEqual(path.read_bytes(), b"owned")
