#!/usr/bin/env python3
"""Controlled Recursive Self-Improvement (RSI) Engine for PED v4.0.

Subcommands:
  propose       Inspect project RISK_POLICY / evidence / telemetry and emit proposals to EVOLUTION_QUEUE.jsonl
  prove         Red/Green Proof-of-Bite gate for a candidate check command against failing & passing fixtures
  prune-report  Analyze telemetry.jsonl for high-latency or zero-hit rules/stages
  check-apply   Verify whether a proposal is blocked by constitutional safety lock
"""

from __future__ import annotations
from typing import Any

import argparse
import json
import os
import subprocess
from datetime import datetime
from pathlib import Path

DEPT_DIR = Path(os.environ.get("RIGLOCK_HOME") or Path.home() / ".riglock")
DEFAULT_QUEUE = DEPT_DIR / "EVOLUTION_QUEUE.jsonl"
DEFAULT_TELEMETRY = DEPT_DIR / "telemetry.jsonl"
CONSTITUTIONAL_FILES = ("soul.md", "charter.md", "ped_manifest.json")
RELAX_KEYWORDS = (
    "relax", "disable", "bypass", "skip", "remove_rule", "loosen",
    "allow_existing_test_modification", "disable_gate", "ignore_cjk",
    "max_function_lines", "max_cyclomatic_complexity", "max_nesting_depth",
    "loc_budget", "max_files_changed", "max_lines_changed", "widen",
    "allowed_paths", "allow_new_tests_in_fast_path",
)


def _canonical_path_lower(path_str: str) -> str:
    norm = os.path.normcase(os.path.normpath(path_str.strip()))
    return norm.replace("\\", "/").lower()


def requires_constitutional_signoff(
    target_path: str, action: str = "", summary: str = "", candidate_rule: dict[str, Any] | None = None,
) -> bool:
    """Return True if proposal touches constitutional files or relaxes security/gate checks."""
    norm = _canonical_path_lower(target_path)
    base = norm.rsplit("/", 1)[-1]
    if base in CONSTITUTIONAL_FILES or any(norm.endswith(f"/{cf}") or norm == cf for cf in CONSTITUTIONAL_FILES):
        return True
    rule_blob = json.dumps(candidate_rule or {}, sort_keys=True)
    blob = f"{action} {summary} {rule_blob}".lower()
    return any(kw in blob for kw in RELAX_KEYWORDS)


def build_proposal(
    project: str,
    proposal_id: str,
    target_path: str,
    action: str,
    summary: str,
    candidate_rule: dict[str, Any] | None = None,
    source_evidence: str = "",
) -> dict[str, Any]:
    """Construct a structured RSI evolution proposal with constitutional safety lock."""
    locked = requires_constitutional_signoff(target_path, action, summary, candidate_rule)
    return {
        "ts": datetime.now().astimezone().isoformat(timespec="seconds"),
        "proposal_id": proposal_id,
        "project": project,
        "target_path": target_path.replace("\\", "/"),
        "action": action,
        "summary": summary,
        "candidate_rule": candidate_rule or {},
        "source_evidence": source_evidence,
        "requires_human_signoff": locked,
        "auto_apply_blocked": locked,
        "status": "pending_human_signoff" if locked else "queued",
    }


def cmd_propose(args: argparse.Namespace) -> int:
    repo = Path(args.repo).resolve()
    queue_path = Path(args.queue).resolve() if args.queue else DEFAULT_QUEUE
    policy_path = repo / ".project" / "RISK_POLICY.json"
    evidence_dir = repo / ".project" / "03_EVIDENCE"
    proposals: list[dict[str, Any]] = []

    if args.proposal_id and args.target_path:
        proposals.append(build_proposal(
            project=repo.name,
            proposal_id=args.proposal_id,
            target_path=args.target_path,
            action=args.action or "add_rule",
            summary=args.summary or f"Proposal {args.proposal_id} for {repo.name}",
            source_evidence=str(policy_path),
        ))
    else:
        policy = json.loads(policy_path.read_text(encoding="utf-8")) if policy_path.is_file() else {}
        rules = policy.get("custom_diff_rules", []) if isinstance(policy, dict) else []
        if not rules:
            proposals.append(build_proposal(
                project=repo.name,
                proposal_id=f"{repo.name}-add-custom-diff-rules",
                target_path=".project/RISK_POLICY.json",
                action="add_rule",
                summary="Project has zero custom_diff_rules; consider promoting recurring lint/contract checks.",
                source_evidence=str(policy_path),
            ))
        if evidence_dir.is_dir():
            for ev in sorted(evidence_dir.glob("*.json")):
                try:
                    data = json.loads(ev.read_text(encoding="utf-8"))
                except (OSError, json.JSONDecodeError):
                    continue
                if isinstance(data, dict) and data.get("exit_code", 0) != 0:
                    proposals.append(build_proposal(
                        project=repo.name,
                        proposal_id=f"{repo.name}-intercept-{ev.stem}",
                        target_path=".project/RISK_POLICY.json",
                        action="promote_1_strike_rule",
                        summary=f"Intercept recurring failure observed in {ev.name} (exit_code={data.get('exit_code')}).",
                        source_evidence=str(ev),
                    ))

    queue_path.parent.mkdir(parents=True, exist_ok=True)
    with queue_path.open("a", encoding="utf-8") as fh:
        for prop in proposals:
            fh.write(json.dumps(prop, separators=(",", ":"), ensure_ascii=False) + "\n")

    print(json.dumps({"status": "ok", "queue": str(queue_path), "proposals_added": len(proposals), "proposals": proposals},
                     separators=(",", ":"), ensure_ascii=False), flush=True)
    return 0


def prove_rule(cmd_template: str, fail_fixture: Path, pass_fixture: Path, cwd: Path) -> dict[str, Any]:
    """Run Red/Green Proof-of-Bite: fail_fixture MUST exit non-zero; pass_fixture MUST exit 0."""
    def _run(fixture: Path) -> subprocess.CompletedProcess[str]:
        cmd = cmd_template.replace("{FIXTURE}", str(fixture))
        return subprocess.run(cmd, cwd=str(cwd), shell=True, capture_output=True, text=True, encoding="utf-8", errors="replace")

    red = _run(fail_fixture)
    green = _run(pass_fixture)
    red_ok = red.returncode != 0
    green_ok = green.returncode == 0
    passed = red_ok and green_ok
    return {
        "status": "pass" if passed else "fail",
        "proof_of_bite": passed,
        "red_fixture": str(fail_fixture),
        "red_exit_code": red.returncode,
        "red_ok": red_ok,
        "green_fixture": str(pass_fixture),
        "green_exit_code": green.returncode,
        "green_ok": green_ok,
    }


def cmd_prove(args: argparse.Namespace) -> int:
    result = prove_rule(
        cmd_template=args.cmd,
        fail_fixture=Path(args.fail_fixture).resolve(),
        pass_fixture=Path(args.pass_fixture).resolve(),
        cwd=Path(args.cwd).resolve(),
    )
    print(json.dumps(result, separators=(",", ":"), ensure_ascii=False), flush=True)
    return 0 if result["proof_of_bite"] else 1


def prune_report(telemetry_path: Path, latency_threshold_ms: float = 5000.0) -> dict[str, Any]:
    """Analyze telemetry.jsonl for high-latency stages and zero-hit / low-value rules."""
    if not telemetry_path.is_file():
        return {"status": "ok", "records": 0, "high_latency_stages": [], "zero_hit_rules": []}

    records: list[dict[str, Any]] = []
    for ln in telemetry_path.read_text(encoding="utf-8", errors="replace").splitlines():
        ln = ln.strip()
        if not ln:
            continue
        try:
            records.append(json.loads(ln))
        except json.JSONDecodeError:
            continue

    stage_totals: dict[str, list[float]] = {}
    rule_hits: dict[str, int] = {}
    for rec in records:
        stage_ms = rec.get("stage_ms")
        if isinstance(stage_ms, dict):
            for st, ms in stage_ms.items():
                if st != "total" and isinstance(ms, (int, float)):
                    stage_totals.setdefault(st, []).append(float(ms))
        hits = rec.get("rule_hits")
        if isinstance(hits, dict):
            for rid, cnt in hits.items():
                if isinstance(cnt, int):
                    rule_hits[rid] = rule_hits.get(rid, 0) + cnt

    high_latency = [
        {"stage": st, "avg_ms": round(sum(vals) / len(vals), 2), "samples": len(vals)}
        for st, vals in sorted(stage_totals.items())
        if (sum(vals) / len(vals)) >= latency_threshold_ms
    ]
    zero_hits = sorted(rid for rid, cnt in rule_hits.items() if cnt == 0)
    return {
        "status": "ok",
        "records": len(records),
        "high_latency_stages": high_latency,
        "zero_hit_rules": zero_hits,
    }


def cmd_prune_report(args: argparse.Namespace) -> int:
    tpath = Path(args.telemetry).resolve() if args.telemetry else DEFAULT_TELEMETRY
    rep = prune_report(tpath, latency_threshold_ms=args.latency_ms)
    print(json.dumps(rep, separators=(",", ":"), ensure_ascii=False), flush=True)
    return 0


def cmd_check_apply(args: argparse.Namespace) -> int:
    prop = json.loads(Path(args.proposal_file).read_text(encoding="utf-8"))
    locked = bool(prop.get("requires_human_signoff")) or requires_constitutional_signoff(
        str(prop.get("target_path", "")), str(prop.get("action", "")), str(prop.get("summary", "")),
        prop.get("candidate_rule") if isinstance(prop.get("candidate_rule"), dict) else None,
    )
    if locked and not args.human_signoff:
        print(json.dumps({
            "status": "blocked",
            "reason": "CONSTITUTIONAL_SAFETY_LOCK",
            "requires_human_signoff": True,
        }, separators=(",", ":"), ensure_ascii=False), flush=True)
        return 1
    print(json.dumps({"status": "ok", "auto_apply_allowed": not locked or args.human_signoff},
                     separators=(",", ":"), ensure_ascii=False), flush=True)
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description="PED v4.0 Controlled RSI Engine.")
    sub = ap.add_subparsers(dest="subcmd", required=True)

    p_prop = sub.add_parser("propose", help="Emit structured evolution proposals to EVOLUTION_QUEUE.jsonl.")
    p_prop.add_argument("--repo", required=True, help="Target repository path.")
    p_prop.add_argument("--queue", default="", help="Override EVOLUTION_QUEUE.jsonl path.")
    p_prop.add_argument("--proposal-id", default="", help="Optional explicit proposal ID.")
    p_prop.add_argument("--target-path", default="", help="Optional explicit target file path.")
    p_prop.add_argument("--action", default="", help="Optional explicit action.")
    p_prop.add_argument("--summary", default="", help="Optional explicit summary.")

    p_prove = sub.add_parser("prove", help="Red/Green Proof-of-Bite check for a candidate rule command.")
    p_prove.add_argument("--cmd", required=True, help="Command template containing {FIXTURE}.")
    p_prove.add_argument("--fail-fixture", required=True, help="Path to failing fixture (must exit non-zero).")
    p_prove.add_argument("--pass-fixture", required=True, help="Path to passing fixture (must exit 0).")
    p_prove.add_argument("--cwd", default=".", help="Working directory.")

    p_prune = sub.add_parser("prune-report", help="Analyze telemetry.jsonl for high-latency or zero-hit rules.")
    p_prune.add_argument("--telemetry", default="", help="Path to telemetry.jsonl.")
    p_prune.add_argument("--latency-ms", type=float, default=5000.0, help="Latency threshold in ms.")

    p_apply = sub.add_parser("check-apply", help="Enforce constitutional safety lock on a proposal JSON file.")
    p_apply.add_argument("--proposal-file", required=True, help="Path to proposal JSON.")
    p_apply.add_argument("--human-signoff", action="store_true", help="Explicit human sign-off flag.")

    args = ap.parse_args()
    if args.subcmd == "propose":
        return cmd_propose(args)
    if args.subcmd == "prove":
        return cmd_prove(args)
    if args.subcmd == "prune-report":
        return cmd_prune_report(args)
    return cmd_check_apply(args)


if __name__ == "__main__":
    raise SystemExit(main())
