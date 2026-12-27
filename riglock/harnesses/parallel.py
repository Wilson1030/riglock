from typing import Any
# CHANGED proposed upstream planner
import json
import os
from pathlib import Path

FEATURE_MAP_REL = Path(".project/FEATURE_MAP.json")

def _norm(repo_root: Path, path: str) -> str:
    raw = str(path).strip()
    resolved = Path(repo_root, raw).resolve() if raw else repo_root
    try:
        norm = resolved.relative_to(repo_root).as_posix()
    except ValueError:
        norm = resolved.as_posix()
    return norm.lower() if os.name == "nt" else norm

def _load_features(repo: Path) -> dict[str, dict[str, Any]]:
    fmap_path = repo / FEATURE_MAP_REL
    if not fmap_path.exists():
        raise FileNotFoundError(f"Missing {fmap_path}")
    data = json.loads(fmap_path.read_text(encoding="utf-8"))
    features = data.get("features")
    if not isinstance(features, dict):
        raise ValueError("FEATURE_MAP.json must contain a 'features' object.")
    return features


# Enumerate only feature pairs sharing an indexed resource.
def _indexed_conflicts(feature_ids: list[str], file_sets: dict[str, Any], lock_sets: dict[str, Any]) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    pairs: dict[tuple[int, int], dict[str, set[str]]] = {}
    for key, resources in (("shared_files", file_sets), ("shared_locks", lock_sets)):
        owners: dict[str, list[int]] = {}
        for index, feature in enumerate(feature_ids):
            for resource in resources[feature]:
                for previous in owners.get(resource, []):
                    pair = pairs.setdefault((previous, index), {"shared_files": set(), "shared_locks": set()})
                    pair[key].add(resource)
                owners.setdefault(resource, []).append(index)
    conflicts = []
    adjacency: dict[str, set[str]] = {feature: set() for feature in feature_ids}
    for (left, right), shared in sorted(pairs.items()):
        first, second = feature_ids[left], feature_ids[right]
        adjacency[first].add(second)
        adjacency[second].add(first)
        conflicts.append({"features": [first, second], "shared_files": sorted(shared["shared_files"]),
                          "shared_locks": sorted(shared["shared_locks"])})
    return conflicts, adjacency


# Summary counts unique conflict pairs without materializing pair records.
def _parallel_summary(feature_ids: list[str], file_sets: dict[str, Any], lock_sets: dict[str, Any]) -> dict[str, Any]:
    owners: dict[tuple[str, str], int] = {}
    occupied: dict[tuple[str, str], int] = {}
    groups: list[list[str]] = []
    conflict_count = 0
    for index, feature in enumerate(feature_ids):
        resources = [("file", path) for path in file_sets[feature]] + [("lock", lock) for lock in lock_sets[feature]]
        previous = forbidden = 0
        for resource in resources:
            previous |= owners.get(resource, 0)
            forbidden |= occupied.get(resource, 0)
        conflict_count += previous.bit_count()
        # The least available bit is the original first-fit group.
        group_index = (~forbidden & (forbidden + 1)).bit_length() - 1
        if group_index == len(groups):
            groups.append([])
        groups[group_index].append(feature)
        for resource in resources:
            owners[resource] = owners.get(resource, 0) | (1 << index)
            occupied[resource] = occupied.get(resource, 0) | (1 << group_index)
    return {"status": "ok", "can_run_all_parallel": len(groups) <= 1,
            "parallel_groups": groups, "conflict_count": conflict_count}


def plan_parallel(repo: Path, feature_ids: list[str], summary: bool = False) -> dict[str, Any]:
    """Partition features into parallel waves with strictly disjoint owned_files and shared_locks."""
    deduped = list(dict.fromkeys(f.strip() for f in feature_ids if f.strip()))
    features = _load_features(repo)
    missing = [fid for fid in deduped if fid not in features]
    if missing:
        raise ValueError(f"Unknown feature(s) in FEATURE_MAP.json: {missing}")

    repo_root = repo.resolve()
    file_sets = {fid: {_norm(repo_root, p) for p in features[fid].get("owned_files", [])} for fid in deduped}
    lock_sets = {fid: {str(lk).strip() for lk in features[fid].get("shared_locks", []) if str(lk).strip()}
                 for fid in deduped}
    if summary:  # Keep full conflict records by default.
        return _parallel_summary(deduped, file_sets, lock_sets)
    conflicts, conflict_adj = _indexed_conflicts(deduped, file_sets, lock_sets)

    parallel_groups: list[list[str]] = []
    assigned: dict[str, int] = {}  # Earlier conflicting groups are the only forbidden groups.
    for fid in deduped:
        # Preserve first-fit order without repeatedly scanning group members.
        forbidden = {assigned[other] for other in conflict_adj[fid] if other in assigned}
        group_index = 0
        while group_index in forbidden:
            group_index += 1
        if group_index == len(parallel_groups):
            parallel_groups.append([])
        parallel_groups[group_index].append(fid)
        assigned[fid] = group_index

    return {
        "status": "ok",
        "features": deduped,
        "can_run_all_parallel": len(parallel_groups) <= 1,
        "parallel_groups": parallel_groups,
        "sequential": [fid for fid in deduped if conflict_adj[fid]],
        "conflicts": conflicts,
    }
