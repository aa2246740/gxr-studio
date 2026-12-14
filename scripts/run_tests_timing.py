#!/usr/bin/env python3
"""测试运行计时汇总、性能红线告警与 timing_history.jsonl 落盘。

仅输出红线告警，绝不因超线把本已通过的功能检查改判为失败（红线触发排查，不阻断正确性判定）。
口径说明：
- ``case_time_sum_s`` 为全部 JUnit ``testcase/@time`` 之和（用例耗时和，并非内核 CPU 时间）；
- ``commit`` 在工作区存在未提交改动时带 ``-dirty-<diff8>`` 后缀，同时记录 ``dirty`` 与 ``diff_sha256``；
- ``perf_redlines.json`` 同时维护 ``gate`` 档、``full`` 档墙钟红线与并行效率（用例耗时和 ÷ 墙钟）红线。
"""

from __future__ import annotations

import hashlib
import json
import os
import subprocess
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
REDLINES_PATH = Path(__file__).resolve().parent / "perf_redlines.json"
HISTORY_ENV = "GXR_TIMING_HISTORY"


def load_redline_config(path: Path = REDLINES_PATH) -> dict[str, Any]:
    if not path.is_file():
        return {}
    return dict(json.loads(path.read_text(encoding="utf-8")))


def load_redlines(path: Path = REDLINES_PATH, *, tier: str = "gate") -> dict[str, float]:
    data = load_redline_config(path)
    key = "full_redlines_s" if tier == "full" and "full_redlines_s" in data else "redlines_s"
    raw = data.get(key, {})
    return {str(k): float(v) for k, v in raw.items()}


def load_efficiency_redlines(path: Path = REDLINES_PATH) -> dict[str, float]:
    data = load_redline_config(path)
    raw = data.get("parallel_efficiency_min", {})
    return {str(k): float(v) for k, v in raw.items()}


def current_loadavg() -> list[float]:
    try:
        return [round(v, 2) for v in os.getloadavg()]
    except OSError:
        return []


def current_commit_info(root: Path = ROOT) -> tuple[str, bool, str | None]:
    """返回 (commit 标识, 是否脏工作区, 未提交改动摘要前 8 位或 None)。"""
    proc = subprocess.run(["git", "rev-parse", "--short=8", "HEAD"], cwd=root, capture_output=True, text=True, check=False)  # noqa: S603
    base = proc.stdout.strip() if proc.returncode == 0 else "unknown"
    status = subprocess.run(["git", "status", "--porcelain"], cwd=root, capture_output=True, text=True, check=False)  # noqa: S603
    dirty_lines = [ln for ln in status.stdout.splitlines() if ln.strip()] if status.returncode == 0 else []
    if not dirty_lines:
        return base, False, None
    diff_proc = subprocess.run(["git", "diff", "HEAD"], cwd=root, capture_output=True, check=False)  # noqa: S603
    hasher = hashlib.sha256()
    hasher.update(diff_proc.stdout if diff_proc.returncode == 0 else b"")
    hasher.update(b"\n--status--\n")
    hasher.update("\n".join(sorted(dirty_lines)).encode("utf-8"))
    diff_sha = hasher.hexdigest()[:8]
    return f"{base}-dirty-{diff_sha}", True, diff_sha


def current_commit(root: Path = ROOT) -> str:
    commit, _dirty, _sha = current_commit_info(root)
    return commit


def _junit_stage_bucket(path: Path) -> str:
    parent = path.parent.name
    if parent.startswith("shard-"):
        return "compute"
    if parent.startswith("browser"):
        return "browser"
    if parent.startswith("exclusive"):
        return "exclusive"
    return "other"


def summarize_junits(paths: list[Path]) -> tuple[int, float, list[dict[str, Any]], dict[str, float], dict[str, float]]:
    """汇总全部子分片 JUnit，返回 (总用例数, 用例耗时和, 最慢 20 条用例, 逐例耗时字典, 分阶段用例耗时和)。"""
    cases: list[tuple[float, str]] = []
    durations: dict[str, float] = {}
    stage_sums: dict[str, float] = {}
    for path in paths:
        if not path.is_file():
            continue
        bucket = _junit_stage_bucket(path)
        try:
            root = ET.parse(path).getroot()  # noqa: S314
        except (OSError, ET.ParseError):
            continue
        for tc in root.iter("testcase"):
            try:
                sec = float(tc.attrib.get("time", "0") or 0)
            except ValueError:
                sec = 0.0
            cls = tc.attrib.get("classname", "")
            name = tc.attrib.get("name", "")
            key = f"{cls}::{name}" if cls else name
            val = max(0.0, sec)
            cases.append((val, key))
            durations[key] = round(durations.get(key, 0.0) + val, 3)
            stage_sums[bucket] = stage_sums.get(bucket, 0.0) + val
    cases.sort(key=lambda item: item[0], reverse=True)
    case_time_sum_s = round(sum(s for s, _ in cases), 2)
    top20 = [{"case": name, "seconds": round(sec, 2)} for sec, name in cases[:20]]
    rounded_stages = {k: round(v, 2) for k, v in stage_sums.items()}
    return len(cases), case_time_sum_s, top20, durations, rounded_stages


def compute_parallel_efficiency(
    stage_s: dict[str, float],
    stage_case_sums: dict[str, float],
    *,
    workers: int,
    browser_lanes: int,
) -> dict[str, float]:
    """计算各并行阶段的并行效率（用例耗时和 ÷ 墙钟）。"""
    eff: dict[str, float] = {}
    comp_wall = float(stage_s.get("compute", 0.0))
    comp_sum = float(stage_case_sums.get("compute", 0.0))
    if workers >= 2 and comp_wall >= 10.0 and comp_sum > 0:
        eff["compute"] = round(comp_sum / comp_wall, 2)
    br_wall = float(stage_s.get("browser", 0.0))
    br_sum = float(stage_case_sums.get("browser", 0.0))
    if browser_lanes >= 2 and br_wall >= 10.0 and br_sum > 0:
        eff["browser"] = round(br_sum / br_wall, 2)
    par_wall = comp_wall + br_wall
    par_sum = comp_sum + br_sum
    if workers >= 2 and par_wall >= 20.0 and par_sum > 0:
        eff["overall"] = round(par_sum / par_wall, 2)
    return eff


def check_redlines(
    stage_s: dict[str, float],
    top_cases: list[dict[str, Any]],
    *,
    kind: str = "test",
    tier: str = "gate",
    parallel_efficiency: dict[str, float] | None = None,
    workers: int = 1,
    browser_lanes: int = 1,
    path: Path = REDLINES_PATH,
) -> list[str]:
    """对比 scripts/perf_redlines.json（含 gate/full 墙钟与并行效率红线），返回超线告警文案列表。"""
    limits = load_redlines(path, tier=tier)
    warnings: list[str] = []
    mapping = {
        "total": "smoke_wall" if kind == "smoke" else "make_check_wall",
        "static": "static_wall",
        "compute": "compute_wall",
        "browser": "browser_wall",
        "exclusive": "exclusive_wall",
    }
    for stage, key in mapping.items():
        if stage in stage_s and key in limits and stage_s[stage] > limits[key]:
            warnings.append(f"[perf-redline] ({tier}) {stage} 墙钟 {stage_s[stage]:.1f}s 超过红线 {limits[key]:.0f}s")
    single_limit = limits.get("single_case")
    if single_limit is not None and top_cases:
        slow = [row for row in top_cases if float(row["seconds"]) > single_limit]
        if slow:
            worst = slow[0]
            warnings.append(
                f"[perf-redline] ({tier}) {len(slow)} 个单用例超过 {single_limit:.0f}s 红线（最慢 {worst['seconds']:.1f}s：{worst['case']}）"
            )
    if kind != "smoke" and parallel_efficiency:
        eff_limits = load_efficiency_redlines(path)
        if workers >= 5 and "compute" in parallel_efficiency and "compute" in eff_limits:
            if float(stage_s.get("compute", 0.0)) >= 30.0 and parallel_efficiency["compute"] < eff_limits["compute"]:
                warnings.append(
                    f"[perf-redline] ({tier}) compute 并行效率 {parallel_efficiency['compute']:.2f}x 低于红线 {eff_limits['compute']:.2f}x"
                )
        if browser_lanes >= 4 and "browser" in parallel_efficiency and "browser" in eff_limits:
            if float(stage_s.get("browser", 0.0)) >= 30.0 and parallel_efficiency["browser"] < eff_limits["browser"]:
                warnings.append(
                    f"[perf-redline] ({tier}) browser 并行效率 {parallel_efficiency['browser']:.2f}x 低于红线 {eff_limits['browser']:.2f}x"
                )
        if workers >= 5 and "overall" in parallel_efficiency and "overall" in eff_limits:
            par_wall = float(stage_s.get("compute", 0.0)) + float(stage_s.get("browser", 0.0))
            if par_wall >= 60.0 and parallel_efficiency["overall"] < eff_limits["overall"]:
                warnings.append(
                    f"[perf-redline] ({tier}) 并行阶段总效率 {parallel_efficiency['overall']:.2f}x 低于红线 {eff_limits['overall']:.2f}x"
                )
    return warnings


def record_timing(
    *,
    kind: str,
    stage_s: dict[str, float],
    junit_parts: list[Path],
    workers: int,
    browser_lanes: int,
    status: int,
    extra: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """打印摘要与红线告警，并在 GXR_TIMING_HISTORY 设置时追加一行 JSONL。"""
    tier = os.environ.get("GXR_TEST_TIER", "gate")
    commit, dirty, diff_sha = current_commit_info()
    case_count, case_time_sum_s, top20, case_durations, stage_case_sums = summarize_junits(junit_parts)
    eff = compute_parallel_efficiency(stage_s, stage_case_sums, workers=workers, browser_lanes=browser_lanes)
    warnings = check_redlines(
        stage_s,
        top20,
        kind=kind,
        tier=tier,
        parallel_efficiency=eff,
        workers=workers,
        browser_lanes=browser_lanes,
    )
    entry: dict[str, Any] = {
        "ts": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "kind": kind,
        "commit": commit,
        "dirty": dirty,
        "tier": tier,
        "status": status,
        "workers": workers,
        "browser_lanes": browser_lanes,
        "loadavg": current_loadavg(),
        "stage_s": {k: round(v, 2) for k, v in stage_s.items()},
        "case_count": case_count,
        "case_time_sum_s": case_time_sum_s,
        "stage_case_time_sum_s": stage_case_sums,
        "parallel_efficiency": eff,
        "slowest": top20,
        "case_durations": case_durations,
        "redline_warnings": warnings,
    }
    if diff_sha is not None:
        entry["diff_sha256"] = diff_sha
    if extra:
        entry.update(extra)

    parts = ", ".join(f"{k}={v:.1f}s" for k, v in entry["stage_s"].items())
    eff_note = f" eff={eff}" if eff else ""
    print(
        f"[timing] {kind} commit={commit} tier={tier} cases={case_count} "
        f"case_time_sum={case_time_sum_s:.1f}s ({parts}){eff_note} load={entry['loadavg']}",
        flush=True,
    )
    for msg in warnings:
        print(msg, flush=True)

    history = os.environ.get(HISTORY_ENV, "").strip()
    if history and history.lower() not in {"0", "off", "none", "false"}:
        target = Path(history)
        if not target.is_absolute():
            target = ROOT / target
        target.parent.mkdir(parents=True, exist_ok=True)
        with target.open("a", encoding="utf-8") as handle:
            handle.write(json.dumps(entry, ensure_ascii=False) + "\n")
    return entry
