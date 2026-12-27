# Differential parity and traversal-pruning regressions with temporary fixtures.
import json
import os
from pathlib import Path
import random
import tempfile
from typing import Any
import unittest
from unittest.mock import patch

from riglock.harnesses import parallel as ped_runner



def _original_plan(repo: Path, requested: list[str], features: dict[str, Any]) -> dict[str, Any]:
    ids = list(dict.fromkeys(feature.strip() for feature in requested if feature.strip()))
    files = {feature: {ped_runner._norm(repo.resolve(), path) for path in features[feature].get("owned_files", [])}
             for feature in ids}
    locks = {feature: {str(lock).strip() for lock in features[feature].get("shared_locks", []) if str(lock).strip()}
             for feature in ids}
    conflicts = []
    adjacency: dict[str, set[str]] = {feature: set() for feature in ids}
    for index, first in enumerate(ids):
        for second in ids[index + 1:]:
            shared_files, shared_locks = sorted(files[first] & files[second]), sorted(locks[first] & locks[second])
            if shared_files or shared_locks:
                adjacency[first].add(second)
                adjacency[second].add(first)
                conflicts.append({"features": [first, second], "shared_files": shared_files, "shared_locks": shared_locks})
    groups: list[list[str]] = []
    for feature in ids:
        for group in groups:
            if not any(other in adjacency[feature] for other in group):
                group.append(feature)
                break
        else:
            groups.append([feature])
    return {"status": "ok", "features": ids, "can_run_all_parallel": len(groups) <= 1,
            "parallel_groups": groups, "sequential": [feature for feature in ids if adjacency[feature]],
            "conflicts": conflicts}


def _write_map(repo: Path, features: dict[str, Any]) -> None:
    destination = repo / ped_runner.FEATURE_MAP_REL
    destination.parent.mkdir(parents=True, exist_ok=True)
    destination.write_text(json.dumps({"features": features}), encoding="utf-8")


class PlanEfficiencyTests(unittest.TestCase):
    def _assert_parity(self, repo: Path, requested: list[str], features: dict[str, Any]) -> None:
        _write_map(repo, features)
        expected = _original_plan(repo, requested, features)
        self.assertEqual(ped_runner.plan_parallel(repo, requested), expected)
        summary = {key: expected[key] for key in ("status", "can_run_all_parallel", "parallel_groups")}
        summary["conflict_count"] = len(expected["conflicts"])
        self.assertEqual(ped_runner.plan_parallel(repo, requested, summary=True), summary)

    def test_randomized_exact_parity(self) -> None:
        rng = random.Random(20261213)
        with tempfile.TemporaryDirectory() as td:
            repo = Path(td)
            for _ in range(80):
                ids = [f"feature_{number}" for number in range(rng.randrange(0, 18))]
                rng.shuffle(ids)
                features = {feature: {"owned_files": rng.choices(["a.py", "pkg/b.py", "./a.py", "c.py"], k=rng.randrange(5)),
                                     "shared_locks": rng.choices(["one", "two", " one ", ""], k=rng.randrange(4))}
                            for feature in ids}
                requested = ["", *ids, " ", *ids[:2]]
                self._assert_parity(repo, requested, features)

    def test_conflict_order_aliases_namespace_and_windows_case(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            repo = Path(td)
            features = {"z": {"owned_files": ["a.py", "pkg/../a.py", "a.py"], "shared_locks": ["x", "y"]},
                        "a": {"owned_files": [str(repo / "a.py")], "shared_locks": ["y", " x "]},
                        "c": {"owned_files": ["A.py"], "shared_locks": ["a.py"]},
                        "b": {"owned_files": ["b.py"], "shared_locks": ["x"]}}
            self._assert_parity(repo, ["z", "a", "c", "b", "z"], features)
            result = ped_runner.plan_parallel(repo, ["z", "a", "c", "b"])
            pairs = [entry["features"] for entry in result["conflicts"]]
            self.assertEqual(["z", "c"] in pairs, os.name == "nt")
            if os.name != "nt":
                self.assertEqual(pairs, [["z", "a"], ["z", "b"], ["a", "b"]])

    def test_empty_disjoint_dense_and_first_fit_controls(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            repo = Path(td)
            self._assert_parity(repo, [], {})
            self._assert_parity(repo, ["a", "b"], {"a": {}, "b": {}})
            dense = {str(index): {"owned_files": ["shared.py"], "shared_locks": ["same"]} for index in range(20)}
            self._assert_parity(repo, list(reversed(dense)), dense)
            features = {"a": {"shared_locks": ["ab"]}, "b": {"shared_locks": ["ab", "bc"]},
                        "c": {"shared_locks": ["bc"]}, "d": {"owned_files": ["different.py"]}}
            self._assert_parity(repo, ["a", "b", "c", "d"], features)
            self.assertEqual(ped_runner.plan_parallel(repo, ["a", "b", "c", "d"])["parallel_groups"],
                             [["a", "c", "d"], ["b"]])

    def test_summary_does_not_materialize_conflicts_and_map_is_not_cached(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            repo = Path(td)
            _write_map(repo, {"a": {"shared_locks": ["lock"]}, "b": {"shared_locks": ["lock"]}})
            with patch.object(ped_runner, "_indexed_conflicts", side_effect=AssertionError("full conflicts requested")):
                self.assertEqual(ped_runner.plan_parallel(repo, ["a", "b"], summary=True)["conflict_count"], 1)
                _write_map(repo, {"a": {}, "b": {}})
                self.assertEqual(ped_runner.plan_parallel(repo, ["a", "b"], summary=True)["conflict_count"], 0)

    def test_unknown_features_preserve_validation(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            repo = Path(td)
            _write_map(repo, {"known": {}})
            for summary in (False, True):
                with self.assertRaisesRegex(ValueError, "Unknown feature"):
                    ped_runner.plan_parallel(repo, ["unknown"], summary=summary)
