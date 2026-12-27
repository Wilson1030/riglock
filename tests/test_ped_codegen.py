from pathlib import Path
import tempfile
import unittest

from riglock.harnesses import codegen_engine as gen, rsi_engine as rsi


class PedCodegenTests(unittest.TestCase):
    def test_drift_and_signoff(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            tmp_path = Path(td)
            outputs = [(tmp_path / "style.css", gen.compile_ui_tokens(dict(palette=dict(accent="#123")))[0])]
            self.assertTrue(gen._write_or_check_drift(outputs, False)[0])
            self.assertTrue(gen._write_or_check_drift(outputs, True)[0])
            outputs[0][0].write_bytes(b"changed")
            self.assertFalse(gen._write_or_check_drift(outputs, True)[0])
            self.assertIn(b"-m riglock.harnesses.artifact_checks", gen.compile_report_contract({}))
            for path in ["SOUL.md", "CHARTER.md", "PED_MANIFEST.json"]:
                self.assertTrue(rsi.requires_constitutional_signoff(path))
