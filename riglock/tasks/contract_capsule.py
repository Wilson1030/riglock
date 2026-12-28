"""Pre-Write Contract Capsule (RED -> GREEN proof chain) for Oracle-Direct eligibility.

Wires isolated stub RED verification (``spec_compiler.run_stub_red_check``),
public API signature lock (``spec_compiler.verify_public_signature_lock``),
assertion integrity, and Stage 1's 3-state mutation outcome (``PASS`` /
``FAIL`` / ``UNMEASURED``) into a single signed capsule bound to exact
``head_sha`` / ``tree_sha``.

Any gap, mismatch, tampering, or non-``PASS`` mutation outcome fails closed
and forces escalation to independent audit.
"""

from __future__ import annotations

import hashlib
import json
import os
import subprocess
from collections.abc import Mapping
from pathlib import Path
from typing import Any

from riglock import dispatch
from riglock.policy.env import scrubbed_env
from riglock.tasks import spec_compiler

CAPSULE_SCHEMA = "riglock-contract-capsule-v1"
VALID_MUTATION_STATES: frozenset[str] = frozenset({"PASS", "FAIL", "UNMEASURED"})


def _normalize_mutation_status(value: Any) -> str:
    if isinstance(value, Mapping):
        raw = str(value.get("status") or "").strip().upper()
    else:
        raw = str(value or "").strip().upper()
    if raw in VALID_MUTATION_STATES:
        return raw
    if not raw:
        return "UNMEASURED"
    return raw


def _git_rev(repo: Path, rev: str) -> str:
    proc = subprocess.run(
        ["git", "rev-parse", "--verify", rev],
        cwd=str(repo),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
        env=scrubbed_env(),
    )
    if proc.returncode != 0:
        raise RuntimeError(f"git rev-parse --verify {rev} failed: {(proc.stderr or proc.stdout).strip()}")
    return proc.stdout.strip()


def compute_capsule_sha256(capsule: Mapping[str, Any]) -> str:
    """Compute canonical SHA-256 over capsule fields excluding ``capsule_sha256``."""
    body = {k: v for k, v in capsule.items() if k != "capsule_sha256"}
    canonical = json.dumps(body, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def build_contract_capsule(
    *,
    head_sha: str,
    tree_sha: str,
    risk: str = "fast",
    stub_red: Mapping[str, Any],
    signature_lock: Mapping[str, Any],
    mutation_outcome: str | Mapping[str, Any],
    assertion_preserved: bool = True,
    spec_tests_intact: bool = True,
    behavioral_feature_ids: list[str] | tuple[str, ...] | None = None,
    task_id: str = "",
    key_file: Path | str | None = None,
    repo_root: Path | str | None = None,
) -> dict[str, Any]:
    """Assemble and sign a Pre-Write Contract Capsule."""
    mut_status = _normalize_mutation_status(mutation_outcome)
    mut_payload: dict[str, Any]
    if isinstance(mutation_outcome, Mapping):
        mut_payload = dict(mutation_outcome)
        mut_payload["status"] = mut_status
    else:
        mut_payload = {"status": mut_status}

    red_dict = dict(stub_red)
    sig_dict = dict(signature_lock)
    behavioral = sorted(str(x) for x in (behavioral_feature_ids or ()))

    capsule: dict[str, Any] = {
        "schema": CAPSULE_SCHEMA,
        "task_id": str(task_id),
        "risk": str(risk or "fast").strip().lower(),
        "head_sha": str(head_sha).strip(),
        "tree_sha": str(tree_sha).strip(),
        "behavioral_feature_ids": behavioral,
        "stub_red": red_dict,
        "signature_lock": sig_dict,
        "assertion_integrity": {
            "assertion_preserved": bool(assertion_preserved),
            "spec_tests_intact": bool(spec_tests_intact),
        },
        "mutation": mut_payload,
    }
    if key_file is not None:
        resolved_repo = Path(repo_root).expanduser().resolve() if repo_root is not None else None
        capsule["hmac_sha256"] = dispatch.sign_record(
            capsule, key_file=key_file, repo_root=resolved_repo, kind="contract_capsule"
        )
    capsule["capsule_sha256"] = compute_capsule_sha256(capsule)
    return capsule


def build_contract_capsule_from_repo(
    repo: str | Path,
    contract: Mapping[str, Any],
    *,
    mutation_outcome: str | Mapping[str, Any],
    signature_snapshot: Mapping[str, Any] | None = None,
    assertion_preserved: bool = True,
    spec_tests_intact: bool = True,
    risk: str = "fast",
    task_id: str = "",
    key_file: Path | str | None = None,
    timeout: float = 60.0,
) -> dict[str, Any]:
    """Run stub RED check and signature lock against *repo* and return a signed capsule."""
    root = Path(repo).expanduser().resolve()
    head_sha = _git_rev(root, "HEAD")
    tree_sha = _git_rev(root, "HEAD^{tree}")

    features = contract.get("features")
    behavioral_ids: list[str] = []
    if isinstance(features, Mapping):
        behavioral_ids = sorted(
            str(fid) for fid, feat in features.items()
            if isinstance(feat, Mapping) and bool(feat.get("behavioral"))
        )

    stub_red = spec_compiler.run_stub_red_check(root, contract, timeout=timeout)
    if signature_snapshot is not None:
        signature_lock = spec_compiler.verify_public_signature_lock(root, signature_snapshot)
    else:
        signature_lock = {
            "status": "fail",
            "violations": [{
                "rule_id": "SIGNATURE_SNAPSHOT_MISSING",
                "reason": "Public signature snapshot is required for Pre-Write Contract Capsule.",
            }],
        }

    return build_contract_capsule(
        head_sha=head_sha,
        tree_sha=tree_sha,
        risk=risk,
        stub_red=stub_red,
        signature_lock=signature_lock,
        mutation_outcome=mutation_outcome,
        assertion_preserved=assertion_preserved,
        spec_tests_intact=spec_tests_intact,
        behavioral_feature_ids=behavioral_ids,
        task_id=task_id,
        key_file=key_file,
        repo_root=root,
    )


def _verify_hmac(
    capsule: Mapping[str, Any],
    *,
    key_file: Path | str | None,
    repo_root: Path | str | None,
    require_hmac: bool,
) -> tuple[str, str]:
    sig = capsule.get("hmac_sha256")
    resolved_repo = Path(repo_root).expanduser().resolve() if repo_root is not None else None
    key_path = dispatch.resolve_hmac_key_file(key_file)
    try:
        has_key = dispatch.validate_hmac_key(key_path, resolved_repo) is not None
    except dispatch.DispatchError as exc:
        return "fail", f"Coordinator HMAC key error: {exc}"

    if not has_key:
        if require_hmac or sig or key_file is not None or os.getenv("RIGLOCK_HMAC_KEY_FILE") or os.getenv("PED_HMAC_KEY_FILE"):
            return "fail", "Coordinator HMAC key unavailable."
        return "skipped", "No coordinator HMAC key configured."
    if not sig:
        return "fail", "Contract capsule is missing required hmac_sha256 signature."
    if not isinstance(sig, str):
        return "fail", "Contract capsule hmac_sha256 must be a string."

    unsigned = {k: v for k, v in capsule.items() if k not in {"capsule_sha256", "hmac_sha256"}}
    try:
        if not dispatch.verify_record(unsigned, sig, key_file=key_path, repo_root=resolved_repo, kind="contract_capsule"):
            return "fail", "Contract capsule HMAC signature verification failed."
    except dispatch.DispatchError as exc:
        return "fail", f"Coordinator HMAC verification failed: {exc}"
    return "pass", "ok"


def verify_contract_capsule(
    capsule: Any,
    *,
    expected_head_sha: str = "",
    expected_tree_sha: str = "",
    key_file: Path | str | None = None,
    repo_root: Path | str | None = None,
    require_hmac: bool = False,
) -> dict[str, Any]:
    """Verify integrity and Oracle-Direct eligibility of a Pre-Write Contract Capsule.

    Fails closed: any missing proof, hash/HMAC tampering, HEAD/tree mismatch,
    broken signature lock, lost assertions, or non-``PASS`` mutation outcome
    disables ``oracle_direct_eligible`` and sets ``escalate_to_audit=True``.
    """
    reasons: list[str] = []
    if not isinstance(capsule, Mapping):
        return {
            "valid": False,
            "oracle_direct_eligible": False,
            "escalate_to_audit": True,
            "hmac_status": "fail",
            "reasons": ["Contract capsule must be a JSON object."],
        }

    if capsule.get("schema") != CAPSULE_SCHEMA:
        reasons.append(f"Expected schema {CAPSULE_SCHEMA!r}, got {capsule.get('schema')!r}.")

    recorded_sha = str(capsule.get("capsule_sha256") or "")
    expected_sha = compute_capsule_sha256(capsule)
    if not recorded_sha or recorded_sha != expected_sha:
        reasons.append("Contract capsule SHA-256 mismatch (capsule may be tampered).")

    head_sha = str(capsule.get("head_sha") or "").strip()
    tree_sha = str(capsule.get("tree_sha") or "").strip()
    if not head_sha:
        reasons.append("Contract capsule is missing head_sha.")
    if not tree_sha:
        reasons.append("Contract capsule is missing tree_sha.")
    if expected_head_sha and head_sha != expected_head_sha.strip():
        reasons.append("Contract capsule head_sha does not match expected HEAD.")
    if expected_tree_sha and tree_sha != expected_tree_sha.strip():
        reasons.append("Contract capsule tree_sha does not match expected tree hash.")

    hmac_status, hmac_reason = _verify_hmac(
        capsule, key_file=key_file, repo_root=repo_root, require_hmac=require_hmac
    )
    if hmac_status == "fail":
        reasons.append(hmac_reason)

    risk = str(capsule.get("risk") or "").strip().lower()
    if risk == "high":
        reasons.append("High-risk change cannot use Oracle-Direct fast-path; independent audit required.")

    # RED proof check
    stub_red = capsule.get("stub_red")
    if not isinstance(stub_red, Mapping):
        reasons.append("Missing stub_red verification block.")
    else:
        if stub_red.get("status") != "pass":
            reasons.append("Stub RED verification did not pass.")
        red_violations = stub_red.get("violations")
        if isinstance(red_violations, list) and red_violations:
            reasons.append("Stub RED verification recorded violations.")
        red_results = stub_red.get("results")
        behavioral = capsule.get("behavioral_feature_ids")
        if isinstance(behavioral, list) and behavioral:
            if not isinstance(red_results, Mapping):
                reasons.append("Missing RED results for behavioral features.")
            else:
                for fid in behavioral:
                    entry = red_results.get(str(fid))
                    if not isinstance(entry, Mapping) or entry.get("red") is not True:
                        reasons.append(f"Behavioral feature '{fid}' lacks verified RED proof.")

    # Signature lock check
    sig_lock = capsule.get("signature_lock")
    if not isinstance(sig_lock, Mapping):
        reasons.append("Missing signature_lock verification block.")
    else:
        if sig_lock.get("status") != "pass":
            reasons.append("Public signature lock verification did not pass.")
        sig_violations = sig_lock.get("violations")
        if isinstance(sig_violations, list) and sig_violations:
            reasons.append("Public signature lock recorded violations.")

    # Assertion integrity check
    integrity = capsule.get("assertion_integrity")
    if not isinstance(integrity, Mapping):
        reasons.append("Missing assertion_integrity block.")
    else:
        if integrity.get("assertion_preserved") is not True:
            reasons.append("Assertion preservation check failed.")
        if integrity.get("spec_tests_intact") is not True:
            reasons.append("Spec test integrity check failed.")

    # 3-state mutation outcome check (only PASS is accepted for Oracle-Direct)
    mutation = capsule.get("mutation")
    mut_status = _normalize_mutation_status(mutation)
    if mut_status != "PASS":
        reasons.append(f"Mutation outcome is {mut_status!r}; Oracle-Direct requires 'PASS'.")

    eligible = len(reasons) == 0
    return {
        "valid": eligible,
        "oracle_direct_eligible": eligible,
        "escalate_to_audit": not eligible,
        "hmac_status": hmac_status,
        "reasons": reasons,
    }


def evaluate_oracle_direct(
    capsule: Any,
    *,
    expected_head_sha: str = "",
    expected_tree_sha: str = "",
    key_file: Path | str | None = None,
    repo_root: Path | str | None = None,
    require_hmac: bool = False,
) -> dict[str, Any]:
    """Alias returning the fail-closed Oracle-Direct decision dictionary."""
    return verify_contract_capsule(
        capsule,
        expected_head_sha=expected_head_sha,
        expected_tree_sha=expected_tree_sha,
        key_file=key_file,
        repo_root=repo_root,
        require_hmac=require_hmac,
    )


def attach_capsule_to_proof_envelope(
    envelope: Mapping[str, Any],
    capsule: Any,
    *,
    key_file: Path | str | None = None,
    repo_root: Path | str | None = None,
    require_hmac: bool = False,
) -> dict[str, Any]:
    """Bind a Pre-Write Contract Capsule to a Proof Envelope, failing closed.

    Demotes ``oracle_direct`` to ``False`` whenever the capsule fails
    verification, mismatches ``head_sha``/``tree_sha``, or has any gap.
    """
    from riglock.tasks import proof as proof_mod

    result = verify_contract_capsule(
        capsule,
        expected_head_sha=str(envelope.get("head_sha") or ""),
        expected_tree_sha=str(envelope.get("tree_sha") or ""),
        key_file=key_file,
        repo_root=repo_root,
        require_hmac=require_hmac,
    )
    updated = dict(envelope)
    if updated.get("oracle_direct") and not result["oracle_direct_eligible"]:
        updated["oracle_direct"] = False
        updated["proof_classification"] = "unmeasured"
    updated["contract_capsule"] = {
        "capsule_sha256": str(capsule.get("capsule_sha256") or "") if isinstance(capsule, Mapping) else "",
        "oracle_direct_eligible": bool(result["oracle_direct_eligible"]),
        "escalate_to_audit": bool(result["escalate_to_audit"]),
        "hmac_status": result["hmac_status"],
        "reasons": list(result["reasons"]),
    }
    updated["proof_sha256"] = proof_mod.compute_proof_sha256(updated)
    return updated
