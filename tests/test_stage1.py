"""Deterministic Stage 1 regression cases. // CHANGED"""

import contextlib
import io
import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from riglock import events
from riglock.cli import main
from riglock.harnesses import context_slice, git_gate, mutation_probe, symbol_graph, tree_index
from riglock.policy.authorization import issue_authorization_ticket
from riglock.tasks.invariants import verify_invariant_spec
from riglock.tasks.ledger import repo_state_dir
from riglock.tasks.prompt import assemble_prompt_pack


class StageOne(unittest.TestCase):
    def setUp(self) -> None:
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.repo = Path(temp.name) / "repo"
        self.repo.mkdir()
        env = patch.dict(os.environ, RIGLOCK_TASK_STATE_ROOT=temp.name + "/state")
        env.start()
        self.addCleanup(env.stop)
        self.git("init", "-q")
        self.git("config", "core.autocrlf", "false")
        self.root = repo_state_dir(self.repo) / "checks"

    def git(self, *args: str) -> None:
        subprocess.run(["git", *args], cwd=self.repo, check=True)

    def write(self, rel: str, text: str) -> None:
        (self.repo / rel).write_text(text, encoding="utf8", newline="\n")

    def check(self, *args: str) -> int:
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            return main(["check", "--repo", str(self.repo), "--format", "json", *args])

    def test_binding(self) -> None:
        self.write("lib.py", "class C:\n    def run(self): pass\n")
        self.write("client.py", "import lib as l\nx=l.C()\nx.run()\n")
        self.write("wrong.py", "from other import C\nC().run()\n")
        self.assertEqual(
            context_slice.find_reverse_callers(self.repo, ["lib.py"]),
            ["client.py:1 (import lib)", "client.py:2 (call C)", "client.py:3 (call run)"],
        )
        self.write("client.ts", "import('./lib');\nrequire(name)\n")
        edges = symbol_graph.script_edges(self.repo, {"lib.ts"})
        self.assertEqual([e["target"] for e in edges], ["lib", "unknown:dynamic"])
        self.assertTrue(all(e["granularity"] == "file" for e in edges))

    def test_mutants(self) -> None:
        self.write("lib.py", "def positive(x):\n    return x > 0\n")
        self.git("add", "lib.py")

        def probe() -> str:
            report = mutation_probe.run_mutation_probe(
                self.repo, "{PYTHON} -m unittest discover", files=["lib.py"], allow_untracked=True
            )
            if report["status"] == "FAIL":
                survivor = report["survivors"][0]
                self.assertIn("test_lib.C.test_call", survivor["test_command"])
                self.assertEqual(survivor["original"], ">")
            return str(report["status"])

        self.assertEqual(probe(), "UNMEASURED")
        prefix = (
            "import unittest\nfrom lib import positive as p\nclass C(unittest.TestCase):\n    def test_call(self):\n"
        )
        self.write("test_lib.py", prefix + "        self.assertFalse(p(0))\n")
        self.assertEqual(probe(), "PASS")
        self.write("test_lib.py", prefix + "        self.assertTrue(p(1))\n")
        self.assertEqual(probe(), "FAIL")
        with patch.object(mutation_probe, "_run_cmd", side_effect=[(0, '["test_lib.C.test_call"]', False), (0, "Ran 1 test", False), (124, "timeout", True)]):
            self.assertEqual(probe(), "UNMEASURED")

    def test_fix_and_draft(self) -> None:
        self.write("lib.py", "# CHANGED: narration\nvalue=1\n")
        self.git("add", "lib.py")
        self.assertNotEqual(self.check("--fix", "--dry-run"), 0)
        self.assertIn("CHANGED", (self.repo / "lib.py").read_text())
        self.assertEqual(self.check("--fix"), 0)
        self.assertEqual((self.repo / "lib.py").read_bytes(), b"\nvalue=1\n")
        self.assertEqual(verify_invariant_spec(events.draft(self.repo, "1-1"))["status"], "pass")
        self.assertTrue(json.loads((self.root / "failures.jsonl").read_bytes().splitlines()[1])["needs_gate"])
        self.assertEqual(events.metrics(self.repo)["recurrence_rate"], 0.5)

    def test_signed_cache(self) -> None:
        self.write("lib.py", "value=1\n")
        self.git("add", "lib.py")
        self.assertEqual(self.check(), 0)
        self.assertEqual(self.check(), 0)
        self.write("lib.py", "def invalid(:\n")
        self.git("add", "lib.py")
        self.assertNotEqual(self.check(), 0)
        path = self.root / "events.jsonl"
        raw = path.read_bytes()
        for broken in [raw.replace(b'"passed":true', b'"passed":false'), raw.splitlines(keepends=True)[0]]:
            path.write_bytes(broken)
            self.assertFalse(events.metrics(self.repo)["ledger_verified"])
        path.write_bytes(raw)
        (self.root / "failures.jsonl").write_bytes(b"")
        self.assertFalse(events.metrics(self.repo)["ledger_verified"])

    def test_no_unsigned_override(self) -> None:
        with self.assertRaises(ValueError):
            events.record(self.repo, "a", True, 1, [{"file": "test.py"}], override=True)

    def test_signed_override_is_single_use(self) -> None:
        self.git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
                 "commit", "--allow-empty", "-qm", "base")
        with patch.dict(os.environ, RIGLOCK_HMAC_KEY_FILE=str(self.repo.parent / "owner.key")):
            issue_authorization_ticket(self.repo, paths=["test.py"], scope="test_edit")
            events.record(self.repo, "a", True, 1, [{"file": "test.py"}], override=True)
            with self.assertRaises(ValueError):
                events.record(self.repo, "a", True, 1, [{"file": "test.py"}], override=True)

    def test_partial_staging_preserved(self) -> None:
        self.write("lib.py", "# CHANGED: narration\nvalue=1\n")
        self.git("add", "lib.py")
        self.write("lib.py", "value=42\n")
        self.assertNotEqual(self.check("--fix"), 0)
        self.assertEqual((self.repo / "lib.py").read_bytes(), b"value=42\n")
        self.assertIn(b"CHANGED", subprocess.check_output(["git", "show", ":lib.py"], cwd=self.repo))

    def test_anti_gaming(self) -> None:
        self.write("test_lib.py", "import unittest\n@unittest.skip('skip')\ndef test_x(): pass\n")
        self.git("add", "test_lib.py")
        self.assertNotEqual(self.check("--fix"), 0)

    def test_index_policy_and_prompt(self) -> None:
        raw = b":100644 100644 a b M\0lib.py\0"
        self.assertNotEqual(
            tree_index.fingerprint(self.repo, raw, {}), tree_index.fingerprint(self.repo, raw, {"comment_noise": False})
        )
        self.assertLessEqual(assemble_prompt_pack({"worktree": str(self.repo)})["prompt_bytes"], 1576 * 0.8)

    def test_diff_attributes_and_hardlink(self) -> None:
        self.write("lib.py", "# CHANGED: narration\nx=1\n")
        self.write(".gitattributes", "*.py -diff\n")
        self.git("add", "lib.py")
        self.assertEqual(self.check(), 2)
        (self.repo / ".gitattributes").unlink()
        self.assertEqual(self.check(), 2)
        outside = self.repo.parent / "outside.py"
        os.link(self.repo / "lib.py", outside)
        self.assertEqual(self.check("--fix"), 2)
        self.assertEqual(outside.read_bytes(), b"# CHANGED: narration\nx=1\n")

    def test_preview_then_consume(self) -> None:
        name = "test_demo.py"
        self.write(name, "def test_a():\n    assert 1 + 1 == 2\n")
        self.git("add", name)
        self.git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
                 "commit", "-qm", "base")
        self.write(name, "def test_a():\n    pass\n")
        self.git("add", name)
        with patch.dict(os.environ, RIGLOCK_HMAC_KEY_FILE=str(self.repo.parent / "owner.key")):
            self.assertEqual(self.check(), 2)
            issue_authorization_ticket(self.repo, paths=[name], scope="test_edit")
            self.assertEqual(self.check("--fix", "--dry-run"), 0)
            self.assertEqual(self.check(), 0)
            self.assertEqual(self.check(), 2)
        rows = [json.loads(line) for line in (self.root / "events.jsonl").read_bytes().splitlines()]
        self.assertEqual([e["override"] for e in rows], [False, True, True, False])
        self.assertEqual([e["preview"] for e in rows], [False, True, False, False])
        self.assertEqual(rows[2]["authorized_paths"], [name])
        self.assertEqual(rows[2]["failures"][0]["violation_code"], "anti_gaming_assertion_drop")

    def test_selector_and_unicode(self) -> None:
        self.write("lib.py", "def f(x): return x > 0\n")
        self.git("add", "lib.py")
        prefix = "import unittest\nfrom lib import f\nclass C(unittest.TestCase):\n    def test_f(self): "
        self.write("test_one.py", prefix + "self.assertTrue(f(1))\n")
        self.write("test_two.py", prefix + "self.assertFalse(f(0))\n")
        report = mutation_probe.run_mutation_probe(self.repo, "{PYTHON} -m unittest discover -p test_one.py",
                                                   files=["lib.py"], allow_untracked=True)
        self.assertEqual(report["status"], "FAIL")
        self.assertNotIn("test_two", report["survivors"][0]["test_command"])
        self.write("lib.py", "def f():\n    变量 = True\n    return 变量\n")
        report = mutation_probe.run_mutation_probe(self.repo, "", files=["lib.py"])
        self.assertEqual(report["status"], "UNMEASURED")
        self.assertFalse(report["baseline_passed"])
        self.assertEqual(report["reason"], "no_selector")

    def test_graph_visibility_and_shadow(self) -> None:
        self.write(".gitignore", "vendor/\n")
        (self.repo / "vendor").mkdir()
        self.write("lib.py", "def f(x): return x > 0\n")
        self.write("vendor/test_hidden.py", "from lib import f\ndef test_x(): f(1)\n")
        self.write("vendor/a.ts", "require(x)\n")
        self.write("client.py", "from lib import f\ndef f(x): return x\nf(1)\n")
        self.write("live.ts", "import {f} from './lib.js'\nimport('./' + name)\n")
        callers = context_slice.find_reverse_callers(self.repo, ["lib.py", "lib.ts"])
        self.assertFalse(any("vendor/" in c or "client.py:3" in c for c in callers))
        self.assertIn("live.ts:1 (file lib.js)", callers)
        self.assertIn("live.ts:2 (file unknown:dynamic)", callers)
        self.assertEqual(symbol_graph.test_closure(symbol_graph.testmap(self.repo), "lib.py", 1), [])

    def test_prompt_safety(self) -> None:
        for role, base in (("build", 1576), ("verify", 1374)):
            pack = assemble_prompt_pack({"worktree": str(self.repo)}, role=role)
            self.assertLessEqual(pack["prompt_bytes"], base * 0.8)
            self.assertIn("bypass gates", pack["prompt"])
            if role == "build":
                self.assertIn("Never read or write outside", pack["prompt"])
                self.assertIn("RED before implementation, then GREEN", pack["prompt"])

    def test_changed_blob_uses_pinned_source_and_obeys_new_policy(self) -> None:
        self.write("lib.py", "x=1\n")
        self.git("add", "lib.py")
        self.assertEqual(self.check(), 0)
        self.write("lib.py", "x=2\n")
        self.git("add", "lib.py")
        self.write("lib.py", "x=)\n")
        with patch.object(git_gate, "_staged_source_loader", side_effect=AssertionError):
            self.assertEqual(self.check(), 0)
        (self.repo / ".project").mkdir()
        self.write(".project/RISK_POLICY.json", "{invalid")
        self.assertNotEqual(self.check(), 0)

    def test_operator_column_in_brief(self) -> None:
        issue = git_gate._mutation_violations({"survivors": [{"column": 12, "line": 2, "file": "lib.py"}]})
        self.assertIn("column 12", issue[0]["reason"])

    def test_mnemonic_fix_is_bound_to_staged_path(self) -> None:
        (self.repo / "i").mkdir()
        self.write("i/lib.py", "# CHANGED: untouched\nx=2\n")
        self.git("add", ".")
        self.git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "base")
        self.write("lib.py", "# CHANGED: narration\nx=1\n")
        self.git("add", "lib.py")
        self.git("config", "diff.mnemonicPrefix", "true")
        self.assertEqual(self.check("--fix"), 0)
        self.assertEqual((self.repo / "i/lib.py").read_bytes(), b"# CHANGED: untouched\nx=2\n")
        self.assertEqual(subprocess.check_output(["git", "diff", "--cached", "--name-only"], cwd=self.repo), b"lib.py\n")
        self.assertEqual(subprocess.check_output(["git", "show", ":lib.py"], cwd=self.repo), b"\nx=1\n")
        with self.assertRaises(git_gate.GateError):
            git_gate._snapshot_blobs(self.repo, ":000000 100644 a b A\0lib.py",
                                     "--- /dev/null\n+++ b/i/lib.py\n@@ -0,0 +1 @@\n+x=1\n")

    def test_restage_between_diff_and_loader(self) -> None:
        self.write("lib.py", "x=)\n")
        self.git("add", "lib.py")
        original = git_gate.git
        def interleave(repo: Path, *args: str, check: bool = True) -> subprocess.CompletedProcess[str]:
            result = original(repo, *args, check=check)
            if args == tree_index.DIFF_ARGS:
                self.write("lib.py", "x=1\n")
                self.git("add", "lib.py")
            return result
        with patch.object(git_gate, "git", side_effect=interleave):
            self.assertEqual(self.check(), 2)
        self.write("lib.py", "x=)\n")
        self.git("add", "lib.py")
        self.assertEqual(self.check(), 2)
        self.assertEqual(self.check("--fix", "--dry-run"), 2)

    def test_discovery_requires_importable_package(self) -> None:
        self.write("lib.py", "def f(x): return x > 0\n")
        (self.repo / "nested").mkdir()
        header = "import unittest\nfrom lib import f\nclass C(unittest.TestCase):\n    def test_x(self): "
        self.write("nested/test_two.py", header + "self.assertFalse(f(0))\n")
        def measure() -> str:
            self.git("add", ".")
            report = mutation_probe.run_mutation_probe(self.repo, "{PYTHON} -m unittest discover", files=["lib.py"])
            if report["status"] == "UNMEASURED":
                self.assertEqual(report["risk_tier"], "high")
            return str(report["status"])
        self.assertEqual(measure(), "UNMEASURED")
        self.write("test_one.py", header + "self.assertTrue(f(1))\n")
        self.assertEqual(measure(), "FAIL")
        self.write("nested/__init__.py", "")
        self.assertEqual(measure(), "PASS")

    def test_repair_defers_authorization(self) -> None:
        name = "test_demo.py"
        self.write(name, "def test_a():\n    assert 1 + 1 == 2\n")
        self.git("add", name)
        self.git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "base")
        self.write(name, "def test_a():\n    pass\n")
        self.write("lib.py", "# CHANGED: narration\nx=1\n")
        self.git("add", ".")
        with patch.dict(os.environ, RIGLOCK_HMAC_KEY_FILE=str(self.repo.parent / "owner.key")):
            issue_authorization_ticket(self.repo, paths=[name], scope="test_edit")
            self.assertEqual(self.check("--fix", "--dry-run"), 2)
            self.assertEqual(self.check("--fix"), 0)
            self.assertEqual(self.check(), 2)
        rows = [json.loads(line) for line in (self.root / "events.jsonl").read_bytes().splitlines()]
        self.assertEqual([(r["passed"], r["override"]) for r in rows],
                         [(False, True), (False, True), (True, True), (False, False)])

    def test_multiline_and_late_binding(self) -> None:
        self.write("client.ts", "const m=import(\n './lib.js'\n)\nconst n=import(\n name\n)\n")
        edges = symbol_graph.script_edges(self.repo, {"lib.ts"})
        self.assertEqual([(e["source"], e["target"]) for e in edges],
                         [("client.ts:1", "lib.js"), ("client.ts:4", "unknown:dynamic")])
        self.write("client.py", "from lib import f\ndef g(): return f(1)\ndef f(x): return x\nprint(g())\n")
        edges_py = symbol_graph.testmap(self.repo)["client.py"].edges
        self.assertIn(("client.g", "client.f", 2), edges_py)
        self.assertNotIn(("client.g", "lib.f", 2), edges_py)

    def test_no_operators_are_not_measured_coverage(self) -> None:
        self.write("lib.py", "def f(): return 42\n")
        report = mutation_probe.run_mutation_probe(self.repo, "", files=["lib.py"])
        self.assertEqual(report["status"], "NO_MUTANTS_IN_DIFF")
        self.assertFalse(report["baseline_passed"])
        self.assertEqual(report["kill_rate"], 0)

    # Round-3 audit reproductions.
    def test_editor_save_during_repair(self) -> None:
        initial = "# CHANGED: narration\nx=1\n"
        self.write("lib.py", initial)
        self.git("add", ".")
        original = git_gate.git

        def save(repo: Path, *args: str, check: bool = True) -> subprocess.CompletedProcess[str]:
            if args == ("rev-parse", "--verify", ":lib.py"):
                self.write("lib.py", "x=999\n")
            return original(repo, *args, check=check)

        with patch.object(git_gate, "git", side_effect=save):
            self.assertEqual(self.check("--fix"), 2)
        self.assertEqual((self.repo / "lib.py").read_bytes(), b"x=999\n")
        self.assertEqual(subprocess.check_output(["git", "show", ":lib.py"], cwd=self.repo), initial.encode())
        self.assertFalse((self.repo / ".git/index.lock").exists())

    def test_repair_does_not_stage_later_save(self) -> None:
        self.write("lib.py", "# CHANGED: narration\nx=1\n")
        self.git("add", ".")
        original = git_gate._write_repair

        def save(repo: Path, path: Path, info: os.stat_result, raw: bytes, updated: bytes) -> bool:
            result = original(repo, path, info, raw, updated)
            self.write("lib.py", "x=999\n")
            return result

        with patch.object(git_gate, "_write_repair", side_effect=save):
            self.assertEqual(self.check("--fix"), 0)
        self.assertEqual((self.repo / "lib.py").read_bytes(), b"x=999\n")
        self.assertEqual(subprocess.check_output(["git", "show", ":lib.py"], cwd=self.repo), b"\nx=1\n")

    def test_policy_and_source_restage(self) -> None:
        (self.repo / ".project").mkdir()
        policy = ".project/RISK_POLICY.json"
        self.write(policy, '{"comment_noise":true}\n')
        self.git("add", ".")
        original = git_gate.git

        def swap(repo: Path, *args: str, check: bool = True) -> subprocess.CompletedProcess[str]:
            result = original(repo, *args, check=check)
            if args == tree_index.DIFF_ARGS:
                self.write(policy, '{"comment_noise":false}\n')
                self.write("lib.py", "x=)\n")
                self.git("add", ".")
            return result

        for committed in (False, True):
            self.write(policy, '{"comment_noise":true}\n')
            self.git("add", policy)
            if committed:
                self.git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "base", "--", policy)
            self.write("lib.py", "# CHANGED: narration\nx=1\n")
            self.git("add", ".")
            self.assertEqual(self.check(), 2)
            with patch.object(git_gate, "git", side_effect=swap):
                self.assertEqual(self.check(), 2)
            self.assertEqual(self.check(), 2)

    def test_implicit_discovery_and_diff_prefixes(self) -> None:
        (self.repo / "unpackaged").mkdir()
        header = "import unittest\nfrom lib import f\nclass C(unittest.TestCase):\n    def test_x(self): "
        self.write("test_one.py", header + "self.assertTrue(f(1))\n")
        self.write("unpackaged/test_two.py", header + "self.assertFalse(f(0))\n")
        for expr in ("bool(x)", "x > 0"):
            self.write("lib.py", f"def f(x): return {expr}\n")
            self.git("add", ".")
            self.git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "change")
        for key, options in (("diff.noPrefix", ""), ("diff.mnemonicPrefix", "-v"), ("diff.noPrefix", "discover")):
            self.git("config", key, "true")
            report = mutation_probe.run_mutation_probe(self.repo, "{PYTHON} -m unittest " + options)
            self.assertEqual((report["status"], report["survived"]), ("FAIL", 1))
            self.assertEqual(report["survivors"][0]["column"], 19)
            self.git("config", "--unset", key)
        with patch.object(mutation_probe, "_run_cmd", return_value=(0, "+++ lib.py\n@@ -1 +1 @@\n", False)):
            with self.assertRaises(mutation_probe.GitDiffError):
                mutation_probe._parse_git_diff_lines(self.repo, "HEAD~1")

    def test_discovery_preserves_start_directory_imports(self) -> None:
        (self.repo / "tests").mkdir()
        self.write("tests/__init__.py", "")
        for name in ("lib.py", "tests/lib.py"):
            self.write(name, "def f(x): return x > 0\n")
        self.write("tests/test_one.py", "import unittest\nfrom lib import f\nclass C(unittest.TestCase):\n"
                   "    def test_x(self): self.assertFalse(f(0))\n")
        self.git("add", ".")
        for options, expected in (("-s tests", "FAIL"), ("-s tests -t .", "PASS")):
            report = mutation_probe.run_mutation_probe(self.repo, "{PYTHON} -m unittest discover " + options,
                                                       files=["lib.py"])
            self.assertEqual(report["status"], expected)

    def test_final_import_and_nested_dynamic_import(self) -> None:
        self.write("lib.py", "def f(x): return x > 0\n")
        self.write("test_one.py", "import unittest\ndef f(x): return True\nfrom lib import f\n"
                   "class C(unittest.TestCase):\n    def test_x(self): self.assertFalse(f(0))\n")
        self.write("client.ts", "const a = import((await import('./lib.js')).default)\n")
        self.git("add", ".")
        graph = symbol_graph.testmap(self.repo)
        self.assertEqual(symbol_graph.test_closure(graph, "lib.py", 1), ["test_one.C.test_x"])
        self.assertEqual([e["target"] for e in symbol_graph.script_edges(self.repo, {"lib.ts"})],
                         ["unknown:dynamic", "lib.js"])
        result = mutation_probe.run_mutation_probe(self.repo, "{PYTHON} -m unittest discover", files=["lib.py"])
        self.assertEqual(result["status"], "PASS")
