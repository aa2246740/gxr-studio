#!/usr/bin/env python3
"""改动定向快检与环境就绪诊断（`make smoke`）。

默认读取当前 git 改动并执行最小高信号检查（全部 18 项并行静态检查、按需 core/frontend/mobile-check、
基于 Python/TS 传递导入图的零截断关联测试与浏览器测试），同时显式打印样本、gxr-cli、frontend 依赖
与 loadgate 状态，避免 worktree 下静默跳过造成假绿。
"""

from __future__ import annotations

import argparse
import ast
import os
import re
import shlex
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
TS_IMPORT_RE = re.compile(r"""(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)""")
MJS_NAME_RE = re.compile(r"([A-Za-z0-9_]+\.mjs)")
PY_HUB_MODULES: frozenset[str] = frozenset({"gxr_studio", "gxr_studio.app", "gxr_studio.cli"})
PARALLEL_UNIT_THRESHOLD = 12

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

# web/assets/** 改动对应的基础与按关键词定向测试（仅选仓库里实际存在的文件）。
WEB_ASSETS_CORE_TESTS: tuple[str, ...] = (
    "tests/test_web_smoke.py",
    "tests/test_web_m2_smoke.py",
    "tests/test_edit_route.py",
    "tests/test_viewer_shortcuts.py",
    "tests/test_panel_layout.py",
)

WEB_ASSETS_RULES: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("gpu", ("tests/test_gpu_frontend.py", "tests/test_gpu_api.py", "tests/test_web_frontend.py")),
    ("histogram", ("tests/test_histogram.py",)),
    ("paste", ("tests/test_paste_edits.py", "tests/test_paste_ui.py")),
    ("finish", ("tests/test_finish_layout_parity.py", "tests/test_stage_finish.py", "tests/test_frame_output_settings.py")),
    ("frame", ("tests/test_finish_layout_parity.py", "tests/test_frame_output_settings.py", "tests/test_sidecar_frame.py")),
    ("stamp", ("tests/test_stamp_border.py",)),
    ("lut", ("tests/test_lut_library.py",)),
    ("logo", ("tests/test_custom_logo.py", "tests/test_custom_logo_fix1.py")),
    ("look", ("tests/test_look_cards.py",)),
    ("crop", ("tests/test_crop.py", "tests/test_warp_auto_frames.py")),
    ("geom", ("tests/test_crop.py", "tests/test_warp_auto_frames.py")),
    ("correct", ("tests/test_warp_auto_frames.py",)),
    ("halfframe", ("tests/test_halfframe_p0.py", "tests/test_halfframe_p1a.py")),
    ("import", ("tests/test_import_summary.py",)),
    ("live_text", ("tests/test_live_text.py",)),
    ("recipe", ("tests/test_recipe_names.py", "tests/test_recipe_tags.py")),
    ("off_image", ("tests/test_off_image.py",)),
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


def _py_reverse_graph(root: Path) -> tuple[dict[str, set[str]], set[str]]:
    """扫描 src/gxr_studio/**/*.py 构建内部模块的反向依赖图（含相对导入）。"""
    src_root = root / "src"
    pkg_root = src_root / "gxr_studio"
    if not pkg_root.is_dir():
        return {}, set()
    deps_by_mod: dict[str, set[str]] = {}
    for path in sorted(pkg_root.rglob("*.py")):
        rel = path.relative_to(src_root).as_posix()
        mod = rel.removesuffix(".py").replace("/", ".")
        is_pkg = mod.endswith(".__init__")
        if is_pkg:
            mod = mod.removesuffix(".__init__")
        pkg_prefix = mod if is_pkg else mod.rsplit(".", 1)[0]
        try:
            tree = ast.parse(path.read_text(encoding="utf-8"))
        except (OSError, SyntaxError):
            deps_by_mod[mod] = set()
            continue
        deps: set[str] = set()
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    if alias.name == "gxr_studio" or alias.name.startswith("gxr_studio."):
                        deps.add(alias.name)
            elif isinstance(node, ast.ImportFrom):
                if node.level > 0:
                    parts = pkg_prefix.split(".")
                    up = len(parts) - (node.level - 1)
                    base_mod = ".".join(parts[: max(0, up)])
                    target = f"{base_mod}.{node.module}" if (base_mod and node.module) else (base_mod or node.module or "")
                else:
                    target = node.module or ""
                if target == "gxr_studio" or target.startswith("gxr_studio."):
                    deps.add(target)
                    for alias in node.names:
                        if alias.name != "*":
                            deps.add(f"{target}.{alias.name}")
        deps_by_mod[mod] = deps

    all_mods = set(deps_by_mod)
    rev: dict[str, set[str]] = {}
    for importer, deps in deps_by_mod.items():
        for dep in deps:
            cand = dep
            while cand:
                if cand in all_mods:
                    if cand != importer:
                        rev.setdefault(cand, set()).add(importer)
                    break
                if "." not in cand:
                    break
                cand = cand.rsplit(".", 1)[0]
    return rev, all_mods


def _transitive_closure(seeds: set[str], rev: dict[str, set[str]], *, stop_hubs: bool) -> set[str]:
    seen = set(seeds)
    stack = list(seeds)
    while stack:
        cur = stack.pop()
        for nxt in rev.get(cur, ()):
            if stop_hubs and nxt in PY_HUB_MODULES and nxt not in seeds:
                continue
            if nxt not in seen:
                seen.add(nxt)
                stack.append(nxt)
    return seen


def _imported_names(path: Path) -> set[str]:
    try:
        tree = ast.parse(path.read_text(encoding="utf-8"))
    except (OSError, SyntaxError):
        return set()
    imported: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                imported.add(alias.name)
        elif isinstance(node, ast.ImportFrom) and node.module:
            imported.add(node.module)
            for alias in node.names:
                imported.add(f"{node.module}.{alias.name}")
    return imported


def _matches_any(imported: set[str], modules: set[str]) -> bool:
    return any(imp == mod or imp.startswith(f"{mod}.") for mod in modules for imp in imported)


def impacted_tests_detail(changed: list[str], root: Path, *, max_files: int | None = None) -> tuple[list[str], list[str]]:
    """基于 Python 传递导入图返回 (选中测试文件列表, 被截断测试文件列表)。

    默认 max_files=None（全选不截断）。排序按影响直接程度分三级：
    1) 直接导入改动模块；
    2) 导入非 hub 传递依赖模块（含直接依赖它的 test_core_parity_*）；
    3) 经由 gxr_studio.app / cli 等入口传递受影响的测试。
    """
    seeds: set[str] = set()
    for rel in changed:
        if rel.startswith("src/gxr_studio/") and rel.endswith(".py"):
            mod = rel.removeprefix("src/").removesuffix(".py").replace("/", ".")
            if mod.endswith(".__init__"):
                mod = mod.removesuffix(".__init__")
            seeds.add(mod)
    if not seeds:
        return [], []

    rev, _all_mods = _py_reverse_graph(root)
    non_hub_mods = _transitive_closure(seeds, rev, stop_hubs=True)
    full_mods = _transitive_closure(seeds, rev, stop_hubs=False)

    tier1: list[str] = []
    tier2: list[str] = []
    tier3: list[str] = []
    tests_dir = root / "tests"
    for path in sorted(tests_dir.glob("test_*.py")):
        if "browser" in path.name:
            continue
        imported = _imported_names(path)
        if not imported:
            continue
        rel_test = path.relative_to(root).as_posix()
        is_parity = path.name.startswith("test_core_parity_")
        if _matches_any(imported, seeds):
            tier1.append(rel_test)
        elif _matches_any(imported, non_hub_mods):
            tier2.append(rel_test)
        elif not is_parity and _matches_any(imported, full_mods):
            tier3.append(rel_test)

    ordered = tier1 + tier2 + tier3
    if max_files is not None and max_files > 0 and len(ordered) > max_files:
        return ordered[:max_files], ordered[max_files:]
    return ordered, []


def impacted_tests(changed: list[str], root: Path, *, max_files: int | None = None) -> list[str]:
    selected, _truncated = impacted_tests_detail(changed, root, max_files=max_files)
    return selected


def _resolve_ts_import(base_file: Path, spec: str) -> Path | None:
    if not spec.startswith("."):
        return None
    cand = (base_file.parent / spec).resolve()
    for suffix in ("", ".ts", ".tsx", ".js", ".mjs"):
        target = Path(str(cand) + suffix) if suffix and not str(cand).endswith(suffix) else cand
        if target.is_file():
            return target
    if cand.is_dir():
        for idx in ("index.ts", "index.tsx", "index.js", "index.mjs"):
            if (cand / idx).is_file():
                return (cand / idx).resolve()
    return None


def impacted_mobile_unit_tests(changed: list[str], root: Path) -> list[str]:
    """基于 mobile/src/** 的 TS/JS 反向传递导入图找出所有受影响的 tests/test_mobile_*_unit.py。"""
    mobile_src = root / "mobile" / "src"
    seeds: set[Path] = set()
    for rel in changed:
        if rel.startswith("mobile/src/"):
            p = (root / rel).resolve()
            if p.is_file():
                seeds.add(p)
    if not seeds or not mobile_src.is_dir():
        return []

    ts_rev: dict[Path, set[Path]] = {}
    for path in sorted(mobile_src.rglob("*")):
        if not path.is_file() or path.suffix not in (".ts", ".tsx", ".js", ".mjs"):
            continue
        rp = path.resolve()
        text = path.read_text(encoding="utf-8", errors="ignore")
        for match in TS_IMPORT_RE.finditer(text):
            spec = match.group(1) or match.group(2)
            dep = _resolve_ts_import(rp, spec)
            if dep is not None and dep != rp:
                ts_rev.setdefault(dep, set()).add(rp)

    affected = set(seeds)
    stack = list(seeds)
    while stack:
        cur = stack.pop()
        for nxt in ts_rev.get(cur, ()):
            if nxt not in affected:
                affected.add(nxt)
                stack.append(nxt)

    mjs_to_py: dict[str, set[str]] = {}
    for py_test in sorted((root / "tests").glob("test_mobile_*_unit.py")):
        body = py_test.read_text(encoding="utf-8", errors="ignore")
        for mjs_name in MJS_NAME_RE.findall(body):
            mjs_to_py.setdefault(mjs_name, set()).add(py_test.relative_to(root).as_posix())

    hits: set[str] = set()
    support_dir = root / "tests" / "support"
    if support_dir.is_dir():
        for mjs in sorted(support_dir.glob("*unit*.mjs")):
            body = mjs.read_text(encoding="utf-8", errors="ignore")
            for match in TS_IMPORT_RE.finditer(body):
                spec = match.group(1) or match.group(2)
                dep = _resolve_ts_import(mjs.resolve(), spec)
                if dep in affected:
                    hits |= mjs_to_py.get(mjs.name, set())
                    break
    return sorted(hits)


def _add_if_exists(root: Path, bucket: list[str], rel: str) -> None:
    if (root / rel).is_file() and rel not in bucket:
        bucket.append(rel)


def _route_changed_file(
    rel: str,
    root: Path,
    flags: dict[str, bool],
    py_files: list[str],
    pytest_unit: list[str],
    pytest_browser: list[str],
) -> None:
    if rel.endswith(".py") and rel.startswith(("src/", "tests/", "scripts/")) and (root / rel).is_file():
        py_files.append(rel)
    if rel.startswith("src/"):
        flags["run_mypy"] = True
        _add_if_exists(root, pytest_unit, f"tests/test_{Path(rel).stem}.py")
    elif rel.startswith("scripts/"):
        stem = Path(rel).stem
        _add_if_exists(root, pytest_unit, f"tests/test_{stem}.py")
        if stem in ("smoke", "verify_live", "safari_smoke", "linux_check", "run_static_checks", "check_mobile_dist", "lint_static_guards"):
            _add_if_exists(root, pytest_unit, "tests/test_verify_infra.py")
        if stem.startswith("run_tests"):
            for name in ("tests/test_run_tests.py", "tests/test_run_tests_plan.py", "tests/test_run_tests_quiet.py"):
                _add_if_exists(root, pytest_unit, name)
    elif rel.startswith("tests/test_") and rel.endswith(".py"):
        bucket = pytest_browser if ("browser" in Path(rel).name or rel == "tests/test_mobile_dev_guard.py") else pytest_unit
        _add_if_exists(root, bucket, rel)
    elif rel.startswith("mobile/"):
        flags["has_mobile_change"] = True
        flags["run_mobile_check"] = True
        _add_if_exists(root, pytest_unit, f"tests/test_mobile_{Path(rel).stem}_unit.py")
        for needle, targets in MOBILE_BROWSER_RULES:
            if needle in rel:
                for target in targets:
                    bucket = pytest_browser if ("browser" in target or target.endswith("dev_guard.py")) else pytest_unit
                    _add_if_exists(root, bucket, target)
    elif rel.startswith("web/assets/"):
        if rel.startswith("web/assets/gpu/"):
            flags["run_frontend_check"] = True
        for target in WEB_ASSETS_CORE_TESTS:
            _add_if_exists(root, pytest_unit, target)
        lower_rel = rel.lower()
        for needle, targets in WEB_ASSETS_RULES:
            if needle in lower_rel:
                for target in targets:
                    _add_if_exists(root, pytest_unit, target)
    elif rel.startswith("frontend/"):
        flags["run_frontend_check"] = True
        for target in ("tests/test_web_frontend.py", "tests/test_gpu_frontend.py"):
            _add_if_exists(root, pytest_unit, target)
    elif rel.startswith("core/"):
        flags["run_core_test"] = True
        flags["run_mobile_check"] = True
    elif rel in ("Makefile", "AGENTS.md"):
        _add_if_exists(root, pytest_unit, "tests/test_verify_infra.py")


def plan_checks(
    changed: list[str],
    root: Path,
    *,
    fast: bool = False,
    all_mobile: bool = False,
    max_files: int | None = None,
) -> dict[str, object]:
    """根据改动文件列表推导最小高信号检查集合（默认无截断）。"""
    py_files: list[str] = []
    pytest_unit: list[str] = []
    pytest_browser: list[str] = []
    truncated_unit: list[str] = []
    flags = {
        "run_mypy": False,
        "run_mobile_check": all_mobile,
        "run_frontend_check": False,
        "run_core_test": False,
        "has_mobile_change": all_mobile,
    }

    if all_mobile:
        for p in sorted((root / "tests").glob("test_mobile_*_unit.py")):
            _add_if_exists(root, pytest_unit, p.relative_to(root).as_posix())

    for rel in changed:
        _route_changed_file(rel, root, flags, py_files, pytest_unit, pytest_browser)

    for mobile_unit in impacted_mobile_unit_tests(changed, root):
        _add_if_exists(root, pytest_unit, mobile_unit)

    py_selected, py_truncated = impacted_tests_detail(changed, root, max_files=max_files)
    for impacted in py_selected:
        _add_if_exists(root, pytest_unit, impacted)
    for dropped in py_truncated:
        if (root / dropped).is_file() and dropped not in pytest_unit and dropped not in truncated_unit:
            truncated_unit.append(dropped)

    if flags["has_mobile_change"] and not any(t.startswith("tests/test_mobile_") for t in pytest_unit):
        for p in sorted((root / "tests").glob("test_mobile_*_unit.py")):
            _add_if_exists(root, pytest_unit, p.relative_to(root).as_posix())

    return {
        "py_files": sorted(set(py_files)),
        "run_mypy": flags["run_mypy"],
        "run_core_test": flags["run_core_test"],
        "run_frontend_check": flags["run_frontend_check"],
        "run_mobile_check": flags["run_mobile_check"],
        "pytest_unit": pytest_unit,
        "pytest_browser": [] if fast else pytest_browser,
        "truncated_unit": truncated_unit,
        "incomplete": bool(truncated_unit),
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
        if len(unit_tests) > PARALLEL_UNIT_THRESHOLD:
            cmds.append([uv_bin, "run", "--frozen", "python", "-I", "scripts/run_tests.py", "--", *unit_tests])
        else:
            cmds.append([uv_bin, "run", "--frozen", "pytest", "-q", "-m", "not browser_serial and not exclusive", *unit_tests])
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
    parser.add_argument(
        "--max-files", type=int, default=None, help="可选限制传递导入选中的最多测试文件数（超限时打印截断清单并标记结果不完整）"
    )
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

    plan = plan_checks(changed, ROOT, fast=args.fast, all_mobile=args.all_mobile, max_files=args.max_files)
    truncated = list(plan["truncated_unit"])  # type: ignore[arg-type]
    if truncated:
        print(f"\n[smoke] INCOMPLETE: 已按 --max-files={args.max_files} 截断 {len(truncated)} 个受影响测试文件，本次结果不完整：")
        for item in truncated:
            print(f"  [truncated] {item}")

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
    extra_meta: dict[str, object] = {"incomplete": bool(truncated), "truncated_unit": truncated}
    with tempfile.TemporaryDirectory(prefix="gxr-smoke-junit-") as junit_dir:
        junit_parts: list[Path] = []
        for idx, cmd in enumerate(cmds):
            run_cmd = list(cmd)
            step_env = dict(env)
            if "scripts/run_tests.py" in run_cmd and "--" in run_cmd:
                sep = run_cmd.index("--")
                target_files = run_cmd[sep + 1 :]
                run_cmd = run_cmd[:sep]
                part = Path(junit_dir) / f"smoke-{idx}.xml"
                junit_parts.append(part)
                step_env["PYTEST_ADDOPTS"] = shlex.join(["-m", "not browser_serial and not exclusive", f"--junitxml={part}", *target_files])
                step_env["GXR_TIMING_HISTORY"] = "0"
            elif "pytest" in run_cmd:
                part = Path(junit_dir) / f"smoke-{idx}.xml"
                run_cmd.insert(run_cmd.index("pytest") + 1, f"--junitxml={part}")
                junit_parts.append(part)
            step_t0 = time.monotonic()
            code = _exec(run_cmd, step_env)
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
                    extra=extra_meta,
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
            extra=extra_meta,
        )
    if truncated:
        print(f"\nsmoke 已通过所选子集，但因截断 {len(truncated)} 个文件结果标记为不完整（INCOMPLETE）。", file=sys.stderr)
        return 0
    print("\nsmoke 全部通过。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
