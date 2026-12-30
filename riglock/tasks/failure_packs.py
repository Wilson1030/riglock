"""Built-in deterministic Failure Packs for RigLock Stage 2 (v0.5).

Re-exports the shared policy-layer implementation from
``riglock.policy.failure_packs`` so orchestration code keeps its existing
import path while harnesses remain strictly isolated from ``riglock.tasks``.
"""

from __future__ import annotations

from riglock.policy.failure_packs import (
    BUILTIN_PACKS,
    MAX_PACK_SCAN_BYTES,
    PACK_STATE_REL,
    FailurePack,
    PackRule,
    decode_pack_bytes,
    enforced_pack_ids,
    evaluate_enabled_packs_on_text,
    evaluate_pack_on_text,
    evaluate_rules_on_text,
    get_pack,
    is_scannable_text,
    list_packs,
    load_pack_state,
    pack_matches_path,
    pack_state_digest,
    save_pack_state,
    snapshot_pack_state,
)

__all__ = [
    "BUILTIN_PACKS",
    "MAX_PACK_SCAN_BYTES",
    "PACK_STATE_REL",
    "FailurePack",
    "PackRule",
    "decode_pack_bytes",
    "enforced_pack_ids",
    "evaluate_enabled_packs_on_text",
    "evaluate_pack_on_text",
    "evaluate_rules_on_text",
    "get_pack",
    "is_scannable_text",
    "list_packs",
    "load_pack_state",
    "pack_matches_path",
    "pack_state_digest",
    "save_pack_state",
    "snapshot_pack_state",
]
