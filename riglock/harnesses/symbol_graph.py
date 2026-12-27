"""Bound call edges and unittest reachability."""

import ast
import os
import posixpath
import re
from pathlib import Path


def module(path: str) -> str:
    return path[:-3].replace("/", ".").removesuffix(".__init__")


class _Bindings(ast.NodeVisitor):
    def __init__(self, path: str) -> None:
        self.owner = module(path)
        self.package = path.split("/")[:-1]
        self.scope = self.owner
        self.names: dict[str, str] = {}
        self.edges: list[tuple[str, str, int]] = []
        self.defs: dict[str, tuple[int, int]] = {}

    def visit_Import(self, node: ast.Import) -> None:
        for a in node.names:
            first = a.name.split(".")[0]
            self.names[a.asname or first] = a.name if a.asname else first

    def visit_ImportFrom(self, node: ast.ImportFrom) -> None:
        parts = self.package[: len(self.package) + 1 - node.level] if node.level else []
        base = ".".join([*parts, node.module or ""]).strip(".")
        for a in node.names:
            self.names[a.asname or a.name] = (base + "." + a.name).strip(".")

    def _resolve(self, expr: ast.expr) -> str:
        if isinstance(expr, ast.Name):
            return self.names.get(expr.id, "")
        if isinstance(expr, ast.Attribute):
            root = self._resolve(expr.value)
            return root + "." + expr.attr if root else ""
        if isinstance(expr, ast.Call):
            return self._resolve(expr.func)
        return ""

    def visit_Assign(self, node: ast.Assign) -> None:
        self.visit(node.value)
        for target in node.targets:
            if isinstance(target, ast.Name):
                self.names[target.id] = self._resolve(node.value)

    def visit_Call(self, node: ast.Call) -> None:
        target = self._resolve(node.func)
        if target:
            self.edges.append((self.scope, target, node.lineno))
        self.generic_visit(node)

    def visit_FunctionDef(self, node: ast.FunctionDef | ast.AsyncFunctionDef | ast.ClassDef) -> None:
        old, outer = self.scope, self.names
        self.scope = old + "." + node.name
        if old != self.owner:  # Keep final module bindings during the body pass.
            outer[node.name] = self.scope
        self.defs[self.scope] = (node.lineno, node.end_lineno or node.lineno)
        self.names = outer.copy()
        if not isinstance(node, ast.ClassDef):
            for arg in (*node.args.posonlyargs, *node.args.args, *node.args.kwonlyargs):
                self.names[arg.arg] = old if arg.arg in ("self", "cls") else ""
        self.generic_visit(node)
        self.scope, self.names = old, outer

    visit_ClassDef = visit_FunctionDef
    visit_AsyncFunctionDef = visit_FunctionDef


def bindings(path: str, tree: ast.Module) -> _Bindings:
    result = _Bindings(path)
    # Function bodies resolve globals after module declarations.
    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            result.names[node.name] = result.owner + "." + node.name
        else:
            result.visit(node)
    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            result.visit(node)
    return result


def _sources(repo: Path) -> list[Path]:
    from riglock.harnesses.static_quality_gate import _git_visible_files
    visible = _git_visible_files(repo)
    if visible is not None:
        return sorted(p for p in visible if not p.is_symlink())
    files: list[Path] = []
    for root, dirs, names in os.walk(repo):
        dirs[:] = sorted(d for d in dirs if not d.startswith(".") and d not in {
            "venv", "node_modules", "__pycache__", "build", "dist"
        } and not getattr(os.path, "isjunction", lambda _: False)(Path(root) / d))
        files.extend(Path(root) / n for n in sorted(names) if not (Path(root) / n).is_symlink())
    return files


def testmap(repo: Path) -> dict[str, _Bindings]:
    result = {}
    for path in _sources(repo):
        if path.suffix == ".py":
            rel = path.relative_to(repo).as_posix()
            try:
                result[rel] = bindings(rel, ast.parse(path.read_bytes()))
            except (SyntaxError, ValueError):
                continue
    return result


def test_closure(graph: dict[str, _Bindings], path: str, line: int) -> list[str]:
    if path not in graph:
        return []
    symbols = [s for s, (a, b) in graph[path].defs.items() if a <= line <= b]
    if not symbols:
        return []
    seen = {max(symbols, key=len)}
    edges = [e for g in graph.values() for e in g.edges]
    while more := {src for src, dst, _ in edges if dst in seen} - seen:
        seen.update(more)
    return sorted(
        s
        for rel, g in graph.items()
        if Path(rel).name.startswith("test")
        for s in g.defs
        if s in seen and s.rsplit(".", 1)[-1].startswith("test")
    )


def script_edges(repo: Path, owned: set[str]) -> list[dict[str, str]]:
    edges = []
    for path in _sources(repo):
        rel = path.relative_to(repo).as_posix()
        if rel in owned or path.suffix not in {".ts", ".js", ".tsx", ".jsx"}:
            continue
        text = path.read_text(encoding="utf8", errors="replace")
        pattern = r"""(?:\b(?:import|require)\s*\((?=([^)]*))|\b(?:from|import)\s*(['"])([^'"]+)\2)"""
        for call in re.finditer(pattern, text):
            source = f"{rel}:{text.count(chr(10), 0, call.start()) + 1}"
            spec = call[3]
            if call[1] is not None:
                literal = re.fullmatch(r"""(['"])([^'"]+)\1""", call[1].strip())
                if not literal:
                    edges.append(dict(source=source, target="unknown:dynamic", granularity="file"))
                    continue
                spec = literal[2]
            base = posixpath.normpath(posixpath.join(posixpath.dirname(rel), spec))
            stem = base.removesuffix(".js").removesuffix(".jsx")
            if spec.startswith(".") and any(
                p == base or posixpath.splitext(p)[0] in {stem, base + "/index"} for p in owned
            ):
                edges.append(dict(source=source, target=base, granularity="file"))
            elif not spec.startswith("."):
                edges.append(dict(source=source, target="unknown:" + spec, granularity="file"))
    return edges
