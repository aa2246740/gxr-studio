#!/usr/bin/env python3
"""改动定向快检与环境就绪诊断（`make smoke`）。

默认读取当前 git 改动并只跑最小高信号检查（单测、按需 lint/type/mobile-check 与关联浏览器测试），
同时显式打印样本、gxr-cli、frontend 依赖与 loadgate 状态，避免 worktree 下静默跳过造成假绿。
"""

from __future__ import annotations

import argparse
import ast
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

_SCRIPTS = Path(__file__).resolve().parent
if str(_SCRIPTS) not in sys.path:
    sys.path.insert(0, str(_SCRIPTS))
from run_tests_timing import record_timing  # noqa: E402

ROOT = Path(__file__).resolve().parents[1]
DOTENV_LOCAL = ROOT / ".env.local"
ENV_LINE = re.compile(r"^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$")

# 按 mobile/ 路径关键词补充高信号浏览器与单元测试文件（仅选仓库里实际存在的文件）。
MOBILE_BROWSER_RULES: tuple[tuple[str, tuple[str, ...]], ...] = (
    (
        "save_mode",
        (
            "tests/test_mobile_device_copy_unit.py",
            "tests/test_mobile_desktop_download_browser.py",
            "tests/test_mobile_desktop_copy_browser.py",
        ),
    ),
    ("device", ("tests/test_mobile_device_copy_unit.py", "tests/test_mobile_desktop_copy_browser.py", "tests/test_mobile_ipad_a_browser.py")),
    ("vite.config", ("tests/test_mobile_dev_guard.py", "tests/test_verify_infra.py")),
    ("dev_trace", ("tests/test_mobile_dev_guard.py",)),
    ("export_preset", ("tests/test_mobile_export_presets_unit.py", "tests/test_mobile_ux_export_presets_browser.py")),
    ("recipe_wall", ("tests/test_mobile_ux_recipe_wall_unit.py", "tests/test_mobile_ux_recipe_wall_browser.py")),
    ("frame", ("tests/test_mobile_ux_frame_entry_unit.py", "tests/test_mobile_ux_frame_entry_browser.py")),
    ("same_as_prev", ("tests/test_mobile_same_as_prev_unit.py", "tests/test_mobile_ux_same_as_prev_browser.py")),
    ("stage_context_menu", ("tests/test_mobile_ux_same_as_prev_browser.py",)),
    ("history", ("tests/test_mobile_editor_history_unit.py", "tests/test_mobile_ux_undo_compare_browser.py")),
    ("undo_compare", ("tests/test_mobile_ux_undo_compare_browser.py",)),
    ("dock", ("tests/test_mobile_ux_dock_fullscreen_browser.py",)),
    ("crop", ("tests/test_mobile_crop_fill_browser.py", "tests/test_mobile_phone_landscape_parity_browser.py")),
    ("hdr_note", ("tests/test_mobile_phone_landscape_parity_browser.py",)),
    ("ipad", ("tests/test_mobile_ipad_a_unit.py", "tests/test_mobile_ipad_a_browser.py")),
)


def parse_dotenv_local(path: Path) -> dict[str, str]:
    """解析仓库根 .env.local 的简单 KEY=VALUE 行（不执行 shell）。"""
    if not path.is_file():
        return {}
    loaded: dict[str, str] = {}
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        match = ENV_LINE.match(line)
        if not match:
            continue
        key, val = match.group(1), match.group(2).strip()
        if len(val) >= 2 and val[0] == val[-1] and val[0] in ("'", '"'):
            val = val[1:-1]
        loaded[key] = val
    return loaded


def apply_dotenv_local(env: dict[str, str], path: Path = DOTENV_LOCAL) -> list[str]:
    """仅填充当前未设置的环境变量，返回新注入的键名列表。"""
    added: list[str] = []
    for key, val in parse_dotenv_local(path).items():
        if not env.get(key):
            env[key] = val
            added.append(key)
    return added


def sample_parent_for(root: Path, env: dict[str, str]) -> Path:
    """与 tests/support/samples.py 保持一致的样本根目录解析。"""
    given = env.get("GXR_STUDIO_TEST_PARENT", "").strip()
    return Path(given).expanduser().resolve() if given else root.parent.resolve()


def cargo_target_for(root: Path, env: dict[str, str]) -> Path:
    given = env.get("CARGO_TARGET_DIR", "").strip()
    return Path(given).expanduser().resolve() if given else root / "core" / "target"


def collect_env_status(root: Path, env: dict[str, str]) -> list[tuple[str, bool, str]]:
    """收集本地验证依赖的真实就绪状态（绝不静默忽略缺失项）。"""
    parent = sample_parent_for(root, env)
    captures_ok = (parent / "captures").is_dir()
    research_ok = (parent / "research").is_dir()
    loadgate = env.get("GXR_LOADGATE", "").strip()
    loadgate_ok = bool(loadgate and Path(loadgate).is_file())
    gxr_cli = cargo_target_for(root, env) / "release" / ("gxr-cli.exe" if sys.platform == "win32" else "gxr-cli")
    wasm_pkg = root / "mobile" / "src" / "wasm-pkg" / "gxr_wasm.js"
    mobile_dist = root / "mobile" / "dist" / "index.html"
    mobile_nm = root / "mobile" / "node_modules"
    frontend_nm = root / "frontend" / "node_modules"
    pw_rt = env.get("GXR_PLAYWRIGHT_RUNTIME", "").strip()
    cap_hint = str(parent / "captures") if captures_ok else f"缺失（查找 {parent}；设 GXR_STUDIO_TEST_PARENT）"
    return [
        ("samples/captures", captures_ok, cap_hint),
        ("samples/research", research_ok, str(parent / "research") if research_ok else "缺失（研究对拍测试将跳过）"),
        ("loadgate", loadgate_ok, loadgate if loadgate_ok else "未设置（回退公开 CPU 并发计算）"),
        ("core/gxr-cli", gxr_cli.is_file(), str(gxr_cli) if gxr_cli.is_file() else "未构建（可跑 make core）"),
        ("mobile/wasm-pkg", wasm_pkg.is_file(), str(wasm_pkg.parent) if wasm_pkg.is_file() else "未构建（可跑 make core-wasm）"),
        ("mobile/node_modules", mobile_nm.is_dir(), "就绪" if mobile_nm.is_dir() else "缺失（可跑 pnpm -C mobile install --frozen-lockfile）"),
        ("mobile/dist", mobile_dist.is_file(), "就绪" if mobile_dist.is_file() else "未构建（可跑 make mobile-build）"),
        ("frontend/node_modules", frontend_nm.is_dir(), "就绪" if frontend_nm.is_dir() else "缺失（check_frontend 会跳过）"),
        ("playwright-runtime", bool(pw_rt and Path(pw_rt).is_file()), pw_rt if pw_rt else "未通过 GXR_PLAYWRIGHT_RUNTIME 指定"),
    ]


def git_changed_files(root: Path, base: str | None) -> list[str]:
    """收集工作区改动与未跟踪文件；提供 base 时同时纳入 base...HEAD 提交改动。"""
    found: set[str] = set()
    cmds: list[list[str]] = [
        ["git", "diff", "--name-only", "HEAD"],
        ["git", "ls-files", "--others", "--exclude-standard"],
    ]
    if base:
        cmds.insert(0, ["git", "diff", "--name-only", f"{base}...HEAD"])
    for cmd in cmds:
        proc = subprocess.run(cmd, cwd=root, capture_output=True, text=True, check=False)  # noqa: S603
        if proc.returncode == 0:
            for line in proc.stdout.splitlines():
                cleaned = line.strip().replace("\\", "/")
                if cleaned:
                    found.add(cleaned)
    return sorted(found)


def impacted_tests(changed: list[str], root: Path, *, max_files: int = 12) -> list[str]:
    """根据 AST 导入图找出直接导入改动 src/gxr_studio 模块的轻量非浏览器测试文件。"""
    modules: set[str] = set()
    subpkgs: set[str] = set()
    for rel in changed:
        if rel.startswith("src/gxr_studio/") and rel.endswith(".py"):
            mod = rel.removeprefix("src/").removesuffix(".py").replace("/", ".")
            if mod.endswith(".__init__"):
                mod = mod.removesuffix(".__init__")
            modules.add(mod)
            parts = mod.split(".")
            if len(parts) >= 3:
                subpkgs.add(".".join(parts[:-1]))
    if not modules:
        return []

    exact_hits: list[str] = []
    pkg_hits: list[str] = []
    tests_dir = root / "tests"
    for path in sorted(tests_dir.glob("test_*.py")):
        if "browser" in path.name or path.name.startswith("test_core_parity_"):
            continue
        try:
            tree = ast.parse(path.read_text(encoding="utf-8"))
        except (OSError, SyntaxError):
            continue
        imported: set[str] = set()
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    imported.add(alias.name)
            elif isinstance(node, ast.ImportFrom) and node.module:
                imported.add(node.module)
                for alias in node.names:
                    imported.add(f"{node.module}.{alias.name}")
        rel_test = path.relative_to(root).as_posix()
        if any(imp == mod or imp.startswith(f"{mod}.") for mod in modules for imp in imported):
            exact_hits.append(rel_test)
        elif subpkgs and any(imp == pkg or imp.startswith(f"{pkg}.") for pkg in subpkgs for imp in imported):
            pkg_hits.append(rel_test)
    return (exact_hits + pkg_hits)[:max_files]


def plan_checks(changed: list[str], root: Path, *, fast: bool = False, all_mobile: bool = False) -> dict[str, object]:
    """根据改动文件列表推导最小高信号检查集合。"""
    py_files: list[str] = []
    pytest_unit: list[str] = []
    pytest_browser: list[str] = []
    run_mypy = False
    run_mobile_check = all_mobile
    run_frontend_check = False
    run_core_test = False

    def add_if_exists(bucket: list[str], rel: str) -> None:
        if (root / rel).is_file() and rel not in bucket:
            bucket.append(rel)

    if all_mobile:
        for p in sorted((root / "tests").glob("test_mobile_*_unit.py")):
            add_if_exists(pytest_unit, p.relative_to(root).as_posix())

    for rel in changed:
        if rel.endswith(".py") and (rel.startswith(("src/", "tests/", "scripts/"))):
            if (root / rel).is_file():
                py_files.append(rel)
        if rel.startswith("src/"):
            run_mypy = True
            stem = Path(rel).stem
            add_if_exists(pytest_unit, f"tests/test_{stem}.py")
        elif rel.startswith("scripts/"):
            stem = Path(rel).stem
            add_if_exists(pytest_unit, f"tests/test_{stem}.py")
            if stem in ("smoke", "verify_live", "safari_smoke", "linux_check"):
                add_if_exists(pytest_unit, "tests/test_verify_infra.py")
            if stem.startswith("run_tests"):
                add_if_exists(pytest_unit, "tests/test_run_tests.py")
                add_if_exists(pytest_unit, "tests/test_run_tests_plan.py")
        elif rel.startswith("tests/test_") and rel.endswith(".py"):
            if "browser" in Path(rel).name or rel == "tests/test_mobile_dev_guard.py":
                add_if_exists(pytest_browser, rel)
            else:
                add_if_exists(pytest_unit, rel)
        elif rel.startswith("mobile/"):
            run_mobile_check = True
            stem = Path(rel).stem
            add_if_exists(pytest_unit, f"tests/test_mobile_{stem}_unit.py")
            for needle, targets in MOBILE_BROWSER_RULES:
                if needle in rel:
                    for target in targets:
                        bucket = pytest_browser if ("browser" in target or target.endswith("dev_guard.py")) else pytest_unit
                        add_if_exists(bucket, target)
        elif rel.startswith("frontend/") or rel.startswith("web/assets/gpu/"):
            run_frontend_check = True
        elif rel.startswith("core/"):
            run_core_test = True
            run_mobile_check = True
        elif rel in ("Makefile", "AGENTS.md"):
            add_if_exists(pytest_unit, "tests/test_verify_infra.py")

    for impacted in impacted_tests(changed, root):
        add_if_exists(pytest_unit, impacted)

    if run_mobile_check and not pytest_unit:
        for default_unit in (
            "tests/test_mobile_device_copy_unit.py",
            "tests/test_mobile_ipad_a_unit.py",
            "tests/test_mobile_export_presets_unit.py",
        ):
            add_if_exists(pytest_unit, default_unit)

    return {
        "py_files": sorted(set(py_files)),
        "run_mypy": run_mypy,
        "run_core_test": run_core_test,
        "run_frontend_check": run_frontend_check,
        "run_mobile_check": run_mobile_check,
        "pytest_unit": pytest_unit,
        "pytest_browser": [] if fast else pytest_browser,
    }


def _exec(cmd: list[str], env: dict[str, str]) -> int:
    print(f"\n>>> {' '.join(cmd)}", flush=True)
    return subprocess.run(cmd, cwd=ROOT, env=env, check=False).returncode  # noqa: S603


def _build_commands(plan: dict[str, object], *, strict: bool) -> list[list[str]]:
    uv_bin = shutil.which("uv") or "uv"
    cmds: list[list[str]] = [[uv_bin, "run", "--frozen", "python", "scripts/run_static_checks.py"]]
    if plan["run_core_test"]:
        cmds.append(["make", "core-test"])
    if plan["run_frontend_check"] or strict:
        flag = ["--require"] if (strict or plan["run_frontend_check"]) else []
        cmds.append([uv_bin, "run", "--frozen", "python", "scripts/check_frontend.py", *flag])
    if plan["run_mobile_check"]:
        cmds.append(["make", "mobile-check"])
    unit_tests = list(plan["pytest_unit"])  # type: ignore[arg-type]
    if unit_tests:
        cmds.append([uv_bin, "run", "--frozen", "pytest", "-q", *unit_tests])
    browser_tests = list(plan["pytest_browser"])  # type: ignore[arg-type]
    if browser_tests:
        cmds.append([uv_bin, "run", "--frozen", "pytest", "-q", *browser_tests])
    return cmds


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="GXR Studio 改动定向快检与环境诊断")
    parser.add_argument("--base", help="额外对比 <base>...HEAD 的提交改动（例如 origin/main）")
    parser.add_argument("--files", nargs="*", help="显式指定改动文件，跳过 git diff")
    parser.add_argument("--all-mobile", action="store_true", help="包含全部 mobile Python 单元测试与 mobile-check")
    parser.add_argument("--fast", action="store_true", help="跳过浏览器测试，只跑静态检查、构建与单测")
    parser.add_argument("--strict", action="store_true", help="设置 GXR_REQUIRE_SAMPLES/CORE/FRONTEND=1，缺项立即失败")
    parser.add_argument("--check-env", action="store_true", help="仅打印环境就绪状态，不执行测试")
    parser.add_argument("--dry-run", action="store_true", help="仅打印计划执行的命令")
    parser.add_argument("--no-dotenv", action="store_true", help="不自动加载仓库根目录 .env.local")
    args = parser.parse_args(argv)

    env = dict(os.environ)
    injected = [] if args.no_dotenv else apply_dotenv_local(env, DOTENV_LOCAL)
    if args.strict:
        env["GXR_REQUIRE_SAMPLES"] = "1"
        env["GXR_REQUIRE_CORE"] = "1"
        env["GXR_REQUIRE_FRONTEND"] = "1"

    print("=== 环境就绪状态 ===")
    if injected:
        print(f"已从 .env.local 注入：{', '.join(injected)}")
    statuses = collect_env_status(ROOT, env)
    for name, ok, detail in statuses:
        print(f"  [{'OK' if ok else 'SKIP'}] {name}: {detail}")

    if args.strict:
        required = {"samples/captures", "core/gxr-cli", "mobile/wasm-pkg", "mobile/node_modules", "frontend/node_modules"}
        missing = [name for name, ok, _ in statuses if name in required and not ok]
        if missing:
            print(f"strict 模式缺少必需项：{', '.join(missing)}", file=sys.stderr)
            return 2

    if args.check_env:
        return 0

    changed = sorted(args.files) if args.files is not None else git_changed_files(ROOT, args.base)
    if not changed and not args.all_mobile:
        print("\n未检测到未提交改动；可用 --base origin/main 或 --all-mobile 指定范围。")
        return 0

    print(f"\n=== 纳入改动（{len(changed)} 个文件）===")
    for item in changed[:30]:
        print(f"  - {item}")
    if len(changed) > 30:
        print(f"  ... 其余 {len(changed) - 30} 个省略")

    plan = plan_checks(changed, ROOT, fast=args.fast, all_mobile=args.all_mobile)
    cmds = _build_commands(plan, strict=args.strict)
    if args.dry_run:
        print("\n=== 计划命令（dry-run）===")
        for cmd in cmds:
            print("  " + " ".join(cmd))
        return 0

    env.setdefault("GXR_TEST_TIER", "gate")
    env.setdefault("GXR_NO_COV", "1")
    t0 = time.monotonic()
    static_s = 0.0
    with tempfile.TemporaryDirectory(prefix="gxr-smoke-junit-") as junit_dir:
        junit_parts: list[Path] = []
        for idx, cmd in enumerate(cmds):
            run_cmd = list(cmd)
            if "pytest" in run_cmd:
                part = Path(junit_dir) / f"smoke-{idx}.xml"
                run_cmd.insert(run_cmd.index("pytest") + 1, f"--junitxml={part}")
                junit_parts.append(part)
            step_t0 = time.monotonic()
            code = _exec(run_cmd, env)
            if "run_static_checks.py" in " ".join(cmd):
                static_s = time.monotonic() - step_t0
            if code != 0:
                record_timing(
                    kind="smoke",
                    stage_s={"static": static_s, "total": time.monotonic() - t0},
                    junit_parts=junit_parts,
                    workers=1,
                    browser_lanes=1,
                    status=code,
                )
                print(f"\nsmoke 失败（退出码 {code}）：{' '.join(cmd)}", file=sys.stderr)
                return code
        record_timing(
            kind="smoke",
            stage_s={"static": static_s, "total": time.monotonic() - t0},
            junit_parts=junit_parts,
            workers=1,
            browser_lanes=1,
            status=0,
        )
    print("\nsmoke 全部通过。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
