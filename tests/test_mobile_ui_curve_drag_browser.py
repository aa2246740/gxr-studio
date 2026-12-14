"""手机上拖曲线点：点跟着手指走，曲线盒子在拖动中不挪位。

在 390×844 和 430×932 里用真实触摸事件拖主曲线。旧版式会在按下时把盒子挪走，
这个回归必须在修之前失败。stdout 只留测量数字，不印照片名。
"""

from __future__ import annotations

import json
import re
import subprocess
from pathlib import Path
from typing import Any

import pytest

from conftest import REAL_HOME
from gpu_support import find_chrome
from support import samples
from test_mobile_ui_browser import MODULES, PKG, RUNTIME, SAMPLES, _need, _pairs

pytestmark = pytest.mark.browser_serial

REPO = Path(__file__).resolve().parents[1]
DRIVER = REPO / "tests" / "support" / "mobile_ui_curve_drag_browser.mjs"


def _redacted_tail(text: str) -> str:
    cleaned = re.sub(r"/(?:Volumes|Users|private|var/folders|tmp)/\S+", "[path]", text)
    return cleaned[-240:].strip()


def test_curve_point_follows_the_finger(tmp_path: Path) -> None:
    files = _pairs()
    samples.need_sample(len(files) >= 2, f"need a DNG+JPG pair in {SAMPLES}")
    _need(len(files) >= 2, f"need a DNG+JPG pair in {SAMPLES}")
    _need(PKG.is_file(), "wasm package is missing; run make core-wasm")
    _need(MODULES.is_dir(), "mobile/node_modules is missing")
    _need(find_chrome() is not None or RUNTIME.is_file(), "pinned Chrome is missing")
    _need(RUNTIME.is_file(), "pinned Playwright runtime is missing")
    manifest = tmp_path / "files.json"
    manifest.write_text(json.dumps({"pairs": [str(files[0]), str(files[1])]}), encoding="utf-8")
    from support import shared_browser

    base_url, _log = shared_browser.get_vite(SAMPLES)
    runtime_path, env = shared_browser.runtime_for_driver(RUNTIME, REAL_HOME)
    result = subprocess.run(
        ["node", str(DRIVER), str(runtime_path), base_url, str(manifest)],
        cwd=REPO,
        env=env,
        check=False,
        capture_output=True,
        text=True,
        timeout=600,
    )
    line = result.stdout.strip().splitlines()[-1] if result.stdout.strip() else ""
    if line.startswith("{"):
        report: dict[str, Any] = json.loads(line)
    else:
        report = {"ok": False, "failures": [f"driver produced no JSON rc={result.returncode} {_redacted_tail(result.stderr)}".strip()]}
    assert result.returncode == 0, report.get("failures")
    assert report["ok"], report.get("failures")
    assert report["pointerTypes"] == ["touch"]
    assert [row["viewport"] for row in report["runs"]] == ["390x844", "430x932"]
