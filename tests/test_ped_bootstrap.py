from pathlib import Path
import subprocess
import sys


def test_bootstrap(tmp_path: Path) -> None:
    for lang in ("python","ts","rust"):
        root = tmp_path / lang
        args = [sys.executable,"-B","-m","riglock.tasks.new_project","--name","demo","--path",str(root),
                "--lang",lang,"--no-register","--no-git"]
        subprocess.run(args,check=True)
        path = root / ".project/FEATURE_MAP.json"
        assert path.exists()
        path.write_bytes(b"owned")
        subprocess.run(args,check=True)
        assert path.read_bytes() == b"owned"
