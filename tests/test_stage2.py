"""Comprehensive stdlib unittest suite for RigLock Stage 2 (v0.5.0).

Covers:
- Step 2.1: Pre-Write Contract Capsule (Oracle-Direct proof chain & fail-closed checks)
- Step 2.2: Shadow Gate Historical Replay Incubator + 4 built-in Failure Packs
- Step 2.3: 0-Token Project DNA cold-start, hotspots, and 3-layer progressive CLI
- Step 2.4: Orthogonal dispatch, 429 cooldown circuit breaker, KV-cache prefix alignment,
  vendor-neutral handoff capsule, and update security hardening
"""

from __future__ import annotations

import json
import os
import subprocess
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from riglock import dispatch
from riglock.cli import build_parser, main as cli_main
from riglock.dispatch_policy import (
    CooldownCircuitBreaker,
    align_kv_cache_prefix,
    build_handoff_capsule,
    check_audit_orthogonality,
    model_family,
    select_provider_adaptive,
    verify_handoff_capsule,
    write_handoff_capsule,
)
from riglock.tasks import contract_capsule, failure_packs, project_dna, proof, shadow_gate
from riglock.updater import DEFAULT_CONFIG, get_config


def _git(repo: Path, *args: str) -> str:
    proc = subprocess.run(
        ["git", *args],
        cwd=str(repo),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=True,
    )
    return proc.stdout.strip()


def _init_temp_git_repo(root: Path) -> Path:
    root.mkdir(parents=True, exist_ok=True)
    _git(root, "init", "-b", "main")
    _git(root, "config", "user.name", "RigLock Test")
    _git(root, "config", "user.email", "test@riglock.invalid")
    return root


def _commit_file(repo: Path, rel_path: str, content: str, message: str) -> str:
    dest = repo / rel_path
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_text(content, encoding="utf-8", newline="\n")
    _git(repo, "add", rel_path)
    _git(repo, "commit", "-m", message)
    return _git(repo, "rev-parse", "HEAD")


class TestPreWriteContractCapsule(unittest.TestCase):
    def _valid_capsule(self, **overrides: object) -> dict[str, object]:
        kwargs: dict[str, object] = {
            "head_sha": "a" * 40,
            "tree_sha": "b" * 40,
            "risk": "fast",
            "stub_red": {"status": "pass", "results": {"f1": {"red": True, "exit_code": 1}}, "violations": []},
            "signature_lock": {"status": "pass", "violations": []},
            "mutation_outcome": {"status": "PASS", "killed": 3, "survived": 0},
            "assertion_preserved": True,
            "spec_tests_intact": True,
            "behavioral_feature_ids": ["f1"],
            "task_id": "t_oracle_01",
        }
        kwargs.update(overrides)
        return contract_capsule.build_contract_capsule(**kwargs)  # type: ignore[arg-type]

    def test_valid_capsule_allows_oracle_direct(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp) / "repo"
            repo.mkdir()
            key_file = Path(tmp) / "hmac.key"
            dispatch.ensure_hmac_key(key_file, repo_root=repo)
            cap = self._valid_capsule(key_file=key_file, repo_root=repo)
            res = contract_capsule.verify_contract_capsule(
                cap,
                expected_head_sha="a" * 40,
                expected_tree_sha="b" * 40,
                key_file=key_file,
                repo_root=repo,
                require_hmac=True,
            )
            self.assertTrue(res["valid"])
            self.assertTrue(res["oracle_direct_eligible"])
            self.assertFalse(res["escalate_to_audit"])
            self.assertEqual(res["hmac_status"], "pass")
            self.assertEqual(res["reasons"], [])

    def test_tampered_capsule_fails_closed(self) -> None:
        cap = self._valid_capsule()
        cap["risk"] = "standard"  # mutate without re-hashing
        res = contract_capsule.evaluate_oracle_direct(cap)
        self.assertFalse(res["oracle_direct_eligible"])
        self.assertTrue(res["escalate_to_audit"])
        self.assertTrue(any("SHA-256 mismatch" in r for r in res["reasons"]))

    def test_missing_red_proof_fails_closed(self) -> None:
        cap = self._valid_capsule(
            stub_red={"status": "pass", "results": {"f1": {"red": False, "exit_code": 0}}, "violations": []}
        )
        res = contract_capsule.evaluate_oracle_direct(cap)
        self.assertFalse(res["oracle_direct_eligible"])
        self.assertTrue(res["escalate_to_audit"])
        self.assertTrue(any("RED proof" in r for r in res["reasons"]))

    def test_broken_signature_lock_fails_closed(self) -> None:
        cap = self._valid_capsule(
            signature_lock={"status": "fail", "violations": [{"rule_id": "SIG_CHANGED", "reason": "drift"}]}
        )
        res = contract_capsule.evaluate_oracle_direct(cap)
        self.assertFalse(res["oracle_direct_eligible"])
        self.assertTrue(res["escalate_to_audit"])
        self.assertTrue(any("signature lock" in r.lower() for r in res["reasons"]))

    def test_unmeasured_or_fail_mutation_fails_closed(self) -> None:
        for state in ("UNMEASURED", "FAIL", "SKIP", ""):
            cap = self._valid_capsule(mutation_outcome={"status": state})
            res = contract_capsule.evaluate_oracle_direct(cap)
            self.assertFalse(res["oracle_direct_eligible"], f"Expected fail-closed for {state!r}")
            self.assertTrue(res["escalate_to_audit"])

    def test_head_or_tree_mismatch_fails_closed(self) -> None:
        cap = self._valid_capsule()
        res_head = contract_capsule.evaluate_oracle_direct(cap, expected_head_sha="c" * 40)
        self.assertFalse(res_head["oracle_direct_eligible"])
        res_tree = contract_capsule.evaluate_oracle_direct(cap, expected_tree_sha="d" * 40)
        self.assertFalse(res_tree["oracle_direct_eligible"])

    def test_proof_envelope_demotes_oracle_direct_on_invalid_capsule(self) -> None:
        bad_cap = self._valid_capsule(mutation_outcome="UNMEASURED")
        env = proof.build_proof_envelope(
            base_sha="1" * 40,
            head_sha="a" * 40,
            tree_sha="b" * 40,
            task_id="t_bad",
            risk="fast",
            author_dispatch_id="d_auth",
            oracle_direct=True,
        )
        bound = contract_capsule.attach_capsule_to_proof_envelope(env, bad_cap)
        self.assertFalse(bound["oracle_direct"])
        self.assertTrue(bound["contract_capsule"]["escalate_to_audit"])


class TestFailurePacksAndShadowGate(unittest.TestCase):
    def test_four_builtin_packs_present(self) -> None:
        ids = [p["pack_id"] for p in failure_packs.list_packs()]
        self.assertEqual(ids, ["python-pytest", "rust-cli", "ts-react", "windows-git"])

    def test_python_pytest_pack_positive_and_negative(self) -> None:
        bad = "def f(items=[]):\n    try:\n        return 1\n    except Exception:\n        pass\n"
        hits = failure_packs.evaluate_pack_on_text("python-pytest", "pkg/mod.py", bad)
        rule_ids = {h["rule_id"] for h in hits}
        self.assertIn("PY_MUTABLE_DEFAULT_ARG", rule_ids)
        self.assertIn("PY_BARE_EXCEPT_PASS", rule_ids)

        bad_test = "@pytest.mark.skip\ndef test_a():\n    assert True\n"
        test_hits = failure_packs.evaluate_pack_on_text("python-pytest", "tests/test_a.py", bad_test)
        self.assertTrue(any(h["rule_id"] == "PY_UNCONDITIONAL_SKIP" for h in test_hits))

        clean = "def f(items: list[str] | None = None) -> int:\n    return 1\n"
        self.assertEqual(failure_packs.evaluate_pack_on_text("python-pytest", "pkg/mod.py", clean), [])

    def test_ts_react_pack_positive_and_negative(self) -> None:
        bad = "useEffect(async () => { await fetch('/x'); }, []);\n<div dangerouslySetInnerHTML={{__html: s}} />;\n"
        hits = failure_packs.evaluate_pack_on_text("ts-react", "src/App.tsx", bad)
        rule_ids = {h["rule_id"] for h in hits}
        self.assertIn("TS_ASYNC_USE_EFFECT", rule_ids)
        self.assertIn("TS_DANGEROUS_HTML", rule_ids)

        bad_test = "it.skip('works', () => { expect(1).toBe(1); });\n"
        t_hits = failure_packs.evaluate_pack_on_text("ts-react", "src/App.test.tsx", bad_test)
        self.assertTrue(any(h["rule_id"] == "TS_SKIPPED_TEST" for h in t_hits))

        clean = "export function App() { return <div>ok</div>; }\n"
        self.assertEqual(failure_packs.evaluate_pack_on_text("ts-react", "src/App.tsx", clean), [])

    def test_rust_cli_pack_positive_and_negative(self) -> None:
        bad = "fn run() -> u32 { let x = Some(1); if x.is_none() { panic!(\"boom\"); } todo!(); x.unwrap() }\n"
        hits = failure_packs.evaluate_pack_on_text("rust-cli", "src/main.rs", bad)
        rule_ids = {h["rule_id"] for h in hits}
        self.assertEqual(rule_ids, {"RS_UNWRAP_PROD", "RS_TODO_UNIMPLEMENTED", "RS_PANIC_PROD"})
        # Tests directory is excluded for prod-only panic/unwrap rules
        self.assertEqual(failure_packs.evaluate_pack_on_text("rust-cli", "tests/cli_test.rs", bad), [])
        clean = "fn run() -> Result<u32, String> { Ok(1) }\n"
        self.assertEqual(failure_packs.evaluate_pack_on_text("rust-cli", "src/main.rs", clean), [])

    def test_windows_git_pack_positive_and_negative(self) -> None:
        bad = (
            "hooks = repo / '.git/hooks'\n"
            "py = '.venv/Scripts/python.exe'\n"
            "cmd = 'git diff HEAD'\n"
        )
        hits = failure_packs.evaluate_pack_on_text("windows-git", "riglock/sample.py", bad)
        rule_ids = {h["rule_id"] for h in hits}
        self.assertEqual(
            rule_ids,
            {"WIN_HARDCODED_GIT_HOOKS", "WIN_HARDCODED_VENV_EXE", "WIN_DIFF_UNNORMALIZED_PREFIX"},
        )
        clean = "cmd = 'git -c diff.mnemonicPrefix=false -c diff.noprefix=false diff HEAD'\n"
        self.assertEqual(failure_packs.evaluate_pack_on_text("windows-git", "riglock/sample.py", clean), [])

    def test_shadow_gate_blocks_fp_and_allows_zero_fp_or_signed_override(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = _init_temp_git_repo(Path(tmp) / "repo")
            _commit_file(repo, "src/ok.py", "def add(a: int, b: int) -> int:\n    return a + b\n", "feat: add")

            clean_rep = shadow_gate.replay_pack(repo, "python-pytest", max_commits=10)
            self.assertEqual(clean_rep["fp_rate"], 0.0)
            self.assertTrue(clean_rep["promotable"])
            res_ok = shadow_gate.enable_pack(repo, "python-pytest", replay_report=clean_rep)
            self.assertTrue(res_ok["promoted"])
            self.assertEqual(failure_packs.load_pack_state(repo)["python-pytest"], "enforce")

            # Now introduce a violating commit -> FP > 0 blocks promotion
            _commit_file(repo, "src/bad.py", "def g(x=[]):\n    return x\n", "feat: bad")
            bad_rep = shadow_gate.replay_pack(repo, "python-pytest", max_commits=10)
            self.assertGreater(bad_rep["fp_rate"], 0.0)
            self.assertFalse(bad_rep["promotable"])

            res_blocked = shadow_gate.enable_pack(repo, "python-pytest", replay_report=bad_rep)
            self.assertFalse(res_blocked["promoted"])

            # Signed override ticket allows promotion even when FP > 0
            key_file = Path(tmp) / "hmac.key"
            dispatch.ensure_hmac_key(key_file, repo_root=repo)
            ticket: dict[str, object] = {
                "target_id": "python-pytest",
                "reason": "owner approved legacy waiver",
                "nonce": "n_shadow_01",
                "expires_at": time.time() + 3600,
            }
            ticket["hmac_sha256"] = dispatch.sign_record(
                ticket, key_file=key_file, repo_root=repo, kind="shadow_override"
            )
            res_ov = shadow_gate.enable_pack(
                repo, "python-pytest", replay_report=bad_rep, override_ticket=ticket, key_file=key_file
            )
            self.assertTrue(res_ov["promoted"])
            self.assertEqual(res_ov["reason"], "signed_override")

    def test_shadow_gate_no_history_fails_closed(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = _init_temp_git_repo(Path(tmp) / "empty")
            rep = shadow_gate.replay_pack(repo, "python-pytest")
            self.assertFalse(rep["promotable"])
            self.assertEqual(rep["reason"], "no_history")


class TestProjectDNAHotspotsAndCLI(unittest.TestCase):
    def test_dna_cold_start_and_hotspots_deterministic(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = _init_temp_git_repo(Path(tmp) / "proj")
            _commit_file(repo, "pyproject.toml", "[project]\nname = 'demo'\n", "chore: init pyproject")
            _commit_file(repo, "pkg/harnesses/runner.py", "import os\n", "feat: runner")
            _commit_file(repo, "pkg/tasks/core.py", "import json\n", "feat: core")
            _commit_file(repo, "pkg/tasks/core.py", "import json\nX = 1\n", "fix: bug in core")
            _commit_file(repo, ".github/workflows/ci.yml", "runs-on: windows-latest\nrun: pytest\n", "ci: workflow")

            dna = project_dna.infer_project_dna(repo, write_boundaries=True)
            self.assertTrue(dna["boundaries_written"])
            self.assertIn("python", dna["languages"])
            self.assertIn("python-pytest", dna["recommended_packs"])
            self.assertIn("windows-git", dna["recommended_packs"])
            self.assertTrue((repo / ".riglock" / "architecture_boundaries.json").is_file())
            # Hotspots ranks pkg/tasks/core.py first due to 2 commits + fix commit
            self.assertEqual(dna["hotspots"][0]["path"], "pkg/tasks/core.py")

            # Second call does not overwrite existing boundaries
            dna2 = project_dna.infer_project_dna(repo, write_boundaries=True, overwrite_boundaries=False)
            self.assertFalse(dna2["boundaries_written"])

    def test_cli_progressive_help_pack_and_hotspots(self) -> None:
        parser = build_parser()
        help_text = parser.format_help()
        self.assertIn("Layer 1 (Core)", help_text)
        self.assertIn("init, check, stats, mcp, pack, hotspots", help_text)
        self.assertIn("Layer 2 (Workflows)", help_text)

        with tempfile.TemporaryDirectory() as tmp:
            repo = _init_temp_git_repo(Path(tmp) / "cliproj")
            _commit_file(repo, "app.py", "def ok() -> int:\n    return 1\n", "feat: init")
            rc_list = cli_main(["pack", "list", "--repo", str(repo), "--json"])
            self.assertEqual(rc_list, 0)
            rc_hs = cli_main(["hotspots", "--repo", str(repo), "--json"])
            self.assertEqual(rc_hs, 0)


class TestOrthogonalDispatchAndUpdateHardening(unittest.TestCase):
    def test_orthogonal_family_constraint_fail_closed(self) -> None:
        self.assertEqual(model_family("claude-3-7-sonnet"), "anthropic")
        self.assertEqual(model_family("gpt-5"), "openai")
        self.assertEqual(model_family("gemini-2.5-pro"), "google")

        orth = check_audit_orthogonality("openai/gpt-5", "anthropic/claude-sonnet", risk="high")
        self.assertTrue(orth["allowed"])
        self.assertEqual(orth["audit_orthogonality"], "orthogonal")

        same = check_audit_orthogonality("openai/gpt-5", "codex", risk="high")
        self.assertFalse(same["allowed"])
        self.assertEqual(same["audit_orthogonality"], "same_family")

        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp) / "repo"
            repo.mkdir()
            key_file = Path(tmp) / "hmac.key"
            dispatch.ensure_hmac_key(key_file, repo_root=repo)
            ticket: dict[str, object] = {
                "builder_family": "openai",
                "auditor_family": "openai",
                "reason": "emergency single-vendor outage",
                "nonce": "n_orth_01",
                "expires_at": time.time() + 3600,
            }
            ticket["hmac_sha256"] = dispatch.sign_record(
                ticket, key_file=key_file, repo_root=repo, kind="orthogonality_override"
            )
            ov = check_audit_orthogonality(
                "openai", "gpt-5", risk="high", override_ticket=ticket, key_file=key_file, repo_root=repo
            )
            self.assertTrue(ov["allowed"])
            self.assertEqual(ov["reason"], "signed_override")

    def test_429_cooldown_circuit_breaker_and_adaptive_routing(self) -> None:
        breaker = CooldownCircuitBreaker(base_cooldown_seconds=30.0, max_cooldown_seconds=120.0)
        t0 = 1_000.0
        breaker.record_rate_limit("openai", now=t0)
        self.assertTrue(breaker.is_open("openai", now=t0 + 5))
        self.assertFalse(breaker.is_open("openai", now=t0 + 35))

        pick = select_provider_adaptive(
            ["openai", "anthropic", "google"],
            ledger_stats={
                "openai": {"first_pass_rate": 0.95, "avg_tokens": 5000},
                "anthropic": {"first_pass_rate": 0.90, "avg_tokens": 4000},
                "google": {"first_pass_rate": 0.80, "avg_tokens": 6000},
            },
            breaker=breaker,
            exclude_families=["google"],
            now=t0 + 5,
        )
        self.assertEqual(pick["selected"], "anthropic")
        self.assertEqual(pick["family"], "anthropic")

        breaker.record_success("openai")
        self.assertFalse(breaker.is_open("openai", now=t0 + 5))

    def test_kv_cache_prefix_alignment_byte_stable(self) -> None:
        p1 = align_kv_cache_prefix({"b_rules": "Rule B", "a_arch": "Arch A"}, "Task 1")
        p2 = align_kv_cache_prefix({"a_arch": "Arch A", "b_rules": "Rule B"}, "Task 2")
        self.assertEqual(p1["prefix_sha256"], p2["prefix_sha256"])
        self.assertNotEqual(p1["prompt_sha256"], p2["prompt_sha256"])
        self.assertTrue(p1["prompt"].startswith(p1["prefix"]))

    def test_handoff_capsule_roundtrip_and_tamper_detection(self) -> None:
        cap = build_handoff_capsule(
            task_id="t_handoff",
            repo_root="D:/repo",
            head_sha="e" * 40,
            goal="Implement stage 2",
            allowed_paths=["riglock/dispatch_policy.py"],
            verify_commands=["python -m unittest"],
            risk="high",
            builder_family="google",
            required_auditor_orthogonality=True,
        )
        ok, errs = verify_handoff_capsule(cap)
        self.assertTrue(ok)
        self.assertEqual(errs, [])
        with tempfile.TemporaryDirectory() as tmp:
            dest = write_handoff_capsule(Path(tmp) / "handoff_capsule.json", cap)
            loaded = json.loads(dest.read_text(encoding="utf-8"))
            self.assertEqual(verify_handoff_capsule(loaded), (True, []))
        cap["goal"] = "tampered"
        ok_bad, errs_bad = verify_handoff_capsule(cap)
        self.assertFalse(ok_bad)
        self.assertTrue(any("SHA-256 mismatch" in e for e in errs_bad))

    def test_updater_defaults_safe_auto_update_false(self) -> None:
        self.assertIs(DEFAULT_CONFIG["auto_update"], False)
        with tempfile.TemporaryDirectory() as tmp:
            with patch.dict(os.environ, {"RIGLOCK_HOME": tmp}, clear=False):
                self.assertIs(get_config()["auto_update"], False)


if __name__ == "__main__":
    unittest.main()
