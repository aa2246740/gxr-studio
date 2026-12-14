#!/usr/bin/env python3
"""从 pytest 运行时左移到静态检查阶段的仓库守卫规则（G001–G007）。

每条规则命中时输出 ``G00X <路径>:<行号> <说明>`` 并返回非零退出码：
- G001：``browser_alone`` 只能与 ``browser_serial`` 同用；修改共享 ``mobile/dist``
  或引用 ``gxr-heavy.lock`` 的浏览器测试必须标 ``browser_alone``。
- G002：``tests/support/*.mjs``（除 ``debug_port.mjs``）禁止直接调用 ``chrome.kill(``。
- G003：``core/crates/{gxr-frame,gxr-wasm,gxr-cli}`` 禁止引用 ``ricoh.png``
  或桌面字标几何数字（``LOGO_SIZE`` / ``LOGO_INK_Y``）。
- G004：``engine/PROVENANCE.json`` 逐字节哈希锁定、``lut/PROVENANCE.json`` 完备性，
  以及 ``engine/`` 与 ``camdata/`` 禁止导入研究/固件模块或写死 ``/Volumes/``。
- G005：速度预算守卫（左移自 ``test_run_tests_quiet.py``）：禁止裸计时断言，
  调用 ``assert_fast`` / ``speed_budgets`` 的测试必须标 ``@pytest.mark.exclusive``。
- G006：安全配置不变量：``.gitignore`` 保留私有字节忽略项、pre-commit 与
  ``Makefile`` 保留 ``private_bytes.py``、``MAX_LUT_LIBRARY_BYTES`` 单源定义。
- G007：禁止在 ``src/`` 与 ``scripts/`` 中硬编码真实卡卷 ``/Volumes/RICOHDCX``
  或宿主机图库路径字面量。
"""

from __future__ import annotations

import argparse
import ast
import hashlib
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

# ---- G001: browser_alone 守卫 -------------------------------------------------

_DRIVER_RE = re.compile(r"([A-Za-z0-9_]+\.mjs)")
_LOCK_RE = re.compile(r"gxr-heavy\.lock")
_DIST_REF_RE = re.compile(r"mobile/dist|[\"']mobile[\"']\s*/\s*[\"']dist[\"']|[\"']mobile[\"'],\s*[\"']dist[\"']")
_DIST_WRITE_RE = re.compile(
    r"mobile/dist[^\n]*(?:write_text|write_bytes|unlink|rmtree|mkdir)|"
    r"(?:dist|dist_assets)\s*/[^\n]*\.(?:write_text|write_bytes|unlink)\(|"
    r"[\"']make[\"'][^\n]*[\"']mobile-(?:build|check)[\"']"
)


def browser_shared_mutators(text: str, filename: str, support_dir: Path | None = None) -> list[str]:
    """返回文件或其引用驱动中对共享资源（gxr-heavy.lock 或写入 mobile/dist）的违规命中。"""
    hits: list[str] = []
    for match in _LOCK_RE.finditer(text):
        line = text.count("\n", 0, match.start()) + 1
        hits.append(f"{filename}:{line} references {match.group(0)}")
    if _DIST_REF_RE.search(text):
        for match in _DIST_WRITE_RE.finditer(text):
            line = text.count("\n", 0, match.start()) + 1
            hits.append(f"{filename}:{line} mutates shared mobile/dist ({match.group(0).strip()})")
    if support_dir is not None and support_dir.is_dir():
        for name in sorted(set(_DRIVER_RE.findall(text))):
            driver = support_dir / name
            if not driver.is_file():
                continue
            body = driver.read_text(encoding="utf-8")
            for match in _LOCK_RE.finditer(body):
                line = body.count("\n", 0, match.start()) + 1
                hits.append(f"{filename} -> {name}:{line} references {match.group(0)}")
    return hits


def check_g001(root: Path = ROOT) -> list[str]:
    tests_dir = root / "tests"
    support_dir = tests_dir / "support"
    errors: list[str] = []
    for path in sorted(tests_dir.glob("test_*.py")):
        if path.name.startswith("test_run_tests"):
            continue
        text = path.read_text(encoding="utf-8")
        if "mark.browser_alone" in text and "browser_serial" not in text:
            errors.append(f"G001 tests/{path.name}:1 browser_alone used without browser_serial")
        if "browser_serial" in text and "browser_alone" not in text:
            for hit in browser_shared_mutators(text, f"tests/{path.name}", support_dir):
                errors.append(f"G001 {hit} without pytest.mark.browser_alone")
    return errors


# ---- G002: 禁止驱动直接 chrome.kill( ------------------------------------------

_CHROME_KILL_RE = re.compile(r"\bchrome\.kill\(")


def check_g002_source(source: str, rel: str) -> list[str]:
    return [
        f"G002 {rel}:{lineno} direct chrome.kill() forbidden; use closeChrome in debug_port.mjs"
        for lineno, line in enumerate(source.splitlines(), 1)
        if _CHROME_KILL_RE.search(line)
    ]


def check_g002(root: Path = ROOT) -> list[str]:
    support_dir = root / "tests" / "support"
    if not support_dir.is_dir():
        return []
    errors: list[str] = []
    for path in sorted(support_dir.glob("*.mjs")):
        if path.name == "debug_port.mjs":
            continue
        errors.extend(check_g002_source(path.read_text(encoding="utf-8"), path.relative_to(root).as_posix()))
    return errors


# ---- G003: Rust crate 禁止引用 ricoh.png 与桌面字标几何数字 --------------------


def _desktop_logo_numbers(root: Path) -> tuple[str, ...]:
    frame_core = root / "src" / "gxr_studio" / "finish" / "frame_core.py"
    if not frame_core.is_file():
        return ()
    tree = ast.parse(frame_core.read_text(encoding="utf-8"))
    values: dict[str, tuple[int, ...]] = {}
    for node in tree.body:
        if isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name):
            name = node.targets[0].id
            if name in ("LOGO_SIZE", "LOGO_INK_Y"):
                raw = ast.literal_eval(node.value)
                if isinstance(raw, tuple):
                    values[name] = tuple(int(v) for v in raw)
    nums: list[str] = []
    if "LOGO_SIZE" in values:
        nums.extend(str(n) for n in values["LOGO_SIZE"])
    if "LOGO_INK_Y" in values:
        nums.extend(str(n) for n in values["LOGO_INK_Y"][1:])
    return tuple(nums)


def check_g003_source(source: str, rel: str, *, check_geometry: bool, logo_numbers: tuple[str, ...]) -> list[str]:
    errors: list[str] = []
    for lineno, line in enumerate(source.splitlines(), 1):
        if "ricoh.png" in line:
            errors.append(f"G003 {rel}:{lineno} references forbidden ricoh.png wordmark")
        if check_geometry:
            for num in logo_numbers:
                if num in line:
                    errors.append(f"G003 {rel}:{lineno} embeds desktop wordmark geometry number {num}")
    return errors


def check_g003(root: Path = ROOT) -> list[str]:
    crates = root / "core" / "crates"
    if not crates.is_dir():
        return []
    logo_numbers = _desktop_logo_numbers(root)
    errors: list[str] = []
    for folder in ("gxr-frame", "gxr-wasm", "gxr-cli"):
        target = crates / folder
        if not target.is_dir():
            continue
        for path in sorted(target.rglob("*.rs")):
            rel = path.relative_to(root).as_posix()
            errors.extend(
                check_g003_source(
                    path.read_text(encoding="utf-8"),
                    rel,
                    check_geometry=(folder == "gxr-frame"),
                    logo_numbers=logo_numbers,
                )
            )
    return errors


# ---- G004: engine / lut PROVENANCE 锁定与边界 ---------------------------------

_FORBIDDEN_ENGINE_IMPORT_RE = re.compile(r"^\s*(from|import)\s+(research|firmware|support|closed_loop|model_adapter)\b", re.M)


def check_g004(root: Path = ROOT) -> list[str]:
    errors: list[str] = []
    engine = root / "src" / "gxr_studio" / "engine"
    prov_path = engine / "PROVENANCE.json"
    if not prov_path.is_file():
        errors.append("G004 src/gxr_studio/engine/PROVENANCE.json:1 missing engine provenance manifest")
    else:
        prov = json.loads(prov_path.read_text(encoding="utf-8"))
        recorded: dict[str, str] = prov.get("engine_file_sha256", {})
        for rel, sha in sorted(recorded.items()):
            target = engine / rel
            if not target.is_file():
                errors.append(f"G004 src/gxr_studio/engine/{rel}:1 missing locked engine file")
                continue
            actual = hashlib.sha256(target.read_bytes()).hexdigest()
            if actual != sha:
                errors.append(f"G004 src/gxr_studio/engine/{rel}:1 SHA-256 drift ({actual[:12]} != {sha[:12]})")
        on_disk = {
            p.relative_to(engine).as_posix()
            for p in engine.rglob("*")
            if p.is_file() and p.suffix != ".pyi" and p.name != "PROVENANCE.json" and "__pycache__" not in p.parts
        }
        extra = sorted(on_disk - set(recorded))
        for rel in extra:
            errors.append(f"G004 src/gxr_studio/engine/{rel}:1 untracked file inside locked engine/")

    lut_pkg = root / "src" / "gxr_studio" / "lut"
    lut_prov_path = lut_pkg / "PROVENANCE.json"
    if not lut_prov_path.is_file():
        errors.append("G004 src/gxr_studio/lut/PROVENANCE.json:1 missing lut provenance manifest")
    else:
        lut_prov = json.loads(lut_prov_path.read_text(encoding="utf-8"))
        files_meta = lut_prov.get("files", {})
        for name in ("cube.py", "spaces.py", "colorimetry.py"):
            if not (lut_pkg / name).is_file():
                errors.append(f"G004 src/gxr_studio/lut/{name}:1 missing lut file")
            sha = files_meta.get(name, {}).get("source_sha256", "")
            if not isinstance(sha, str) or len(sha) != 64:
                errors.append(f"G004 src/gxr_studio/lut/PROVENANCE.json:1 invalid source_sha256 for {name}")

    for pkg_name in ("engine", "camdata"):
        pkg_dir = root / "src" / "gxr_studio" / pkg_name
        if not pkg_dir.is_dir():
            continue
        for path in sorted(pkg_dir.glob("*.py")):
            rel = path.relative_to(root).as_posix()
            body = path.read_text(encoding="utf-8")
            for match in _FORBIDDEN_ENGINE_IMPORT_RE.finditer(body):
                line = body.count("\n", 0, match.start()) + 1
                errors.append(f"G004 {rel}:{line} forbidden import {match.group(0).strip()!r}")
            if "/Volumes/" in body:
                line = next(i for i, text_line in enumerate(body.splitlines(), 1) if "/Volumes/" in text_line)
                errors.append(f"G004 {rel}:{line} hardcoded /Volumes/ path forbidden")
    return errors


# ---- G005: 速度预算守卫（裸计时断言 / exclusive 标记）-------------------------

SPEED_HELPERS = {"assert_fast", "speed_budgets", "SpeedBudgets"}
TIMERS = {"perf_counter", "perf_counter_ns", "monotonic", "monotonic_ns", "time", "time_ns", "process_time", "process_time_ns"}
Func = ast.FunctionDef | ast.AsyncFunctionDef


def _aliases(tree: ast.Module) -> tuple[set[str], set[str], set[str]]:
    helpers, time_modules, timers = set(SPEED_HELPERS), set(), set()
    for node in ast.walk(tree):
        if isinstance(node, ast.ImportFrom) and node.module is not None:
            for alias in node.names:
                if node.module.split(".")[-1] == "speed" and alias.name in SPEED_HELPERS:
                    helpers.add(alias.asname or alias.name)
                if node.module == "time" and alias.name in TIMERS:
                    timers.add(alias.asname or alias.name)
        elif isinstance(node, ast.Import):
            time_modules |= {alias.asname or alias.name for alias in node.names if alias.name == "time"}
    return helpers, time_modules, timers


def _is_timer(node: ast.AST, time_modules: set[str], timers: set[str]) -> bool:
    if not isinstance(node, ast.Call):
        return False
    func = node.func
    if isinstance(func, ast.Attribute) and isinstance(func.value, ast.Name):
        return func.attr in TIMERS and func.value.id in time_modules
    return isinstance(func, ast.Name) and func.id in timers


def _bare_timing(func: Func, time_modules: set[str], timers: set[str]) -> list[int]:
    clocked: set[str] = set()
    elapsed_names: set[str] = set()

    def clockish(expr: ast.AST) -> bool:
        return any(_is_timer(n, time_modules, timers) or (isinstance(n, ast.Name) and n.id in clocked) for n in ast.walk(expr))

    def elapsed(expr: ast.AST) -> bool:
        subs = [n for n in ast.walk(expr) if isinstance(n, ast.BinOp) and isinstance(n.op, ast.Sub)]
        return any(clockish(n.left) and clockish(n.right) for n in subs) or any(
            isinstance(n, ast.Name) and n.id in elapsed_names for n in ast.walk(expr)
        )

    assigns = [n for n in ast.walk(func) if isinstance(n, ast.Assign | ast.AnnAssign) and n.value is not None]
    for node in sorted(assigns, key=lambda n: n.lineno):
        targets = node.targets if isinstance(node, ast.Assign) else [node.target]
        names = {n.id for target in targets for n in ast.walk(target) if isinstance(n, ast.Name)}
        assert node.value is not None
        if elapsed(node.value):
            elapsed_names |= names
        if clockish(node.value):
            clocked |= names
    return sorted(node.lineno for node in ast.walk(func) if isinstance(node, ast.Assert) and elapsed(node.test))


def _marked_exclusive(decorators: list[ast.expr]) -> bool:
    return any("mark.exclusive" in ast.unparse(d) for d in decorators)


def _pytestmark_exclusive(body: list[ast.stmt]) -> bool:
    return any(
        isinstance(node, ast.Assign)
        and any(isinstance(t, ast.Name) and t.id == "pytestmark" for t in node.targets)
        and "mark.exclusive" in ast.unparse(node.value)
        for node in body
    )


def speed_guard_problems(source: str, filename: str = "<src>") -> tuple[int, list[str]]:
    """返回（用到速度预算的测试个数，问题列表）。"""
    tree = ast.parse(source)
    helpers, time_modules, timers = _aliases(tree)
    funcs: list[tuple[str, Func, bool]] = []
    module_marked = _pytestmark_exclusive(tree.body)
    for node in tree.body:
        if isinstance(node, Func):
            funcs.append((node.name, node, module_marked))
        elif isinstance(node, ast.ClassDef):
            class_marked = module_marked or _marked_exclusive(node.decorator_list) or _pytestmark_exclusive(node.body)
            funcs += [(f"{node.name}.{m.name}", m, class_marked) for m in node.body if isinstance(m, Func)]
    refs = {
        name: {n.id for n in ast.walk(f) if isinstance(n, ast.Name)} | {n.attr for n in ast.walk(f) if isinstance(n, ast.Attribute)}
        for name, f, _outer in funcs
    }
    found = {name for name, names in refs.items() if names & helpers}
    while True:
        short_found = {name.rsplit(".", 1)[-1] for name in found}
        grown = {name for name, names in refs.items() if name not in found and names & short_found}
        if not grown:
            break
        found |= grown
    users = 0
    problems: list[str] = []
    for name, func, outer in funcs:
        for line in _bare_timing(func, time_modules, timers):
            problems.append(f"G005 {filename}:{line} {name}：裸计时断言，改用 assert_fast")
        owner = name.split(".")[0]
        collected = func.name.startswith("test_") and ("." not in name or owner.startswith("Test"))
        if collected and name in found:
            users += 1
            if not (outer or _marked_exclusive(func.decorator_list)):
                problems.append(f"G005 {filename}:{func.lineno} {name}：用到速度预算，没标 exclusive")
    return users, problems


def check_g005(root: Path = ROOT) -> list[str]:
    tests_dir = root / "tests"
    users = 0
    errors: list[str] = []
    markers = (*SPEED_HELPERS, *TIMERS)
    for path in sorted(tests_dir.glob("test_*.py")):
        if path.name == "test_run_tests_quiet.py":
            continue
        body = path.read_text(encoding="utf-8")
        if not any(tok in body for tok in markers):
            continue
        found, issues = speed_guard_problems(body, f"tests/{path.name}")
        users += found
        errors.extend(issues)
    if users < 9:
        errors.append(f"G005 tests/:1 expected >= 9 exclusive speed-budget tests, found {users}")
    return errors


# ---- G006: 安全配置不变量（gitignore / hooks / LUT 限额单源）------------------

_REQUIRED_GITIGNORE: tuple[str, ...] = (
    "camera/",
    "*.gxrkit",
    "GXRFX.BIN",
    "GXRFX.TMP",
    "GXRCE.*",
    "gxrce*.dat",
    "*.DAT",
)


def check_g006(root: Path = ROOT) -> list[str]:
    errors: list[str] = []
    gi = root / ".gitignore"
    if not gi.is_file():
        errors.append("G006 .gitignore:1 missing .gitignore")
    else:
        lines = {line.strip() for line in gi.read_text(encoding="utf-8").splitlines()}
        for entry in _REQUIRED_GITIGNORE:
            if entry not in lines:
                errors.append(f"G006 .gitignore:1 missing required private-byte ignore entry {entry!r}")

    hook = root / ".githooks" / "pre-commit"
    if not hook.is_file() or "private_bytes.py" not in hook.read_text(encoding="utf-8"):
        errors.append("G006 .githooks/pre-commit:1 must invoke scripts/private_bytes.py")

    makefile = root / "Makefile"
    if not makefile.is_file() or "private_bytes.py" not in makefile.read_text(encoding="utf-8"):
        errors.append("G006 Makefile:1 must retain private_bytes.py check")

    mobile_src = root / "mobile" / "src"
    if mobile_src.is_dir():
        lut_ts = mobile_src / "lib" / "lut.ts"
        if not lut_ts.is_file() or "MAX_LUT_LIBRARY_BYTES = 256 << 20" not in lut_ts.read_text(encoding="utf-8"):
            errors.append("G006 mobile/src/lib/lut.ts:1 missing canonical MAX_LUT_LIBRARY_BYTES = 256 << 20")
        for path in sorted(mobile_src.rglob("*.ts")):
            if path == lut_ts:
                continue
            body = path.read_text(encoding="utf-8")
            if re.search(r"\bconst\s+MAX_LUT_LIBRARY_BYTES\b", body):
                rel = path.relative_to(root).as_posix()
                errors.append(f"G006 {rel}:1 duplicate MAX_LUT_LIBRARY_BYTES definition")
    return errors


# ---- G007: 禁止在源码/脚本中硬编码真实卡卷与宿主机图库路径字面量 --------------

_FORBIDDEN_PATH_RE = re.compile(r"/Volumes/RICOHDCX|Pictures/GXR Studio|Pictures/GXR 导出|Library/Application Support/GXR Studio")


def check_g007_source(source: str, rel: str) -> list[str]:
    errors: list[str] = []
    for lineno, line in enumerate(source.splitlines(), 1):
        match = _FORBIDDEN_PATH_RE.search(line)
        if match:
            errors.append(f"G007 {rel}:{lineno} forbidden literal host/camera path {match.group(0)!r}")
    return errors


def check_g007(root: Path = ROOT) -> list[str]:
    errors: list[str] = []
    for folder in ("src", "scripts"):
        base = root / folder
        if not base.is_dir():
            continue
        for path in sorted(base.rglob("*.py")):
            if path.name == Path(__file__).name:
                continue
            rel = path.relative_to(root).as_posix()
            errors.extend(check_g007_source(path.read_text(encoding="utf-8"), rel))
    return errors


RULES = {
    "G001": check_g001,
    "G002": check_g002,
    "G003": check_g003,
    "G004": check_g004,
    "G005": check_g005,
    "G006": check_g006,
    "G007": check_g007,
}


def run_all(root: Path = ROOT, only: list[str] | None = None) -> list[str]:
    selected = only if only else list(RULES)
    errors: list[str] = []
    for code in selected:
        errors.extend(RULES[code](root))
    return errors


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="运行左移的静态仓库守卫规则（G001–G007）")
    parser.add_argument("--root", type=Path, default=ROOT, help="待检查的仓库根目录")
    parser.add_argument("--rule", action="append", choices=sorted(RULES), help="仅运行指定规则（可重复）")
    args = parser.parse_args(argv)
    errors = run_all(args.root, args.rule)
    if errors:
        for line in errors:
            print(line, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
