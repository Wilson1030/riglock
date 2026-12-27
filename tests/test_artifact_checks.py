from __future__ import annotations

import json
import hashlib
import os
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path
from xml.sax.saxutils import escape

ARTIFACT_CHECKS = Path(__file__).resolve().parents[1] / "riglock/harnesses/artifact_checks.py"

def _run(cmd: list[str], cwd: Path, env: dict[str, str] | None = None) -> subprocess.CompletedProcess[str]:
    merged = {**os.environ, **(env or {})}
    return subprocess.run(cmd, cwd=str(cwd), capture_output=True, text=True, encoding="utf-8", errors="replace", env=merged)

def _make_docx(path: Path, paragraphs: list[str]) -> None:
    body = "".join(f'<w:p><w:r><w:t xml:space="preserve">{escape(p)}</w:t></w:r></w:p>' for p in paragraphs)
    doc_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
        f"<w:body>{body}</w:body></w:document>"
    )
    with zipfile.ZipFile(path, "w") as zf:
        zf.writestr("[Content_Types].xml", '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>')
        zf.writestr("word/document.xml", doc_xml)


class ArtifactTests(unittest.TestCase):
    def test_3_artifact_checks_exact_oracles(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            py_src = root / "sample.py"
            py_src.write_bytes(b"def hello():\r\n\r\n    return 42  \r\n")
            code = ["def hello():", "", "    return 42  "]
            good_docx = root / "good.docx"
            _make_docx(good_docx, ["Executive Summary", "```python", *code, "```", "Notes"])
            good = _run([
                sys.executable, str(ARTIFACT_CHECKS), "docx", "--file", str(good_docx),
                "--no-cjk", "--require-text", "Executive Summary", "--appendix-code-file", str(py_src),
            ], root)
            self.assertEqual(good.returncode, 0, good.stdout)
            appendix = json.loads(good.stdout)["appendix"]
            self.assertEqual(appendix["doc_appendix_sha256"], hashlib.sha256(py_src.read_bytes()).hexdigest())

            # Each mutation changes the designated block, including invisible whitespace.
            mut_docx = root / "mut.docx"
            for block in (["```python", *code, "print(42)", "```"], ["```python", "x = 1", *code, "```"],
                          ["```python", *code[:2], "return 42  ", "```"], ["```python", *code[:2], "    return 42", "```"],
                          ["```python", code[0], code[2], "```"], code, ["```python", *code]):
                with self.subTest(block=block):
                    _make_docx(mut_docx, block)
                    result = _run([sys.executable, str(ARTIFACT_CHECKS), "docx", "--file", str(mut_docx),
                                   "--appendix-code-file", str(py_src)], root)
                    self.assertEqual(result.returncode, 1, result.stdout)
                    self.assertEqual(json.loads(result.stdout)["violations"][0]["rule_id"], "DOCX_APPENDIX_PARITY_FAIL")

            # CJK detection
            bad_docx = root / "bad.docx"
            _make_docx(bad_docx, ["Summary with \u4e2d\u6587"])
            self.assertNotEqual(_run([sys.executable, str(ARTIFACT_CHECKS), "docx", "--file", str(bad_docx), "--no-cjk"], root).returncode, 0)

            # CSV NaN/Inf rejection
            base_csv, nan_csv = root / "base.csv", root / "nan.csv"
            base_csv.write_text("id,val\na,1.0\n", encoding="utf-8")
            nan_csv.write_text("id,val\na,NaN\n", encoding="utf-8")
            res_nan = _run([sys.executable, str(ARTIFACT_CHECKS), "csv", "--file", str(nan_csv), "--baseline", str(base_csv), "--tolerance", "0.1"], root)
            self.assertNotEqual(res_nan.returncode, 0)
            self.assertEqual(json.loads(res_nan.stdout)["violations"][0]["rule_id"], "CSV_NON_FINITE_VALUE")

            # UI-tokens RGB color normalization in neutral selector
            policy_ui = root / "ui_policy.json"
            policy_ui.write_text(json.dumps({"allowed_accent_hex": ["#7c3aed"], "neutral_selectors": [".card"]}), encoding="utf-8")
            rgb_css = root / "rgb.css"
            for color, expected in (("rgb(124, 58, 237)", "#7c3aed"), ("rgb(100%, 0%, 50%)", "#ff0080"),
                                    ("rgb(119 87 181)", "#7757b5"), ("rgb(119 87 181 / 0.5)", "#7757b5"),
                                    ("rgba(119 87 181 / 50%)", "#7757b5")):
                with self.subTest(color=color):
                    rgb_css.write_text(f".card {{ color: {color}; }}\n", encoding="utf-8")
                    result = _run([sys.executable, str(ARTIFACT_CHECKS), "ui-tokens", "--policy", str(policy_ui),
                                   "--files", str(rgb_css)], root)
                    self.assertEqual(result.returncode, 1, result.stdout)
                    violation = json.loads(result.stdout)["violations"][0]
                    self.assertEqual(violation["rule_id"], "UI_NEUTRAL_SELECTOR_ACCENT")
                    self.assertIn(expected, violation["detail"])
