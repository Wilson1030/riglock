import io
from contextlib import redirect_stdout
import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from riglock.harnesses import context_slice, ped_runner, token_accountant

class ContextTests(unittest.TestCase):
    def test_mapped_symbol_after_early_outline_limit(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            path = root / "many.py"
            source = "".join(f"def f{i}(): pass\n" for i in range(500))
            path.write_text(source+"class Tail:\n    @staticmethod\n    def run(): pass\n")
            feat = {"entrypoints": ["many.py:Tail.run", "many.py:f499", "many.py:missing"],
                    "invariants": ["Keep public results stable"], "shared_locks": ["boundary"]}
            text = context_slice._dispatch_slice(root, [path.name], "task", feat, 64)
            for value in ("502-503 Tail.run", "500-500 f499", "missing not found", "boundary",
                          "Keep public results stable", "callers not scanned", "mapped symbols only"):
                self.assertIn(value, text)
            self.assertNotIn("1-1 f0", text)

    def test_large_outline_keeps_scope_and_contract(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "wide.py").write_text("".join("def f" + "x"*300 + str(i) + "(): pass\n" for i in range(50)))
            text = context_slice._dispatch_slice(root, ["wide.py"], "", {"invariants": ["stable"]}, 64)
            self.assertLessEqual(len(text), 4096)
            self.assertIn("truncated", text)
            self.assertIn("stable", text)
            with self.assertRaises(ValueError):
                context_slice._dispatch_slice(root, ["wide.py"], "", {"invariants": ["x"*4097]}, 64)

    def test_repair_selects_late_error_not_initial_lines(self) -> None:
        diff = "@@ -1,0 +1,100 @@\n" + "".join(f"+entry{i}\n" for i in range(1,101))
        diff += "@@ -200,1 +301,2 @@\n-old\n+late\n+broken\n"
        excerpt = ped_runner._patch_excerpt(diff, {20, 302}, 40)
        self.assertIn("+broken", excerpt)
        self.assertIn("+entry20\n", excerpt)
        self.assertIn("partial diff", excerpt)
        self.assertLessEqual(len(excerpt), 1400)
        self.assertLessEqual(len(ped_runner._patch_excerpt("+"+"z"*100000, {1}, 40)), 1400)
        self.assertEqual(ped_runner._patch_excerpt("+one\n", {1}, 40), "+one")

    def test_evidence_paths_cannot_expand_into_full_diffs(self) -> None:
        with tempfile.TemporaryDirectory() as tmp, patch.object(subprocess, "run") as git:
            git.return_value = subprocess.CompletedProcess([], 0, "+one\n", "")
            violations = [{"file": f, "line": 1} for f in ["../x", str(Path(tmp)/"out"), ".", "*.py", "*.py"]]
            reply = ped_runner._extract_failing_hunks(Path(tmp), violations)
            self.assertEqual(reply, [{"file": "*.py", "hunk": "+one"}])
            git.assert_called_once()
            self.assertIn("--literal-pathspecs", git.call_args.args[0])

    def test_bounded_diagnostics_keep_error_and_utf8_limit(self) -> None:
        from riglock.harnesses import run_check
        message = "x" * 64000 + " TypeError: invalid operand"
        result = run_check.extract_bounded_snippet(["noise"] * 70 + [message], 1)
        self.assertIn("TypeError: invalid operand", result[-1])
        self.assertLessEqual(len(result[-1]), 512)
        self.assertLessEqual(len(run_check.build_tail(["\U0001f600" * 5000]).encode()), 4096)

    def test_large_success_output_stays_bounded(self) -> None:
        from riglock.harnesses import run_check
        out = io.StringIO()
        with patch("sys.argv", ["run_check.py", "--cmd", "test"]), redirect_stdout(out), \
             patch.object(run_check, "run_command", return_value=(0, "x" * 64000, False)):
            self.assertEqual(run_check.main(), 0)
        self.assertIn("[truncated]", out.getvalue())
        self.assertLess(len(out.getvalue()), 1024)

    def test_parallel_digest_retains_exact_status_file_patch_order(self) -> None:
        import hashlib
        from riglock.harnesses import run_check
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            def git(*args: str) -> bytes:
                return subprocess.run(["git", *args], cwd=root, check=True, capture_output=True).stdout
            git("init", "-b", "main")
            (root / "app.py").write_text("value = 1\n")
            git("add", "app.py")
            git("-c", "user.name=PED", "-c", "user.email=ped@example.invalid", "commit", "-m", "seed")
            (root / "app.py").write_text("value = 2\n")
            git("add", "app.py")
            (root / "app.py").write_text("value = 3\n")
            (root / "untracked.bin").write_bytes(b"fixture\0")
            status = git("-c", "core.quotepath=false", "status", "--porcelain", "-z", "--untracked-files=all")
            expected = hashlib.sha256(b"check" + status)
            for record in status.split(b"\0")[:-1]:
                path = record[3:]
                expected.update(len(path).to_bytes(8, "big") + path)
                expected.update(hashlib.sha256((root / path.decode()).read_bytes()).digest())
            expected.update(git("diff", "--no-color", "--binary", "HEAD"))
            self.assertEqual(run_check.compute_input_digest(root, "check"), expected.hexdigest())

    def test_per_model_usage_persisted_without_inventing_totals(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            usage = {"per_model": {"model": {"output_tokens": 23}}, "per_model_complete": False}
            report = {"telemetry": {"stage_ms": {}}, "status": "HALTED", "task": "t", "feature": "f", "retries": 0}
            with patch.object(token_accountant, "account_session_logs", return_value=usage):
                ped_runner._finalize_pipeline_metrics(Path(tmp), report, 0, "metrics.jsonl", False,
                                                      True, None, [Path(tmp)/"owned.jsonl"])
            record = json.loads((Path(tmp)/"metrics.jsonl").read_bytes())
            self.assertEqual(record["per_model"], usage["per_model"])
            self.assertFalse(record["per_model_complete"])
            self.assertIsNone(record["tokens_out"])


if __name__ == "__main__":
    unittest.main()
