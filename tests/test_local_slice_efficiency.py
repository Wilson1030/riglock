#!/usr/bin/env python3
"""Offline equivalence, cache-lifetime and bounded-rendering regressions."""

# All source fixtures and mappings are created in temporary directories.
from __future__ import annotations

import ast
import hashlib
import json
import tempfile
import unittest
from pathlib import Path
from typing import Any
from unittest.mock import patch

from riglock.harnesses import context_slice

# Fixed snapshots captured from the pre-change implementation; no release-time dependencies.
FEATURE_GOLDENS = (
    "855685fb874bc8517289d3ec7e56133abfe20bc215ad7a7f232201480af1a7db",
    "5a2341d29d7ea2a80b09640a7fb8cd9894043612f1cd8f3f172313ce405f0397",
    "59a9a256c1780285c6efdd7dd23280d46ac886c7e6b423b52033c527be93ccb8",
    "2e3a0d8de76a3ec0f1b64e7dafc4ffbbe1736a804520e7e9b1a97e2d8c6e655c",
)


# Canonical JSON preserves list boundaries and exact rendered whitespace in each snapshot.
def _digest(value: Any) -> str:
    raw = json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def _feature(entries: list[str] | None = None) -> dict[str, Any]:
    return {"summary": "Local source fixture", "risk_tier": "standard", "owned_files": ["module.py"],
            "entrypoints": ["module.py:first", "module.py:second", "module.py:Worker.run"] if entries is None else entries,
            "prerequisites": ["keep inputs stable"], "invariants": ["exact source"], "gotchas": ["bounded output"]}


def _fixture(root: Path) -> dict[str, Any]:
    (root / "module.py").write_text("def first(x):\n    return x + 1\n\ndef second(x):\n    return first(x) * 2\n\n"
                                    "class Worker:\n    def run(self):\n        return second(3)\n", encoding="utf-8")
    (root / "caller.py").write_text("from module import first\n\ndef use():\n    return first(5)\n", encoding="utf-8")
    (root / "notes.md").write_text("\n".join(f"line {i}" for i in range(60)), encoding="utf-8", newline="\n")
    (root / ".project").mkdir()
    feat = _feature()
    _write_map(root, {"sample": feat})
    return feat


def _write_map(root: Path, features: dict[str, Any]) -> None:
    (root / ".project/FEATURE_MAP.json").write_text(json.dumps({"version": 1, "features": features}), encoding="utf-8")


@patch.dict("os.environ", {"RIGLOCK_PED_PROFILE":"1"})
class SliceEfficiencyTests(unittest.TestCase):
    def test_feature_and_fallback_outputs_match_goldens_at_every_budget_boundary(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            _fixture(root)
            cases = [_feature(), _feature([]), _feature(["module.py:absent", "notes.md", "missing.py"]),
                     _feature(["./module.py:first", "module.py:first", "module.py:second"])]
            for index, feat in enumerate(cases):
                _write_map(root, {"sample": feat})
                # Each fixed digest covers validation plus every original rendering/budget case.
                budgets = (1, 2, 6, 7, 8, 9, 10, 12, 20, 30, 60, 2000)
                targets = ["module.py", "notes.md", "missing.py", "module.py"]
                snapshot = {"validation": context_slice.validate_feature_map(root),
                            "feature": [context_slice.build_feature_slice(root, "sample", b) for b in budgets],
                            "fallback": [context_slice.build_fallback_slice(root, targets, "sample", b) for b in budgets]}
                with self.subTest(entries=feat["entrypoints"]):
                    self.assertEqual(_digest(snapshot), FEATURE_GOLDENS[index])

    def test_long_contract_and_invalid_source_render_match_golden(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            _fixture(root)
            (root / "broken.py").write_text("def broken(:\n", encoding="utf-8")
            feat = _feature(["broken.py:broken", "module.py:first"])
            feat["summary"] = "\n".join(f"contract line {i}" for i in range(20))
            actual = [context_slice._render_feature(root, "sample", feat, b) for b in (1, 9, 25, 40, 2000)]
            self.assertEqual(_digest(actual), "7a617c279540493fbd5272b64363bdfa78f7ae95f054a76db3f78c08debbb2b6")

    def test_compact_output_matches_goldens_and_skips_invisible_outlines(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            _fixture(root)
            (root / "large.py").write_text("\n".join(f"def f{i}():\n    return {i}\n" for i in range(100)), encoding="utf-8")
            targets = ["large.py", "module.py", "notes.md"]
            with patch.object(context_slice, "_outline", wraps=context_slice._outline) as outline:
                actual = context_slice._dispatch_slice(root, targets, "sample", {}, 200)
            self.assertEqual(_digest(actual), "2cdd0531dadc01c496e44c6099c9ee269da89dc13967e9d8c6b32e80a54e0265")
            self.assertEqual(outline.call_count, 1)
            rendered_list = [context_slice._dispatch_slice(root, ["module.py", "notes.md"], "sample", {}, b) for b in (10, 30, 64, 200)]
            self.assertEqual(_digest(rendered_list), "90cba5c25568f98430982f9f36fbab2fd243c83bdbf522ee593fe0910fb58ab6")

    def test_validation_parses_shared_source_once_and_refreshes_next_call(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            _fixture(root)
            _write_map(root, {"first": _feature(), "second": _feature(["./module.py:first", "module.py:second"])})
            original = ast.parse
            with patch.object(ast, "parse", wraps=original) as parse:
                self.assertEqual(context_slice.validate_feature_map(root), [])
            self.assertEqual(parse.call_count, 1)
            (root / "module.py").write_text("def replacement():\n    return 1\n", encoding="utf-8")
            with patch.object(ast, "parse", wraps=original) as parse:
                violations = context_slice.validate_feature_map(root)
            self.assertEqual(parse.call_count, 1)
            self.assertTrue(violations)
            self.assertTrue(all(v["rule_id"] == "FEATURE_MAP_STALE_SYMBOL" for v in violations))

    def test_caller_scan_retains_only_reusable_sources(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            _fixture(root)
            cache: dict[Path, tuple[list[str], ast.Module | SyntaxError]] = {}
            hits = context_slice.find_reverse_callers(root, ["module.py"], cache)
            self.assertTrue(hits)
            self.assertEqual(list(cache), [(root / "module.py").resolve()])
            with patch.object(context_slice, "find_reverse_callers", side_effect=AssertionError):
                text = context_slice.build_feature_slice(root, "sample", compact=True)
                self.assertIn("callers not scanned", text)
                with self.assertRaisesRegex(ValueError, "mapped feature"):
                    context_slice.build_feature_slice(root, "missing", compact=True)

    def test_feature_render_parses_once_per_file_and_refreshes_between_calls(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            feat = _fixture(root)
            original = ast.parse
            with patch.object(ast, "parse", wraps=original) as parse:
                actual = context_slice._render_feature(root, "sample", feat, 2000)
            self.assertEqual(_digest(actual), "de8354d7ad454acc8709c182edd164961c7a7f6a6e85346e44ae6951a8f4e62c")
            self.assertEqual(parse.call_count, 2)
            path = root / "module.py"
            path.write_text(path.read_text().replace("return x + 1", "return x + 7"), encoding="utf-8")
            fresh = context_slice._render_feature(root, "sample", feat, 2000)
            self.assertNotEqual(fresh, actual)
            self.assertIn("return x + 7", fresh)
            self.assertEqual(_digest(fresh), "9b1da32574a9aa2efdc07911408c9c8171fa2271a52a6b65f4b7ce5d3c455f87")

    def test_truncated_feature_and_fallback_do_not_parse_hidden_sources(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            feat = _fixture(root)
            with patch.object(context_slice, "_parsed_python", side_effect=AssertionError("source must stay unread")):
                self.assertEqual(context_slice._render_feature(root, "sample", feat, 1), "# Feature Slice: sample\n")
            with patch.object(Path, "read_text", side_effect=AssertionError("source must stay unread")):
                actual = context_slice.build_fallback_slice(root, ["module.py", "notes.md"], "sample", 1)
            self.assertEqual(actual, "# Feature Slice: sample (degrade-open fallback)\n")

    def test_hidden_path_escapes_are_rejected_before_reading_any_source(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            feat = _fixture(root)
            for escape in ("../outside.py", str(root.parent / "outside.py")):
                for field, items in (("entrypoints", ["module.py:first", escape + ":hidden"]),
                                     ("owned_files", ["module.py", escape])):
                    unsafe = {**feat, field: items}
                    with self.subTest(field=field, escape=escape), self.assertRaisesRegex(ValueError, "project-relative"):
                        context_slice._render_feature(root, "sample", unsafe, 1)
                with self.assertRaisesRegex(ValueError, "project-relative"):
                    context_slice.build_fallback_slice(root, ["module.py", escape], "sample", 1)
                with self.assertRaisesRegex(ValueError, "project-relative"):
                    context_slice._dispatch_slice(root, ["module.py", escape], "sample", {}, 64)

    def test_syntax_errors_in_mapped_symbols_are_actionable_and_cached(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            _fixture(root)
            (root / "module.py").write_text("def first(:\n", encoding="utf-8")
            original = ast.parse
            with patch.object(ast, "parse", wraps=original) as parse:
                violations = context_slice.validate_feature_map(root)
            self.assertEqual(parse.call_count, 1)
            self.assertEqual(len(violations), 3)
            for violation in violations:
                self.assertEqual(violation["rule_id"], "FEATURE_MAP_SYNTAX_ERROR")
                self.assertEqual(violation["file"], "module.py")
                self.assertGreater(violation["line"], 0)
                self.assertIn("Fix Python syntax", violation["fix_hint"])


if __name__ == "__main__":
    unittest.main()
