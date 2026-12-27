#!/usr/bin/env python3
"""0-Token static code skeleton generator (pure Python stdlib).

Generates a compact, deterministic Markdown map of repository files and
top-level symbols for Python, Rust, TypeScript/JavaScript, and Go.

Usage:
    python codemap.py --repo <dir> [--output <path>] [--max-kb 16] [--stdout]
"""

from __future__ import annotations

import argparse
import ast
import os
import re
import sys
from pathlib import Path

SKIP_DIR_NAMES = frozenset({
    ".git",
    "target",
    "node_modules",
    ".venv",
    "venv",
    "__pycache__",
    "dist",
    "build",
    ".mypy_cache",
    ".pytest_cache",
    "03_EVIDENCE",
})

SKIP_REL_PREFIXES = (
    ".project/03_EVIDENCE",
)

PY_FALLBACK_RE = re.compile(r"^(class|def|async\s+def)\s+([A-Za-z_]\w*)", re.MULTILINE)

RUST_RE = re.compile(
    r"^(?:pub(?:\([^)]*\))?\s+)?(?:(?:async|unsafe|const)\s+)*"
    r"(mod|struct|enum|trait|impl|fn)\s+([A-Za-z_]\w*(?:\s+for\s+[A-Za-z_]\w*)?)",
    re.MULTILINE,
)

TS_DECL_RE = re.compile(
    r"^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:abstract\s+)?"
    r"(class|interface|type)\s+([A-Za-z_$][\w$]*)",
    re.MULTILINE,
)
TS_FUNC_RE = re.compile(
    r"^(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)",
    re.MULTILINE,
)
TS_ARROW_RE = re.compile(
    r"^export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=\s*"
    r"(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>",
    re.MULTILINE,
)

GO_TYPE_RE = re.compile(r"^type\s+([A-Za-z_]\w*)\s+(struct|interface)\b", re.MULTILINE)
GO_FUNC_RE = re.compile(r"^func\s+(?:\([^)]+\)\s*)?([A-Za-z_]\w*)\s*\(", re.MULTILINE)


def _should_skip_dir(rel_posix: str, name: str) -> bool:
    if name in SKIP_DIR_NAMES:
        return True
    for prefix in SKIP_REL_PREFIXES:
        if rel_posix == prefix or rel_posix.startswith(prefix + "/"):
            return True
    return False


def walk_repo_files(repo: Path) -> list[tuple[str, Path]]:
    """Return sorted (posix_rel_path, abs_path) pairs, skipping ignored dirs."""
    results: list[tuple[str, Path]] = []
    repo_resolved = repo.resolve()
    for root, dirnames, filenames in os.walk(repo_resolved):
        root_path = Path(root)
        rel_root = root_path.relative_to(repo_resolved)
        kept_dirs: list[str] = []
        for d in sorted(dirnames):
            rel_dir = (rel_root / d).as_posix() if str(rel_root) != "." else d
            if not _should_skip_dir(rel_dir, d):
                kept_dirs.append(d)
        dirnames[:] = kept_dirs

        for fname in sorted(filenames):
            fpath = root_path / fname
            rel_file = fpath.relative_to(repo_resolved).as_posix()
            results.append((rel_file, fpath))
    results.sort(key=lambda item: item[0])
    return results


def extract_python_symbols(source: str) -> list[str]:
    """Extract top-level class/def/async def symbols via ast with regex fallback."""
    try:
        tree = ast.parse(source)
        symbols: list[str] = []
        for node in tree.body:
            if isinstance(node, ast.ClassDef):
                symbols.append(f"class {node.name}")
            elif isinstance(node, ast.FunctionDef):
                symbols.append(f"def {node.name}")
            elif isinstance(node, ast.AsyncFunctionDef):
                symbols.append(f"async def {node.name}")
        return symbols
    except SyntaxError:
        symbols = []
        for m in PY_FALLBACK_RE.finditer(source):
            kind = re.sub(r"\s+", " ", m.group(1))
            symbols.append(f"{kind} {m.group(2)}")
        return symbols


def extract_rust_symbols(source: str) -> list[str]:
    """Extract top-level mod/struct/enum/trait/impl/fn symbols."""
    return [m.group(1) + " " + " ".join(m.group(2).split()) for m in RUST_RE.finditer(source)]


def extract_ts_js_symbols(source: str) -> list[str]:
    """Extract top-level class/interface/type/function and exported arrow functions."""
    matches: list[tuple[int, str]] = []
    for m in TS_DECL_RE.finditer(source):
        matches.append((m.start(), f"{m.group(1)} {m.group(2)}"))
    for m in TS_FUNC_RE.finditer(source):
        matches.append((m.start(), f"function {m.group(1)}"))
    for m in TS_ARROW_RE.finditer(source):
        matches.append((m.start(), f"export arrow {m.group(1)}"))
    matches.sort(key=lambda item: item[0])
    return [sym for _, sym in matches]


def extract_go_symbols(source: str) -> list[str]:
    """Extract top-level struct/interface types and func declarations."""
    matches: list[tuple[int, str]] = []
    for m in GO_TYPE_RE.finditer(source):
        matches.append((m.start(), f"type {m.group(1)} {m.group(2)}"))
    for m in GO_FUNC_RE.finditer(source):
        matches.append((m.start(), f"func {m.group(1)}"))
    matches.sort(key=lambda item: item[0])
    return [sym for _, sym in matches]


def extract_symbols(path: Path) -> list[str]:
    """Dispatch symbol extraction based on file suffix."""
    suffix = path.suffix.lower()
    if suffix not in {".py", ".rs", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".go"}:
        return []
    try:
        source = path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return []
    if suffix == ".py":
        return extract_python_symbols(source)
    if suffix == ".rs":
        return extract_rust_symbols(source)
    if suffix in {".ts", ".tsx", ".js", ".jsx", ".mjs"}:
        return extract_ts_js_symbols(source)
    if suffix == ".go":
        return extract_go_symbols(source)
    return []


def enforce_max_kb(text: str, max_kb: int) -> str:
    """Strictly cap UTF-8 byte length to max_kb * 1024 with a clean truncation notice."""
    max_bytes = max(0, int(max_kb)) * 1024
    raw = text.encode("utf-8")
    if len(raw) <= max_bytes:
        return text
    notice = f"\n\n... [truncated to <= {max_kb} KB]\n"
    notice_bytes = notice.encode("utf-8")
    if max_bytes <= len(notice_bytes):
        return raw[:max_bytes].decode("utf-8", errors="ignore")
    budget = max_bytes - len(notice_bytes)
    clipped = raw[:budget].decode("utf-8", errors="ignore")
    if "\n" in clipped:
        clipped = clipped.rsplit("\n", 1)[0]
    result = clipped + notice
    while len(result.encode("utf-8")) > max_bytes and clipped:
        clipped = clipped[:-1]
        result = clipped + notice
    return result


def generate_codemap(repo: Path, max_kb: int = 16) -> str:
    """Generate the Markdown code skeleton for repo within max_kb UTF-8 bytes."""
    files = walk_repo_files(repo)
    lines: list[str] = [
        f"# CODEMAP ({repo.name})",
        "",
        f"Files scanned: {len(files)}",
        "",
    ]
    for rel_posix, fpath in files:
        symbols = extract_symbols(fpath)
        if symbols:
            lines.append(f"- `{rel_posix}`: " + ", ".join(f"`{s}`" for s in symbols))
        else:
            lines.append(f"- `{rel_posix}`")
    body = "\n".join(lines) + "\n"
    return enforce_max_kb(body, max_kb)


def main() -> int:
    ap = argparse.ArgumentParser(description="Generate a 0-token static code skeleton (CODEMAP.md).")
    ap.add_argument("--repo", required=True, help="Target repository directory.")
    ap.add_argument("--output", default="", help="Output file path (default: <repo>/.project/CODEMAP.md).")
    ap.add_argument("--max-kb", type=int, default=16, help="Maximum UTF-8 output size in KiB (default: 16).")
    ap.add_argument("--stdout", action="store_true", help="Print to stdout and write nothing to disk.")
    args = ap.parse_args()

    repo = Path(args.repo).resolve()
    if not repo.is_dir():
        sys.stderr.write(f"Repository directory not found: {repo}\n")
        return 2

    codemap_text = generate_codemap(repo, max_kb=args.max_kb)
    if args.stdout:
        sys.stdout.write(codemap_text)
        sys.stdout.flush()
        return 0

    out_path = Path(args.output).resolve() if args.output else (repo / ".project" / "CODEMAP.md")
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(codemap_text, encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
