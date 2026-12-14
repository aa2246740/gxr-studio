#!/usr/bin/env python3
"""导出管线/真图测试的静态防泄露 AST 检查（左移自 tests/test_core_parity_export_pipeline_guard.py）。

在 make lint / make check 静态阶段拦截 7 类可能意外打印照片 EXIF 或像素值的写法：
- E_ASSERT：裸 assert 比较非纯标量或带动态 f-string 格式说明；
- E_RAISE：raise AssertionError(...) 或 pytest.fail(...) 带非常量消息；
- E_OUTPUT：print / logging / warnings.warn / sys.stdout / sys.stderr；
- E_IDS：parametrize / fixture ids 非常量或非 anon_ids(<count>)；
- E_LABEL：check(...) 的 label 非字符串字面量；
- E_NPTEST：numpy.testing / assert_array_* / assert_allclose；
- E_SYNTHETIC：在 WASM 探针之外调用 synthetic_failure。
"""

from __future__ import annotations

import argparse
import ast
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
TESTS = ROOT / "tests"
SHORT = 40
_UNKNOWN = ast.Constant(value=None)
SYNTHETIC_OK = "test_core_parity_export_pipeline_wasm.py"
PROBE = "export_pipeline_canary_probe.py"
SLIP_MARK = "# canary slip"

RULE_HINTS: dict[str, str] = {
    "E_ASSERT": "use check(...) or a redacted helper instead of a bare assert on non-scalars",
    "E_RAISE": "pass a literal message to pytest.fail / AssertionError",
    "E_OUTPUT": "do not print/log/write in redacted tests (use note() when needed)",
    "E_IDS": "use literal ids or anon_ids(<count>) in parametrize/fixture",
    "E_LABEL": "pass a literal string label to check(...)",
    "E_NPTEST": "compare arrays with same_pixels instead of numpy.testing",
    "E_SYNTHETIC": "synthetic_failure is only allowed in the WASM probe test",
}


def target_files(tests_dir: Path = TESTS) -> list[Path]:
    return sorted(
        [
            *tests_dir.glob("test_core_parity_export_pipeline*.py"),
            *tests_dir.glob("test_core_parity_ink*.py"),
            *tests_dir.glob("test_mobile_ui_export*.py"),
            *tests_dir.glob("test_mobile_ui_crop*.py"),
            *tests_dir.glob("test_mobile_ui_lut*.py"),
            tests_dir / "test_core_parity_jpeg_optimize.py",
            *(tests_dir / "support").glob("export_pipeline_canary*.py"),
        ]
    )


def _literal(node: ast.expr | None) -> bool:
    if node is None:
        return True
    try:
        ast.literal_eval(node)
    except ValueError:
        return False
    return True


def _literal_str(node: ast.expr | None) -> bool:
    return isinstance(node, ast.Constant) and isinstance(node.value, str)


def _plain(node: ast.expr) -> bool:
    if isinstance(node, ast.Constant):
        v = node.value
        return v is None or isinstance(v, (bool, int, float)) or (isinstance(v, str) and len(v) <= SHORT)
    if isinstance(node, ast.UnaryOp) and isinstance(node.op, (ast.USub, ast.UAdd)):
        return _plain(node.operand)
    if isinstance(node, (ast.Tuple, ast.List)):
        return all(_plain(e) for e in node.elts)
    if isinstance(node, ast.Call):
        return (
            isinstance(node.func, ast.Name)
            and node.func.id == "len"
            and len(node.args) == 1
            and not node.keywords
            and isinstance(node.args[0], (ast.Constant, ast.Tuple, ast.List))
            and _plain(node.args[0])
        )
    return False


def _operands(test: ast.expr) -> list[ast.expr]:
    if isinstance(test, ast.Compare):
        return [test.left, *test.comparators]
    if isinstance(test, ast.BoolOp):
        return [o for v in test.values for o in _operands(v)]
    if isinstance(test, ast.UnaryOp) and isinstance(test.op, ast.Not):
        return _operands(test.operand)
    return [test]


def _joined_ok(js: ast.JoinedStr) -> bool:
    for v in js.values:
        if isinstance(v, ast.FormattedValue):
            if not _plain(v.value):
                return False
            if v.format_spec is not None and not _joined_ok(v.format_spec):
                return False
    return True


def _message_ok(msg: ast.expr | None) -> bool:
    if msg is None or _literal_str(msg):
        return True
    return isinstance(msg, ast.JoinedStr) and _joined_ok(msg)


def _anon_ids_ok(node: ast.expr) -> bool:
    if not (
        isinstance(node, ast.Call)
        and isinstance(node.func, ast.Name)
        and node.func.id == "anon_ids"
        and len(node.args) == 1
        and not node.keywords
    ):
        return False
    arg = node.args[0]

    def count(n: ast.expr) -> bool:
        if isinstance(n, ast.Constant) and isinstance(n.value, int):
            return True
        if (
            isinstance(n, ast.Call)
            and isinstance(n.func, ast.Name)
            and n.func.id == "len"
            and len(n.args) == 1
            and isinstance(n.args[0], ast.Name)
        ):
            return True
        return isinstance(n, ast.BinOp) and isinstance(n.op, ast.Add) and count(n.left) and count(n.right)

    return count(arg)


def _ids_ok(ids: ast.expr | None) -> bool:
    if ids is None:
        return False
    if isinstance(ids, (ast.List, ast.Tuple)):
        return all(_literal_str(e) for e in ids.elts)
    return _anon_ids_ok(ids)


def _arg(node: ast.Call, pos: int, *names: str) -> ast.expr | None:
    for i, a in enumerate(node.args):
        if isinstance(a, ast.Starred):
            return _UNKNOWN
        if i == pos:
            return a
    for k in node.keywords:
        if k.arg is None:
            return _UNKNOWN
        if k.arg in names:
            return k.value
    return None


def _nptest(node: ast.AST) -> bool:
    if isinstance(node, ast.Attribute) and node.attr == "testing" and ast.unparse(node.value) in ("np", "numpy"):
        return True
    if isinstance(node, ast.Call):
        last = ast.unparse(node.func).rsplit(".", 1)[-1]
        return last.startswith("assert_array_") or last == "assert_allclose"
    if isinstance(node, ast.ImportFrom):
        return (node.module or "").startswith("numpy.testing") or (node.module == "numpy" and any(a.name == "testing" for a in node.names))
    return isinstance(node, ast.Import) and any(a.name.startswith("numpy.testing") for a in node.names)


def lint(source: str, name: str) -> list[str]:
    """扫描单份源码，返回形如 ``E_RULE name:line`` 的排序列表。"""
    out: list[str] = []
    for node in ast.walk(ast.parse(source)):
        at = getattr(node, "lineno", 0)
        if isinstance(node, ast.Assert) and (not all(_plain(o) for o in _operands(node.test)) or not _message_ok(node.msg)):
            out.append(f"E_ASSERT {name}:{at}")
        if isinstance(node, ast.Raise) and isinstance(node.exc, ast.Call) and ast.unparse(node.exc.func) == "AssertionError":
            if not all(_literal(a) for a in node.exc.args):
                out.append(f"E_RAISE {name}:{at}")
        if isinstance(node, ast.Call):
            func = ast.unparse(node.func)
            if func == "pytest.fail":
                message = _arg(node, 0, "reason", "msg")
                if message is not None and not _literal_str(message):
                    out.append(f"E_RAISE {name}:{at}")
            if func == "print" or func.startswith("logging.") or func in ("warnings.warn", "sys.stdout.write", "sys.stderr.write"):
                out.append(f"E_OUTPUT {name}:{at}")
            if func.endswith("parametrize"):
                ids = next((k.value for k in node.keywords if k.arg == "ids"), None)
                values = node.args[1] if len(node.args) > 1 else None
                if not (_ids_ok(ids) or (ids is None and values is not None and _literal(values))):
                    out.append(f"E_IDS {name}:{at}")
            if func == "pytest.param" and any(k.arg == "id" and not _literal_str(k.value) for k in node.keywords):
                out.append(f"E_IDS {name}:{at}")
            if func.endswith("fixture") and any(k.arg in ("params", "ids") and not _literal(k.value) for k in node.keywords):
                out.append(f"E_IDS {name}:{at}")
            if func == "check" and not _literal_str(_arg(node, 1, "label")):
                out.append(f"E_LABEL {name}:{at}")
            if func == "synthetic_failure" and name != SYNTHETIC_OK:
                out.append(f"E_SYNTHETIC {name}:{at}")
        if _nptest(node):
            out.append(f"E_NPTEST {name}:{at}")
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            mods = [a.name for a in node.names] if isinstance(node, ast.Import) else [node.module or ""]
            if any(m == "logging" or m.startswith("logging.") for m in mods):
                out.append(f"E_OUTPUT {name}:{at}")
        if (
            isinstance(node, ast.Attribute)
            and isinstance(node.value, ast.Name)
            and node.value.id == "sys"
            and node.attr in ("stdout", "stderr")
        ):
            out.append(f"E_OUTPUT {name}:{at}")
    return sorted(set(out), key=lambda v: (v.split()[1], v))


def is_deliberate_probe(path: Path, violation: str) -> bool:
    if path.name != PROBE:
        return False
    line = int(violation.rsplit(":", 1)[1])
    return path.read_text(encoding="utf-8").split("\n")[line - 1].rstrip().endswith(SLIP_MARK)


def check_paths(paths: list[Path]) -> list[str]:
    violations: list[str] = []
    for path in paths:
        if not path.is_file():
            continue
        for item in lint(path.read_text(encoding="utf-8"), path.name):
            if not is_deliberate_probe(path, item):
                violations.append(item)
    return violations


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="检查导出管线与真图测试是否存在非脱敏泄露写法")
    parser.add_argument("files", nargs="*", type=Path, help="显式指定待检文件（省略时扫描默认脱敏测试集合）")
    args = parser.parse_args(argv)
    paths = args.files if args.files else target_files()
    violations = check_paths(paths)
    if violations:
        for item in violations:
            rule = item.split()[0]
            hint = RULE_HINTS.get(rule, "")
            print(f"{item} ({hint})" if hint else item, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
