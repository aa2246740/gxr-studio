#!/usr/bin/env python3
"""测试运行计时汇总、性能红线告警与 timing_history.jsonl 落盘。

仅输出红线告警，绝不因超线把本已通过的功能检查改判为失败（红线触发排查，不阻断正确性判定）。
"""

from __future__ import annotations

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


def load_redlines(path: Path = REDLINES_PATH) -> dict[str, float]:
    if not path.is_file():
        return {}
    data = json.loads(path.read_text(encoding="utf-8"))
    raw = data.get("redlines_s", {})
    return {str(k): float(v) for k, v in raw.items()}


def current_loadavg() -> list[float]:
    try:
        return [round(v, 2) for v in os.getloadavg()]
    except OSError:
        return []


def current_commit(root: Path = ROOT) -> str:
    proc = subprocess.run(["git", "rev-parse", "--short=8", "HEAD"], cwd=root, capture_output=True, text=True, check=False)  # noqa: S603
    return proc.stdout.strip() if proc.returncode == 0 else "unknown"


def summarize_junits(paths: list[Path]) -> tuple[int, float, list[dict[str, Any]], dict[str, float]]:
    """汇总全部子分片 JUnit，返回 (总用例数, 累计 CPU 秒, 最慢 20 条用例, 逐例耗时字典)。"""
    cases: list[tuple[float, str]] = []
    durations: dict[str, float] = {}
    for path in paths:
        if not path.is_file():
            continue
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
    cases.sort(key=lambda item: item[0], reverse=True)
    cpu_s = round(sum(s for s, _ in cases), 2)
    top20 = [{"case": name, "seconds": round(sec, 2)} for sec, name in cases[:20]]
    return len(cases), cpu_s, top20, durations


def check_redlines(stage_s: dict[str, float], top_cases: list[dict[str, Any]], *, kind: str = "test") -> list[str]:
    """对比 scripts/perf_redlines.json，返回超线告警文案列表。"""
    limits = load_redlines()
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
            warnings.append(f"[perf-redline] {stage} 墙钟 {stage_s[stage]:.1f}s 超过红线 {limits[key]:.0f}s")
    single_limit = limits.get("single_case")
    if single_limit is not None and top_cases:
        slow = [row for row in top_cases if float(row["seconds"]) > single_limit]
        if slow:
            worst = slow[0]
            warnings.append(
                f"[perf-redline] {len(slow)} 个单用例超过 {single_limit:.0f}s 红线（最慢 {worst['seconds']:.1f}s：{worst['case']}）"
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
    case_count, cpu_s, top20, case_durations = summarize_junits(junit_parts)
    warnings = check_redlines(stage_s, top20, kind=kind)
    entry: dict[str, Any] = {
        "ts": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "kind": kind,
        "commit": current_commit(),
        "tier": os.environ.get("GXR_TEST_TIER", "gate"),
        "status": status,
        "workers": workers,
        "browser_lanes": browser_lanes,
        "loadavg": current_loadavg(),
        "stage_s": {k: round(v, 2) for k, v in stage_s.items()},
        "case_count": case_count,
        "cpu_s": cpu_s,
        "slowest": top20,
        "case_durations": case_durations,
        "redline_warnings": warnings,
    }
    if extra:
        entry.update(extra)

    parts = ", ".join(f"{k}={v:.1f}s" for k, v in entry["stage_s"].items())
    print(f"[timing] {kind} tier={entry['tier']} cases={case_count} cpu={cpu_s:.1f}s ({parts}) load={entry['loadavg']}", flush=True)
    for msg in warnings:
        print(msg, flush=True)

    history = os.environ.get(HISTORY_ENV, "").strip()
    if history:
        target = Path(history)
        target.parent.mkdir(parents=True, exist_ok=True)
        with target.open("a", encoding="utf-8") as handle:
            handle.write(json.dumps(entry, ensure_ascii=False) + "\n")
    return entry
