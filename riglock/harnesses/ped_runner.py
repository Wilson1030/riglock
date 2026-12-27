#!/usr/bin/env python3
"""0-Token deterministic pipeline state machine & parallel feature planner.

Usage:
    python ped_runner.py --plan-parallel --repo <dir> --features f1,f2,f3
    python ped_runner.py --run --repo <dir> --task <id> --feature <id> [--dry-run] [--max-retries 1]
"""

from __future__ import annotations
from typing import Any

import argparse
import json
import os
import re
import shlex
import subprocess
import sys
import tempfile
import time
from pathlib import Path

from riglock.harnesses import codemap, context_slice, spine_adapter, static_quality_gate, token_accountant
from riglock.harnesses.parallel import FEATURE_MAP_REL, plan_parallel

HARNESS_DIR = Path(__file__).resolve().parent
GIT_GATE = HARNESS_DIR / "git_gate.py"
ACTIVE_REL = Path(".project/03_EVIDENCE/active")
DEFAULT_TELEMETRY_FILE = Path(os.environ.get("PED_TELEMETRY_FILE") or Path.home() / ".riglock" / "telemetry.jsonl")


def _run_py(script: Path, args: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
    if script != GIT_GATE:
        raise ValueError("The coordinator only dispatches git_gate here.")
    return subprocess.run([sys.executable, "-I", "-B", str(script), *args], cwd=cwd, capture_output=True,
                          text=True, encoding="utf-8", errors="replace")


def verdict_fields(raw: bytes) -> dict[str, list[str]]:
    fields: dict[str, list[str]] = {k: [] for k in ("head_sha", "verdict", "author_dispatch_id", "verifier_dispatch_id")}
    for line in raw.decode("utf-8-sig", errors="replace").splitlines()[:30]:
        if line.lstrip().startswith(("```", "~~~")):
            break
        match = re.fullmatch(r"[ \t]*(?:[-*][ \t]+)?([A-Za-z_]+)[ \t]*:[ \t]*(.*)", line)
        if match and match[1].lower() in fields:
            fields[match[1].lower()].append(match[2].strip())
    return fields


def _verify_verdict_file(verdict_path: Path, expected_sha: str) -> tuple[bool, str]:
    if not verdict_path.exists():
        return False, f"VERDICT.md missing at {verdict_path}"
    fields = verdict_fields(verdict_path.read_bytes())
    if fields["head_sha"] != [expected_sha] or not re.fullmatch(r"[0-9a-f]{40}", expected_sha):
        return False, f"VERDICT.md head_sha missing, duplicate or stale (expected {expected_sha})"
    if fields["verdict"] != ["PASS"]:
        return False, "VERDICT.md requires exactly one verdict: PASS"
    return True, "ok"


def _parse_gate_violations(stdout: str, stderr: str) -> list[dict[str, Any]]:
    try:
        payload = json.loads(stdout)
        if isinstance(payload, dict) and isinstance(payload.get("violations"), list):
            return list(payload["violations"])
    except json.JSONDecodeError:
        pass
    msg = (stdout + "\n" + stderr).strip().splitlines()[-1:] or ["Gate failed"]
    return [{"rule_id": "GATE_ERROR", "file": ".", "line": 0, "reason": msg[0], "fix_hint": "Inspect gate output."}]


def _compact_violations(violations: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [
        {
            "rule_id": v.get("rule_id", "GATE_ERROR"),
            "file": v.get("file", "."),
            "line": int(v.get("line", 0)),
            "fix_hint": v.get("fix_hint", "Inspect violation."),
        }
        for v in violations
    ]


MAX_RULE_PATTERN_LENGTH = 512

STRIKE_RULE_TEMPLATES: dict[str, dict[str, Any]] = {
    "COMMENT_NOISE": {
        "id": "COMMENT_NOISE",
        "pattern": (
            r"(?:^|[ \t])(?:#|//)\s*(?://\s*)?"
            r"(?:CHANGED|FIXED|UPDATED|ADDED|MODIFIED|REMOVED)\s*(?::|-|$)"
        ),
        "path_globs": [
            "**/*.py", "**/*.pyi", "**/*.ts", "**/*.tsx", "**/*.js", "**/*.jsx",
            "**/*.mjs", "**/*.cjs", "**/*.rs", "**/*.go",
        ],
        "reason": "AI process-narration comment on an added line.",
        "fix_hint": "Remove the narration comment and keep only comments that explain why.",
    },
    "anti_gaming_test_skip": {
        "id": "ANTI_GAMING_TEST_SKIP",
        "pattern": (
            r"(@pytest\.mark\.skip|@pytest\.mark\.xfail|pytest\.skip\(|pytest\.xfail\("
            r"|unittest\.skip|#\[ignore\]|test\.skip\(|it\.skip\(|describe\.skip\("
            r"|t\.Skip\(|t\.SkipNow\()"
        ),
        "path_globs": ["**/test_*.py", "**/*_test.*", "**/*.test.*", "**/*.spec.*", "**/tests/**"],
        "reason": "New test skip/xfail marker is forbidden.",
        "fix_hint": "Remove the skip/xfail marker and make the test pass deterministically.",
    },
}


def _validated_rule_pattern(pattern: object) -> re.Pattern[str]:
    """Validate a bounded, escaped, non-empty rule regex before it can be promoted."""
    if not isinstance(pattern, str) or not pattern.strip():
        raise ValueError("Rule pattern must be a non-empty string.")
    if len(pattern) > MAX_RULE_PATTERN_LENGTH:
        raise ValueError(f"Rule pattern exceeds {MAX_RULE_PATTERN_LENGTH} characters.")
    try:
        compiled = re.compile(pattern)
    except re.error as exc:
        raise ValueError(f"Rule pattern is not valid regex: {exc}") from exc
    if compiled.search("") is not None:
        raise ValueError("Rule pattern must not match the empty string.")
    if pattern.strip() in (".*", ".+", "^.*$", "(?s).*", ".*?"):
        raise ValueError("Rule pattern is unbounded and matches everything.")
    return compiled


def _manual_candidate(source: dict[str, Any], reason: str, fix_hint: str, rule_id: str) -> dict[str, Any]:
    return {
        "kind": "manual_review",
        "promotable": False,
        "id": f"STRIKE_{rule_id}",
        "reason": reason,
        "fix_hint": fix_hint,
        "source": source,
    }


def build_rule_candidates(violations: list[dict[str, Any]], task: str, strike: int) -> list[dict[str, Any]]:
    """Emit deterministic promote-ready rule candidates from Strike failure violations."""
    candidates: list[dict[str, Any]] = []
    seen: set[str] = set()
    for violation in violations:
        rule_id = str(violation.get("rule_id", "GATE_ERROR"))
        if rule_id in seen:
            continue
        seen.add(rule_id)
        source = {
            "task": task,
            "strike": int(strike),
            "rule_id": rule_id,
            "file": str(violation.get("file", ".")),
            "line": int(violation.get("line", 0)),
        }
        template = STRIKE_RULE_TEMPLATES.get(rule_id)
        if template is None:
            candidates.append(_manual_candidate(
                source,
                str(violation.get("fix_hint") or "Recurring strike violation needs a mechanical rule."),
                str(violation.get("fix_hint") or "Inspect the strike artifact and add a mechanical rule."),
                rule_id,
            ))
            continue
        try:
            _validated_rule_pattern(template.get("pattern"))
        except ValueError as exc:
            candidates.append(_manual_candidate(
                source, f"Strike rule template rejected: {exc}",
                "Fix the rule template so it compiles and stays bounded before promotion.", rule_id,
            ))
            continue
        candidate = {
            "kind": "custom_diff_rule",
            "promotable": True,
            "id": template["id"],
            "pattern": template["pattern"],
            "path_globs": list(template["path_globs"]),
            "reason": template["reason"],
            "fix_hint": template["fix_hint"],
            "severity": "error",
            "source": source,
        }
        candidate["glob"] = candidate["path_globs"][0]
        promote_args = [
            "python", "git_gate.py", "promote", "--repo", "<repo>", "--id", candidate["id"],
        ]
        for glob in candidate["path_globs"]:
            promote_args.extend(["--glob", glob])
        promote_args.extend([
            "--regex", candidate["pattern"], "--reason", candidate["reason"],
            "--fix-hint", candidate["fix_hint"],
        ])
        candidate["promote_args"] = promote_args
        candidate["promote_command"] = shlex.join(promote_args)
        candidates.append(candidate)
    return candidates


def _halt(task: str, feature_id: str, stages: list[dict[str, Any]], retries: int, packet: dict[str, Any]) -> tuple[int, dict[str, Any]]:
    return 1, {"status": "HALTED", "task": task, "feature": feature_id, "stages": stages,
               "retries": retries, "escalation_packet": packet}


def _stage_spawn_and_slice(
    repo: Path, active_dir: Path, task: str, feature_id: str, dry_run: bool,
    simulate_gate: list[str] | None, stages: list[dict[str, Any]], author_dispatch_id: str = "",
    files: str = "",  # Explicit task scope also works without a feature map.
) -> dict[str, Any] | None:
    if dry_run and simulate_gate is not None:
        active_dir.mkdir(parents=True, exist_ok=True)
        stages.append({"stage": "spawn", "status": "ok", "detail": "simulated spawn"})
    else:
        spawn_args = ["spawn", "--repo", str(repo), "--task", task, "--format", "json"]
        if author_dispatch_id:
            spawn_args.extend(["--author-dispatch-id", author_dispatch_id])
        sp = _run_py(GIT_GATE, spawn_args, repo)
        if sp.returncode != 0:
            stages.append({"stage": "spawn", "status": "fail", "detail": sp.stdout.strip() or sp.stderr.strip()})
            return {"stage": "spawn", "violations": _parse_gate_violations(sp.stdout, sp.stderr)}
        stages.append({"stage": "spawn", "status": "ok", "detail": "worktree ready"})

    slice_path = active_dir / "CONTEXT_SLICE.md"
    # reuse the same Python implementation without booting a second interpreter.
    targets = [f.strip() for f in files.split(",") if f.strip()]
    try:
        if dry_run and simulate_gate is not None and not targets and not (repo / FEATURE_MAP_REL).exists():
            content = f"# Feature Slice: {feature_id}\n(simulated)\n"
        else:
            content = context_slice.build_feature_slice(repo, feature_id, files=targets, compact=bool(targets))
        slice_path.write_text(content, encoding="utf-8")
    except (OSError, ValueError, TypeError, AttributeError) as exc:
        stages.append({"stage": "slice", "status": "fail", "detail": str(exc)})
        return {"stage": "slice", "error": str(exc)}
    try:
        (active_dir / "CODEMAP.md").write_text(codemap.generate_codemap(repo, max_kb=16), encoding="utf-8")
    except (OSError, ValueError):
        pass
    stages.append({"stage": "slice", "status": "ok", "detail": str(slice_path)})
    return None


def _stage_toolchain(
    repo: Path, active_dir: Path, task: str, dry_run: bool, simulate_gate: list[str] | None,
    stages: list[dict[str, Any]], typecheck: bool = False, require_tools: list[str] | None = None,
) -> dict[str, Any] | None:
    """Run the configured 0-token lint/typecheck probe and fail closed on tool errors."""
    target = repo if (dry_run and simulate_gate is not None) else (_worktree_dir(repo, task) or repo)
    policy: dict[str, Any] = {}
    policy_file = target / ".project" / "RISK_POLICY.json"
    if not policy_file.is_file():
        policy_file = repo / ".project" / "RISK_POLICY.json"
    policy_error = ""
    if policy_file.is_file():
        try:
            loaded = json.loads(policy_file.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            policy_error = f"Malformed RISK_POLICY.json: {exc}"
        else:
            if isinstance(loaded, dict):
                policy = loaded
            else:
                policy_error = "RISK_POLICY.json must contain a JSON object."
    if policy_error:
        violations = [{
            "rule_id": "POLICY_INVALID", "file": ".project/RISK_POLICY.json", "line": 0,
            "reason": policy_error,
            "fix_hint": "Fix malformed JSON in RISK_POLICY.json before running the pipeline.",
        }]
        try:
            (active_dir / "TOOLCHAIN_PROBE.json").write_text(json.dumps(
                {"task": task, "status": "FAIL", "error": policy_error}, indent=2, ensure_ascii=False
            ) + "\n", encoding="utf-8")
        except OSError:
            pass
        stages.append({"stage": "toolchain", "status": "fail", "detail": policy_error})
        return {"stage": "toolchain", "violations": violations,
                "rule_candidates": build_rule_candidates(violations, task, 1)}
    try:
        run_typecheck, required = static_quality_gate.runner_toolchain_settings(policy, typecheck, require_tools)
    except static_quality_gate.ToolchainPolicyError as exc:
        violations = [{
            "rule_id": "POLICY_INVALID", "file": ".project/RISK_POLICY.json", "line": 0,
            "reason": str(exc),
            "fix_hint": "Set toolchain.typecheck to a boolean and toolchain.require_tools to a list of tool names.",
        }]
        try:
            (active_dir / "TOOLCHAIN_PROBE.json").write_text(json.dumps(
                {"task": task, "status": "FAIL", "error": str(exc)}, indent=2, ensure_ascii=False
            ) + "\n", encoding="utf-8")
        except OSError:
            pass
        stages.append({"stage": "toolchain", "status": "fail", "detail": str(exc)})
        return {"stage": "toolchain", "violations": violations,
                "rule_candidates": build_rule_candidates(violations, task, 1)}
    if not run_typecheck and not required:
        return None
    has_py = bool(static_quality_gate.discover_python_files(target))
    checks = static_quality_gate.run_toolchain_probe(
        repo=target, has_py=has_py, run_typecheck=run_typecheck, required_tools=required,
    )
    failures = [check for check in checks if check.get("status") == "FAIL"]
    payload = {
        "task": task,
        "status": "FAIL" if failures else "PASS",
        "typecheck": run_typecheck,
        "required_tools": required,
        "tool_checks": checks,
    }
    try:
        (active_dir / "TOOLCHAIN_PROBE.json").write_text(
            json.dumps(payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
        )
    except OSError:
        pass
    if failures:
        violations = [
            {
                "rule_id": "TOOLCHAIN_FAIL",
                "file": ".",
                "line": 0,
                "reason": f"Toolchain check '{check.get('tool')}' failed: {check.get('reason', '')}",
                "fix_hint": f"Fix '{check.get('tool')}' errors locally or install the required tool.",
            }
            for check in failures
        ]
        stages.append({"stage": "toolchain", "status": "fail", "detail": f"{len(failures)} tool(s) failed"})
        return {"stage": "toolchain", "violations": violations,
                "rule_candidates": build_rule_candidates(violations, task, 1)}
    stages.append({"stage": "toolchain", "status": "ok", "detail": f"{len(checks)} tool check(s)"})
    return None


def _run_shell_step(cmd: str, repo: Path, extra_env: dict[str, str] | None = None) -> subprocess.CompletedProcess[str]:
    merged = {**os.environ, **(extra_env or {})}
    return subprocess.run(cmd, cwd=str(repo), shell=True, capture_output=True, text=True,
                          encoding="utf-8", errors="replace", env=merged)


def _worktree_dir(repo: Path, task: str) -> Path | None:
    meta_path = repo / ACTIVE_REL / task / "meta.json"
    if meta_path.is_file():
        try:
            wt = Path(json.loads(meta_path.read_text(encoding="utf-8")).get("worktree", ""))
            if wt.is_dir():
                return wt
        except (OSError, json.JSONDecodeError):
            pass
    return repo if (repo / ".git").exists() else None


def _tree_state(wt: Path | None) -> tuple[str, str, str]:
    if wt is None or not wt.exists():
        return ("", "", "")
    def _g(*args: str) -> str:
        p = subprocess.run(["git", *args], cwd=str(wt), capture_output=True, text=True, encoding="utf-8", errors="replace")
        return p.stdout.strip() if p.returncode == 0 else ""
    return (_g("rev-parse", "HEAD"), _g("status", "--porcelain"), _g("diff", "--no-color", "HEAD"))


# select the new-side error lines even near the end of a large patch.
def _patch_excerpt(patch: str, anchors: set[int], limit: int) -> str:
    lines = patch.splitlines()
    if not lines or limit <= 0:
        return ""
    hits = []
    line_no = None
    for i, text in enumerate(lines):
        match = re.match(r"^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@", text)
        if match:
            line_no = int(match[1])
        elif line_no is not None and text.startswith(("+", " ")):
            if line_no in anchors:
                hits.append(i)
            line_no += 1
    if len(lines) <= limit and len(patch) <= 1400:
        return "\n".join(lines)
    centers = hits[:5] or [0]
    selected = set(centers[:limit])
    for distance in range(1, min(limit, 8) + 1):
        for center in centers:
            for index in (center - distance, center + distance):
                if 0 <= index < len(lines) and len(selected) < limit:
                    selected.add(index)
    # Limit both the count and size of excerpts, keeping offending lines first.
    keep = {}
    remaining = 1300
    for index in dict.fromkeys(centers[:limit] + sorted(selected)):
        line = lines[index]
        text = line[:196] + "..." if len(line) > 199 else line
        if len(text) + 6 <= remaining:
            keep[index] = text
            remaining -= len(text) + 6
    rows = []
    for index in sorted(keep):
        if index - 1 not in keep:
            rows.append("...")
        rows.append(keep[index])
    return "[partial diff, inspect full change locally]\n" + "\n".join(rows)


def _extract_failing_hunks(wt: Path | None, compact: list[dict[str, Any]], max_lines: int = 40) -> list[dict[str, Any]]:
    if wt is None or not wt.exists():
        return []
    targets: dict[str, set[int]] = {}
    for v in compact:
        rel = v.get("file", ".")
        if not rel or rel == "." or Path(rel).anchor or ".." in Path(rel).parts:
            continue
        if rel in targets or len(targets) < 5:
            targets.setdefault(rel, set()).add(int(v.get("line", 0)))
    hunks = []
    for rel, anchors in targets.items():
        p = subprocess.run(["git", "--literal-pathspecs", "diff", "--no-color", "--no-ext-diff",
                            "--no-textconv", "main..HEAD", "--", rel], cwd=str(wt), capture_output=True,
                           text=True, encoding="utf-8", errors="replace")
        if p.returncode == 0 and (text := _patch_excerpt(p.stdout, anchors, max_lines)):
            hunks.append({"file": rel, "hunk": text})
    return hunks


def _stage_gate_and_heal(
    repo: Path, active_dir: Path, task: str, feature_id: str, dry_run: bool, max_retries: int,
    repair_cmd: str, simulate_gate: list[str] | None, stages: list[dict[str, Any]], stage_ms: dict[str, float],
    tel_meta: dict[str, Any], spine_mode: str, typecheck: bool = False, require_tools: list[str] | None = None,
) -> tuple[int, dict[str, Any] | None, str]:
    retries = 0
    attempt = 0
    wt = _worktree_dir(repo, task) if simulate_gate is None else None
    gate_args = ["--repo", str(repo), "--task", task, "--feature", feature_id, "--format", "json"]
    if typecheck:
        gate_args.append("--typecheck")
    for tool in require_tools or []:
        gate_args.extend(["--require-tool", str(tool)])
    while True:
        attempt += 1
        t0 = time.perf_counter()
        gate_details: dict[str, Any] = {}
        if simulate_gate is not None:
            outcome = simulate_gate[min(attempt - 1, len(simulate_gate) - 1)].strip().lower()
            gate_ok = outcome == "pass"
            violations = [] if gate_ok else [{"rule_id": "SIMULATED_GATE_FAIL", "file": "app.py", "line": 1,
                                             "fix_hint": "Fix the simulated violation and re-run gate."}]
        else:
            sp_res = spine_adapter.run_with_spine(
                spine_mode,
                "gate",
                list(gate_args),
                repo,
            )
            tel_meta["spine_backend"] = sp_res["backend"]
            gate_details = {"backend": sp_res["backend"], "exit_code": sp_res["exit_code"],
                            "fallback_used": sp_res["fallback_used"]}
            gate_ok = sp_res["exit_code"] == 0
            violations = [] if gate_ok else _parse_gate_violations(sp_res["stdout"], sp_res["stderr"])
        stage_ms["gate"] = round(stage_ms.get("gate", 0.0) + (time.perf_counter() - t0) * 1000.0, 2)

        if gate_ok:
            stages.append({"stage": "gate", "status": "ok", "detail": f"passed on attempt {attempt}", **gate_details})
            return retries, None, ""

        compact = _compact_violations(violations)
        stages.append({"stage": "gate", "status": "fail", "detail": f"attempt {attempt}: {len(compact)} violation(s)", **gate_details})
        if gate_details and gate_details["backend"] is None:
            return retries, {"stage": "gate", "exit_code": sp_res["exit_code"],
                             "unsupported": sp_res.get("unsupported", False), "reason": sp_res["stderr"]}, "HALTED"
        # an invalid environment or stale evidence needs coordination, not a repair worker.
        if not compact or any(v["rule_id"] in {
            "GATE_ERROR", "SUBPROCESS_FAILED", "OFFLINE_LOCKS_INCOMPLETE", "MISSING_SPAWN_META",
            "WORKTREE_MISSING", "MAIN_MOVED", "HEAD_MOVED", "FEATURE_MAP_MISSING", "FEATURE_MAP_INVALID",
            "FEATURE_NOT_FOUND", "POLICY_INVALID", "POLICY_MISSING_ON_MAIN", "GATE_COMMAND_SKIPPED",
        } for v in compact):
            return retries, {"stage": "gate", "violations": violations}, "HALTED"
        strike_number = retries + 1
        rule_candidates = build_rule_candidates(compact, task, strike_number)
        candidates_path = active_dir / f"RULE_CANDIDATES_STRIKE_{strike_number}.json"
        candidates_payload = {
            "task": task,
            "feature": feature_id,
            "strike": strike_number,
            "candidates": rule_candidates,
        }
        candidates_path.write_text(
            json.dumps(candidates_payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
        )
        if retries < max_retries:
            retries += 1
            heal_path = active_dir / f"SELF_HEAL_STRIKE_{retries}.json"
            heal_payload = {
                "strike": retries,
                "task": task,
                "violations": compact,
                "rule_candidates": rule_candidates,
                "failing_hunks": _extract_failing_hunks(wt, compact),
            }
            heal_path.write_text(json.dumps(heal_payload, separators=(",", ":"), ensure_ascii=False) + "\n", encoding="utf-8")

            if simulate_gate is not None and not repair_cmd:
                stages.append({"stage": "self_heal", "status": "simulated", "detail": f"Strike-{retries} simulated via {heal_path.name}"})
                continue

            if not repair_cmd:
                stages.append({"stage": "self_heal", "status": "awaiting_repair",
                               "detail": f"No --repair-cmd; emitted {heal_path.name}"})
                return retries, {"task": task, "feature": feature_id, "halted_at": "self_heal",
                                 "self_heal_file": str(heal_path), "retries": retries, "violations": compact,
                                 "rule_candidates": rule_candidates}, "awaiting_repair"

            before_state = _tree_state(wt)
            t_rep = time.perf_counter()
            rp = _run_shell_step(repair_cmd.replace("{SELF_HEAL_FILE}", str(heal_path)), repo,
                                 {"PED_SELF_HEAL_FILE": str(heal_path), "PED_TASK": task})
            stage_ms["self_heal"] = round(stage_ms.get("self_heal", 0.0) + (time.perf_counter() - t_rep) * 1000.0, 2)
            if rp.returncode != 0:
                stages.append({"stage": "self_heal", "status": "fail", "detail": f"repair exited {rp.returncode}"})
                return retries, {"task": task, "feature": feature_id, "halted_at": "self_heal",
                                 "retries": retries, "violations": compact, "rule_candidates": rule_candidates}, "HALTED"
            if _tree_state(wt) == before_state:
                stages.append({"stage": "self_heal", "status": "awaiting_repair",
                               "detail": f"repair-cmd made no HEAD/tree changes; emitted {heal_path.name}"})
                return retries, {"task": task, "feature": feature_id, "halted_at": "self_heal",
                                 "self_heal_file": str(heal_path), "retries": retries, "violations": compact,
                                 "rule_candidates": rule_candidates}, "awaiting_repair"
            stages.append({"stage": "self_heal", "status": "ok", "detail": f"Strike-{retries} repaired via {heal_path.name}"})
            continue

        escalation = {"task": task, "feature": feature_id, "halted_at": "gate",
                      "retries_exhausted": retries, "violations": compact,
                      "rule_candidates": rule_candidates}
        (active_dir / "ESCALATION_PACKET.json").write_text(json.dumps(escalation, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        stages.append({"stage": "self_heal", "status": "fail", "detail": "max_retries exhausted; HALTED"})
        return retries, escalation, "HALTED"


def _stage_verify_and_merge(
    repo: Path, active_dir: Path, task: str, dry_run: bool, verifier_cmd: str,
    simulate_gate: list[str] | None, telemetry_file: str, stages: list[dict[str, Any]],
    tel_meta: dict[str, Any] | None = None, verifier_dispatch_id: str = "",
) -> dict[str, Any] | None:
    brief_path, verdict_path = active_dir / "AUDIT_BRIEF.md", active_dir / "VERDICT.md"
    if dry_run:
        # A rehearsal never fabricates or overwrites verifier evidence.
        stages.append({"stage": "verify", "status": "skipped", "detail": "verifier skipped (dry-run)"})
        stages.append({"stage": "merge", "status": "skipped", "detail": "merge skipped (dry-run)"})
        return None
    summary_path = active_dir / "gate_summary.json"
    summary_data = json.loads(summary_path.read_text(encoding="utf-8")) if summary_path.exists() else {}
    head_sha = summary_data.get("head_sha", "")
    risk_tier = str(summary_data.get("risk_tier", "")).lower()
    oracle_passed = summary_data.get("oracle_passed") is True
    needs_verdict = (risk_tier == "high") or (not oracle_passed)
    effective_verifier = (verifier_dispatch_id or os.environ.get("PED_VERIFIER_DISPATCH_ID", "")).strip()

    if needs_verdict or verifier_cmd or verdict_path.exists():
        if needs_verdict and not brief_path.exists():
            stages.append({"stage": "verify", "status": "fail", "detail": f"missing {brief_path}"})
            return {"stage": "verify", "reason": "AUDIT_BRIEF.md missing"}
        if verifier_cmd:
            if os.environ.get("RIGLOCK_PED_PROFILE") == "1":
                from riglock.admission import require
                require(effective_verifier, task, "review")
            vp = _run_shell_step(verifier_cmd, repo, {"PED_TASK": task, "PED_HEAD_SHA": head_sha})
            if vp.returncode != 0:
                stages.append({"stage": "verify", "status": "fail", "detail": f"verifier exited {vp.returncode}"})
                return {"stage": "verify", "exit_code": vp.returncode}
        v_ok, v_reason = _verify_verdict_file(verdict_path, head_sha)
        if not v_ok:
            stages.append({"stage": "verify", "status": "fail", "detail": v_reason})
            return {"stage": "verify", "reason": v_reason}
        stages.append({"stage": "verify", "status": "ok", "detail": str(verdict_path)})
        if needs_verdict or effective_verifier:
            bind_args = ["bind-verifier", "--repo", str(repo), "--task", task, "--format", "json"]
            if effective_verifier:
                bind_args.extend(["--verifier-dispatch-id", effective_verifier])
            bp = _run_py(GIT_GATE, bind_args, repo)
            if bp.returncode != 0:
                stages.append({"stage": "bind_verifier", "status": "fail", "detail": bp.stdout.strip() or bp.stderr.strip()})
                return {"stage": "bind_verifier", "exit_code": bp.returncode, "violations": _parse_gate_violations(bp.stdout, bp.stderr)}
            stages.append({"stage": "bind_verifier", "status": "ok", "detail": "verifier bound"})
    else:
        stages.append({"stage": "verify", "status": "delegated", "detail": "Oracle-Direct eligibility delegated to git_gate.py merge"})

    meta_path = active_dir / "meta.json"
    if meta_path.is_file() and tel_meta:
        try:
            meta_obj = json.loads(meta_path.read_text(encoding="utf-8"))
            for k in (
                "stage_ms", "tokens_in", "tokens_out", "cache_read_tokens", "prefix_sha",
                "spine_backend", "author_dispatch_id", "verifier_dispatch_id",
            ):
                if k in tel_meta and tel_meta[k] is not None:
                    meta_obj[k] = tel_meta[k]
            meta_path.write_text(json.dumps(meta_obj, indent=2) + "\n", encoding="utf-8")
        except (OSError, json.JSONDecodeError):
            pass

    merge_args = ["merge", "--repo", str(repo), "--task", task, "--format", "json"]
    if (needs_verdict or effective_verifier) and effective_verifier:
        merge_args.extend(["--verifier-dispatch-id", effective_verifier])
    if telemetry_file:
        merge_args.extend(["--telemetry", "--telemetry-file", telemetry_file])
    mp = _run_py(GIT_GATE, merge_args, repo)
    if mp.returncode != 0:
        stages.append({"stage": "merge", "status": "fail", "detail": mp.stdout.strip() or mp.stderr.strip()})
        return {"stage": "merge", "exit_code": mp.returncode, "violations": _parse_gate_violations(mp.stdout, mp.stderr)}
    # never mask cleanup warnings or retry a successful merge.
    try:
        result = json.loads(mp.stdout)
    except ValueError:
        result = None
    if not isinstance(result, dict):
        result = {"cleanup_warning": "Merge succeeded but the gate output was unreadable. Inspect archived evidence."}
    if result.get("head"):
        result["merged_sha"] = result["head"]
    if tel_meta is not None and result.get("merged_sha"):
        tel_meta["merged_sha"] = result["merged_sha"]
    if result.get("cleanup_warning"):
        stages.append({"stage": "cleanup", "status": "warning", "detail": result["cleanup_warning"]})
    stages.append({"stage": "merge", "status": "ok", "detail": "merged to main"})
    return None


def _build_telemetry_meta(
    stage_ms: dict[str, float],
    tokens_in: int | None = None,
    tokens_out: int | None = None,
    cache_read_tokens: int | None = None,
    prefix_sha: str = "",
    author_dispatch_id: str = "",
    verifier_dispatch_id: str = "",
    account_logs: bool = False,
    log_dirs: list[Path] | None = None,
    session_files: list[Path] | None = None,
) -> dict[str, Any]:
    meta: dict[str, Any] = {"stage_ms": stage_ms, "spine_backend": None}
    # Session accounting belongs only to the final pipeline boundary.
    if tokens_in is not None:
        meta["tokens_in"] = tokens_in
    if tokens_out is not None:
        meta["tokens_out"] = tokens_out
    if cache_read_tokens is not None:
        meta["cache_read_tokens"] = cache_read_tokens
    if prefix_sha:
        meta["prefix_sha"] = prefix_sha
    if author_dispatch_id:
        meta["author_dispatch_id"] = author_dispatch_id
    if verifier_dispatch_id:
        meta["verifier_dispatch_id"] = verifier_dispatch_id
    return meta


def _verify_merge_with_telemetry(
    repo: Path, active_dir: Path, task: str, dry_run: bool, verifier_cmd: str,
    simulate_gate: list[str] | None, telemetry_file: str, stages: list[dict[str, Any]], tel_meta: dict[str, Any],
    verifier_dispatch_id: str = "",
) -> dict[str, Any] | None:
    with tempfile.TemporaryDirectory(prefix="ped-telemetry-") as temp_dir:
        staged_telemetry = Path(temp_dir) / "merge.jsonl"
        started = time.perf_counter()
        err = _stage_verify_and_merge(
            repo, active_dir, task, dry_run, verifier_cmd, simulate_gate,
            str(staged_telemetry), stages, tel_meta, verifier_dispatch_id=verifier_dispatch_id,
        )
        tel_meta["stage_ms"]["verify_merge"] = round((time.perf_counter() - started) * 1000.0, 2)
        if err is None and not dry_run:
            # Missing telemetry cannot turn a completed merge into HALTED.
            try:
                record = json.loads(staged_telemetry.read_text(encoding="utf-8"))
                if not isinstance(record, dict):
                    raise ValueError("merge telemetry must be a JSON object")
                tel_meta["_merge_record"] = record
            except (OSError, ValueError) as exc:
                tel_meta["telemetry_error"] = str(exc)
        return err


def _stage_build(
    repo: Path, active_dir: Path, task: str, feature_id: str, dry_run: bool,
    builder_cmd: str, stages: list[dict[str, Any]], stage_ms: dict[str, float],
) -> dict[str, Any] | None:
    t_bld = time.perf_counter()
    if builder_cmd:
        bp = _run_shell_step(builder_cmd, repo, {"PED_TASK": task})
        stage_ms["build"] = round((time.perf_counter() - t_bld) * 1000.0, 2)
        if bp.returncode != 0:
            stages.append({"stage": "build", "status": "fail", "detail": f"builder exited {bp.returncode}"})
            return {"stage": "build", "exit_code": bp.returncode}
        stages.append({"stage": "build", "status": "ok", "detail": "builder command succeeded"})
        return None
    if dry_run:
        (active_dir / "BUILD_DRY_RUN.json").write_text(
            json.dumps({"task": task, "feature": feature_id, "simulated": True}) + "\n", encoding="utf-8"
        )
        stage_ms["build"] = round((time.perf_counter() - t_bld) * 1000.0, 2)
        stages.append({"stage": "build", "status": "ok", "detail": "simulated build artifact"})
        return None
    stage_ms["build"] = 0.0
    stages.append({"stage": "build", "status": "ok", "detail": "awaiting external builder commit"})
    return None


def _halt_with_telemetry(
    task: str, feature_id: str, stages: list[dict[str, Any]], retries: int, packet: dict[str, Any],
    tel_meta: dict[str, Any], status_override: str = "",
    repo: Path | None = None, telemetry_file: str = "", dry_run: bool = False,
    record_failure: bool = False,
) -> tuple[int, dict[str, Any]]:
    code, pkt = _halt(task, feature_id, stages, retries, packet)
    if status_override:
        pkt["status"] = status_override
    pkt["telemetry"] = tel_meta
    if "exit_code" in packet:
        code = packet["exit_code"]
    elif packet.get("halted_at") in ("gate", "self_heal"):
        code = next((stage["exit_code"] for stage in reversed(stages)
                     if stage["stage"] == "gate" and "exit_code" in stage), code)
    # Failure telemetry is finalized with success telemetry after work ends.
    return code, pkt


# opt-in scheduling uses the signed result. Merge still revalidates it.
def _conditional_verifier(repo: Path, active_dir: Path, task: str, command: str) -> str:
    from riglock.harnesses.git_gate import GateError, _read_signed_record, coordinator_hmac_key
    summary = json.loads((active_dir / "gate_summary.json").read_text(encoding="utf-8"))
    try:
        key = coordinator_hmac_key(repo)
        receipt = _read_signed_record(active_dir / "verified_receipt.json", key, "gate", "INVALID_RECEIPT")
    except GateError as exc:
        raise ValueError(str(exc)) from exc
    if (not isinstance(summary, dict) or summary.get("task") != task or summary.get("all_passed") is not True
            or receipt.get("task") != task or receipt.get("repo_root") != str(repo.resolve())
            or not receipt.get("head") or receipt["head"] != summary.get("head_sha")
            or any(receipt.get(k) != summary.get(k) for k in ("risk_tier", "oracle_passed", "oracle_scope"))):
        raise ValueError("Gate summary does not match the signed result for this task.")
    if (os.environ.get("PED_VERIFY_PROVENANCE") != "1" and receipt.get("risk_tier") in ("fast", "standard")
            and receipt.get("oracle_passed") is True
            and receipt.get("oracle_scope", {}).get("eligible") is True and summary.get("skipped_commands") == []):
        from riglock.harnesses.git_gate import verify_receipt_state
        if not receipt.get("worktree"):
            return command
        try:
            _, live = verify_receipt_state(Path(receipt["worktree"]), active_dir / "verified_receipt.json",
                                           repo=repo, task=task, key=key)
        except GateError as exc:
            raise ValueError(str(exc)) from exc
        if live != receipt:
            raise ValueError("Gate receipt changed during review selection.")
        return ""
    return command


# apply the gate's path and simulation boundaries before stage side effects.
def _pipeline_directory(repo: Path, task: str, active_dir_override: Path | None, simulate_gate: list[str] | None, dry_run: bool, has_commands: bool) -> Path:
    from riglock.harnesses.git_gate import GateError, task_paths
    try:
        active = task_paths(repo, task)["active"]
    except GateError as exc:
        raise ValueError(str(exc)) from exc
    if simulate_gate is not None:
        if not dry_run or has_commands or active_dir_override is None:
            raise ValueError("A simulated gate requires an isolated command-free dry run.")
        if not simulate_gate or any(value not in ("pass", "fail") for value in simulate_gate):
            raise ValueError("Simulated outcomes must be pass or fail.")
        return active_dir_override
    return Path(active)


def _run_pipeline(  # Internal stages return to the final accounting boundary.
    repo: Path,
    task: str,
    feature_id: str,
    dry_run: bool = False,
    max_retries: int = 1,
    builder_cmd: str = "",
    verifier_cmd: str = "",
    simulate_gate: list[str] | None = None,
    telemetry_file: str = "",
    repair_cmd: str = "",
    spine_backend: str = "python",
    tokens_in: int | None = None,
    tokens_out: int | None = None,
    cache_read_tokens: int | None = None,
    prefix_sha: str = "",
    author_dispatch_id: str = "",
    verifier_dispatch_id: str = "",
    account_logs: bool = False,
    log_dirs: list[Path] | None = None,
    session_files: list[Path] | None = None,
    files: str = "",
    verify_if_needed: bool = False,
    active_dir_override: Path | None = None,  # Isolated dry-run artifacts.
    typecheck: bool = False,
    require_tools: list[str] | None = None,
) -> tuple[int, dict[str, Any]]:
    """Execute deterministic 7-stage PED pipeline with Strike-1 self-heal and Strike-2 HALT."""
    if max_retries not in (0, 1):  # enforce the documented single repair.
        raise ValueError("Use zero or one repair attempt per pipeline.")
    stages: list[dict[str, Any]] = []
    stage_ms: dict[str, float] = {}
    active_dir = _pipeline_directory(repo, task, active_dir_override, simulate_gate, dry_run,
                                     bool(builder_cmd or repair_cmd or verifier_cmd))
    eff_author = (author_dispatch_id or os.environ.get("PED_DISPATCH_ID", "")).strip()
    eff_verifier = (verifier_dispatch_id or os.environ.get("PED_VERIFIER_DISPATCH_ID", "")).strip()
    tel_meta = _build_telemetry_meta(
        stage_ms, tokens_in, tokens_out, cache_read_tokens, prefix_sha,
        author_dispatch_id=eff_author, verifier_dispatch_id=eff_verifier,
        account_logs=False,  # Usage is read only after the pipeline finishes.
    )

    t0 = time.perf_counter()
    err = _stage_spawn_and_slice(
        repo, active_dir, task, feature_id, dry_run, simulate_gate, stages, author_dispatch_id=eff_author,
        files=files,
    )
    stage_ms["spawn_slice"] = round((time.perf_counter() - t0) * 1000.0, 2)
    if err is not None:
        return _halt_with_telemetry(task, feature_id, stages, 0, err, tel_meta, repo=repo, telemetry_file=telemetry_file, dry_run=dry_run, record_failure=account_logs)

    t_tool = time.perf_counter()
    err = _stage_toolchain(
        repo, active_dir, task, dry_run, simulate_gate, stages,
        typecheck=typecheck, require_tools=require_tools,
    )
    stage_ms["toolchain"] = round((time.perf_counter() - t_tool) * 1000.0, 2)
    if err is not None:
        return _halt_with_telemetry(task, feature_id, stages, 0, err, tel_meta, repo=repo, telemetry_file=telemetry_file, dry_run=dry_run, record_failure=account_logs)

    err = _stage_build(repo, active_dir, task, feature_id, dry_run, builder_cmd, stages, stage_ms)
    if err is not None:
        return _halt_with_telemetry(task, feature_id, stages, 0, err, tel_meta, repo=repo, telemetry_file=telemetry_file, dry_run=dry_run, record_failure=account_logs)

    retries, esc, stop_status = _stage_gate_and_heal(
        repo, active_dir, task, feature_id, dry_run, max_retries, repair_cmd, simulate_gate, stages, stage_ms, tel_meta, spine_backend,
        typecheck=typecheck, require_tools=require_tools,
    )
    if esc is not None:
        return _halt_with_telemetry(task, feature_id, stages, retries, esc, tel_meta, stop_status, repo=repo, telemetry_file=telemetry_file, dry_run=dry_run, record_failure=account_logs)

    if verify_if_needed and verifier_cmd and not dry_run:
        verifier_cmd = _conditional_verifier(repo, active_dir, task, verifier_cmd)
    err = _verify_merge_with_telemetry(
        repo, active_dir, task, dry_run, verifier_cmd, simulate_gate, telemetry_file, stages, tel_meta, verifier_dispatch_id=eff_verifier,
    )
    if err is not None:
        return _halt_with_telemetry(task, feature_id, stages, retries, err, tel_meta, repo=repo, telemetry_file=telemetry_file, dry_run=dry_run, record_failure=account_logs)

    return 0, {"status": "DRY_RUN_OK" if dry_run else "MERGED", "task": task, "feature": feature_id,
               "stages": stages, "retries": retries, "telemetry": tel_meta}


# Account only caller-declared task logs, after every pipeline stage.
def _finalize_pipeline_metrics(
    repo: Path, report: dict[str, Any], started: float, telemetry_file: str, dry_run: bool,
    account_logs: bool, log_dirs: list[Path] | None, session_files: list[Path] | None,
) -> None:
    meta = report["telemetry"]
    record = meta.pop("_merge_record", {})
    if meta.get("merged_sha"):
        report["merged_sha"] = meta["merged_sha"]
    sources = list(session_files or [])
    if not sources and not log_dirs and os.environ.get("PED_SESSION_FILE", "").strip():
        sources = [Path(os.environ["PED_SESSION_FILE"])]
    acct = {}
    if not dry_run and (sources or log_dirs):  # Explicit sources opt in directly.
        try:
            acct = token_accountant.account_session_logs(log_dirs=list(log_dirs or []), session_files=sources)
        except (OSError, ValueError) as exc:
            meta["accounting_error"] = str(exc)
    for key in ("tokens_in", "tokens_out", "cache_read_tokens"):
        if key not in meta:
            meta[key] = acct.get(key) if acct.get("completeness", {}).get(key, False) else None
    for key in ("estimated_cost", "turns", "provider", "source_files_scanned"):
        meta[key] = acct.get(key)
    # Costs from only some usage records are not complete task costs.
    if not acct.get("completeness", {}).get("estimated_cost", False):
        meta["estimated_cost"] = None
    # only task-scoped measured usage can be attributed to individual models.
    if acct:
        meta["per_model"] = acct.get("per_model", {})
        meta["per_model_complete"] = acct.get("per_model_complete", False)
    meta["accounting_completeness"] = acct.get("completeness", {})
    meta["accounting_source_errors"] = acct.get("source_errors", [])
    if meta.get("telemetry_error"):
        report["telemetry_error"] = meta["telemetry_error"]
    meta["stage_ms"]["total"] = round((time.perf_counter() - started) * 1000.0, 2)
    if dry_run:
        return
    record.update(meta)
    record.update({"ts": time.strftime("%Y-%m-%dT%H:%M:%S%z"), "task_id": report["task"],
                   "project": repo.name, "feature": report["feature"], "status": report["status"],
                   "retries": report["retries"], "duration_s": round(meta["stage_ms"]["total"] / 1000.0, 3)})
    _append_pipeline_metrics(repo, telemetry_file, record, report)


# Report telemetry write failure without changing the pipeline outcome.
def _append_pipeline_metrics(repo: Path, telemetry_file: str, record: dict[str, Any], report: dict[str, Any]) -> None:
    try:
        destination = (repo / telemetry_file).resolve() if telemetry_file else DEFAULT_TELEMETRY_FILE
        destination.parent.mkdir(parents=True, exist_ok=True)
        with destination.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(record, separators=(",", ":"), ensure_ascii=False) + "\n")
    except (OSError, ValueError, TypeError) as exc:
        report["telemetry_error"] = str(exc)
        report["telemetry"]["telemetry_error"] = str(exc)


# One final metrics row for each real pipeline; dry-runs are isolated.
def _prepare_pipeline_options(options: dict[str, Any], temp_dir: str) -> str:
    if not options["dry_run"]:
        return ""
    if any(options[key] for key in ("builder_cmd", "repair_cmd", "verifier_cmd")):
        return "rehearsal"
    options.update(active_dir_override=Path(temp_dir), simulate_gate=options["simulate_gate"] or ["pass"])
    return "simulation"


# Keep stage execution and final recording at a single boundary.
def run_pipeline(
    repo: Path, task: str, feature_id: str, dry_run: bool = False, max_retries: int = 1,
    builder_cmd: str = "", verifier_cmd: str = "", simulate_gate: list[str] | None = None,
    telemetry_file: str = "", repair_cmd: str = "", spine_backend: str = "python",
    tokens_in: int | None = None, tokens_out: int | None = None,
    cache_read_tokens: int | None = None, prefix_sha: str = "", author_dispatch_id: str = "",
    verifier_dispatch_id: str = "", account_logs: bool = False,
    log_dirs: list[Path] | None = None, session_files: list[Path] | None = None, files: str = "",
    verify_if_needed: bool = False, typecheck: bool = False, require_tools: list[str] | None = None,
) -> tuple[int, dict[str, Any]]:
    options = locals().copy()
    started = time.perf_counter()
    with tempfile.TemporaryDirectory(prefix="ped-run-") as temp_dir:
        dry_run_mode = _prepare_pipeline_options(options, temp_dir)
        try:
            code, report = _run_pipeline(**options)
        except (OSError, ValueError, subprocess.SubprocessError) as exc:
            code, report = _halt(task, feature_id, [], 0, {"stage": "execution", "reason": str(exc)})
            report["telemetry"] = _build_telemetry_meta(
                {}, tokens_in, tokens_out, cache_read_tokens, prefix_sha, author_dispatch_id, verifier_dispatch_id,
            )
        _finalize_pipeline_metrics(repo, report, started, telemetry_file, dry_run, account_logs, log_dirs, session_files)
        if dry_run_mode:
            report["dry_run_mode"] = dry_run_mode
        return code, report


# ordinary successes need one small receipt. Never hide an exception or missing log.
def _run_summary(report: dict[str, Any]) -> dict[str, Any]:
    telemetry = report["telemetry"]
    if (report["status"] != "MERGED" or not report.get("merged_sha") or report.get("telemetry_error")
            or telemetry.get("accounting_error")
            or telemetry.get("accounting_source_errors") or any(s["status"] == "warning" for s in report["stages"])):
        return report
    return {"status": report["status"], "task": report["task"], "feature": report["feature"],
            "merged_sha": report["merged_sha"], "retries": report["retries"], "total_ms": telemetry["stage_ms"]["total"]}


def main() -> int:
    os.environ["RIGLOCK_PED_PROFILE"] = "1"
    ap = argparse.ArgumentParser(description="PED deterministic pipeline runner and parallel planner.")
    ap.add_argument("--repo", required=True, help="Path to target repository.")
    ap.add_argument("--plan-parallel", action="store_true", help="Compute parallel/sequential feature DAG.")
    ap.add_argument("--summary", action="store_true", help="Compact scheduling output or successful merge. Preserve errors and warnings.")
    ap.add_argument("--features", default="", help="Comma-separated feature IDs for --plan-parallel.")
    ap.add_argument("--run", action="store_true", help="Run deterministic pipeline state machine.")
    ap.add_argument("--task", default="", help="Task ID for --run.")
    ap.add_argument("--feature", default="", help="Feature ID for --run.")
    ap.add_argument("--files", default="", help="Explicit comma-separated task files for the context slice.")
    ap.add_argument("--dry-run", action="store_true", help="Isolated simulation; explicit commands rehearse live stages while skipping merge/telemetry.")
    ap.add_argument("--max-retries", type=int, choices=(0, 1), default=1, help="Max Strike self-heal retries (default: 1).")
    ap.add_argument("--builder-cmd", default="", help="Optional shell command for build stage.")
    ap.add_argument("--repair-cmd", default="", help="Optional shell command for Strike-1 self-heal repair.")
    ap.add_argument("--verify-if-needed", action="store_true", help="Run verifier command only if independent review is required.")
    ap.add_argument("--verifier-cmd", default="", help="Optional shell command for verify stage.")
    ap.add_argument("--simulate-gate", default="", help="Comma-separated simulated gate outcomes (e.g. fail,pass).")
    ap.add_argument("--telemetry-file", default="", help="Optional telemetry.jsonl override for merge.")
    ap.add_argument("--spine", choices=["auto", "python", "bitelock"], default="python", help="Gate spine backend.")
    ap.add_argument("--tokens-in", type=int, default=None, help="Optional input token count for telemetry.")
    ap.add_argument("--tokens-out", type=int, default=None, help="Optional output token count for telemetry.")
    ap.add_argument("--cache-read-tokens", type=int, default=None, help="Optional cache read token count.")
    ap.add_argument("--prefix-sha", default="", help="Optional static-prefix SHA for telemetry.")
    ap.add_argument("--author-dispatch-id", default="", help="Author dispatch ID for spawn and anti-self-approval.")
    ap.add_argument("--verifier-dispatch-id", default="", help="Independent verifier dispatch ID for bind-verifier/merge.")
    ap.add_argument("--account-logs", action="store_true", help="Account explicit task logs after completion; PED_SESSION_FILE is a task-dedicated fallback.")
    ap.add_argument("--log-dir", action="append", default=[], help="Optional session log dir for --account-logs.")
    ap.add_argument("--session-file", action="append", default=[], help="Task-dedicated JSONL file; enables final accounting.")
    ap.add_argument("--typecheck", action="store_true", help="Run configured 0-token lint/typecheck toolchain probe.")
    ap.add_argument("--require-tool", action="append", default=[],
                    help="Required tool name for the fail-closed toolchain probe (repeatable).")
    args = ap.parse_args()
    repo = Path(args.repo).resolve()

    # distinguish real gates from simulations before spawning.
    if args.summary and not (args.plan_parallel or args.run):
        ap.error("--summary requires --plan-parallel or --run.")
    if args.simulate_gate and not args.dry_run:
        ap.error("--simulate-gate requires --dry-run.")
    if args.plan_parallel:
        fids = list(dict.fromkeys(f.strip() for f in args.features.split(",") if f.strip()))
        if not fids:
            ap.error("--plan-parallel requires --features f1,f2,...")
        try:
            plan = plan_parallel(repo, fids, summary=args.summary)
        except (FileNotFoundError, ValueError, json.JSONDecodeError) as exc:
            print(json.dumps({"status": "fail", "error": str(exc)}, separators=(",", ":"), ensure_ascii=False),
                  file=sys.stderr)
            return 1
        print(json.dumps(plan, separators=(",", ":"), ensure_ascii=False), flush=True)
        return 0

    if args.run:
        if not args.task.strip() or not args.feature.strip():
            ap.error("--run requires --task <id> and --feature <id>.")
        sim = [s.strip() for s in args.simulate_gate.split(",") if s.strip()] if args.simulate_gate.strip() else None
        code, report = run_pipeline(
            repo=repo, task=args.task.strip(), feature_id=args.feature.strip(), dry_run=args.dry_run,
            max_retries=args.max_retries, builder_cmd=args.builder_cmd, verifier_cmd=args.verifier_cmd,
            simulate_gate=sim, telemetry_file=args.telemetry_file, repair_cmd=args.repair_cmd,
            spine_backend=args.spine, tokens_in=args.tokens_in, tokens_out=args.tokens_out,
            cache_read_tokens=args.cache_read_tokens, prefix_sha=args.prefix_sha,
            author_dispatch_id=args.author_dispatch_id, verifier_dispatch_id=args.verifier_dispatch_id,
            account_logs=args.account_logs,
            log_dirs=[Path(p) for p in args.log_dir] if args.log_dir else None,
            session_files=[Path(p) for p in args.session_file] if args.session_file else None,
            files=args.files, verify_if_needed=args.verify_if_needed,
            typecheck=args.typecheck, require_tools=args.require_tool or None,
        )
        if args.summary:
            report = _run_summary(report)
        print(json.dumps(report, separators=(",", ":"), ensure_ascii=False), flush=True)
        return code

    ap.error("Specify either --plan-parallel or --run.")
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
