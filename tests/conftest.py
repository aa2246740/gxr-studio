"""测试总则：

- 任何测试都不能碰 /Volumes 下的真实卷（用户的卡就插在读卡器里）：`forbid_volumes` 在读写、列目录时直接抛错；
- 默认图库 `~/Pictures/GXR Studio`、导出目录、应用数据目录都被保护（写入即拒绝），测试一律用临时目录；
- 全程禁止联网（M1 验收 8）；
- 手机开发服务器默认不发内置的默认校准包（`GXR_MOBILE_DEFAULT_CALIB=off`，等于默认校准下载不下来），没导入校准时
  照旧是中性转换；测默认校准的用例（test_mobile_default_calib.py）自己把它打开或换成别的文件。
"""

from __future__ import annotations

import os
import shutil
import stat
import sys
from pathlib import Path
from typing import Any

import pytest

from gxr_studio import audit

REAL_HOME = Path.home()
for _p in (
    REAL_HOME / "Pictures" / "GXR Studio",
    REAL_HOME / "Pictures" / "GXR 导出",
    REAL_HOME / "Library" / "Application Support" / "GXR Studio",
):
    audit.protect(_p)
audit.forbid_volumes()
audit.forbid_network(True)

sys.path.insert(0, str(Path(__file__).parent))

from gxr_studio.config import Settings  # noqa: E402
from gxr_studio.devtools.synthetic_card import make_card  # noqa: E402
from gxr_studio.library.store import Library  # noqa: E402
from support import samples, tiers  # noqa: E402

PORT = 8765


def pytest_configure(config):
    config.addinivalue_line("markers", f"{samples.REQUIRED_MARK}(reason): 缺真实样本，GXR_REQUIRE_SAMPLES=1 时在 setup 失败")


def pytest_runtest_setup(item):
    samples.fail_if_marked(item)


@pytest.hookimpl(hookwrapper=True)
def pytest_runtest_makereport(item, call):
    outcome = yield
    rep = outcome.get_result()
    if rep.when in ("setup", "call") and rep.failed:
        item._gxr_failed = True


def _force_writable(func: Any, path: str, _exc: BaseException) -> None:
    try:
        os.chmod(path, stat.S_IRWXU)
    except OSError:
        return
    try:
        func(path)
    except OSError:
        pass


def _prune_tmp_path(tmp_path: Path) -> None:
    """通过的用例立即回收 tmp_path（避免上千个参数化用例在单分片内堆积几十 GB 撑爆云机磁盘）。"""
    resolved = tmp_path.resolve()
    for root in audit.protected_roots():
        try:
            if Path(root).resolve().is_relative_to(resolved):
                audit.unprotect(root)
        except OSError:
            continue
    shutil.rmtree(tmp_path, onexc=_force_writable)


def pytest_collection_modifyitems(config, items):
    for item in items:
        if item.get_closest_marker("exclusive") is not None:
            continue
        is_browser = item.get_closest_marker("browser_serial") is not None
        if is_browser and tiers.is_full_only_browser(item.nodeid):
            item.add_marker(pytest.mark.full_only)
        elif not is_browser and tiers.is_full_only_compute(item.nodeid):
            item.add_marker(pytest.mark.full_only)
    if tiers.is_full() or any("::" in str(arg) for arg in config.args):
        return
    keep = []
    dropped = []
    for item in items:
        if item.get_closest_marker("full_only") is not None:
            dropped.append(item)
        else:
            keep.append(item)
    if dropped:
        config.hook.pytest_deselected(items=dropped)
        items[:] = keep


@pytest.fixture(scope="session")
def approved_frame_layouts():
    """摘要、独立参考和 JS 对照共用一份实际布局，只在这里注册一次。"""
    from test_frame_reference import build_frame_layouts

    return build_frame_layouts()


@pytest.fixture(autouse=True)
def _isolated_env(request, tmp_path, monkeypatch):
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setenv("HOME", str(home))
    for env_var, dirname in (("RUSTUP_HOME", ".rustup"), ("CARGO_HOME", ".cargo")):
        if not os.environ.get(env_var) and (REAL_HOME / dirname).is_dir():
            monkeypatch.setenv(env_var, str(REAL_HOME / dirname))
    if sys.platform == "win32":
        for name, value in {
            "USERPROFILE": str(home),
            "HOMEDRIVE": home.drive,
            "HOMEPATH": str(home)[len(home.drive) :],
            "APPDATA": str(home / "AppData" / "Roaming"),
            "LOCALAPPDATA": str(home / "AppData" / "Local"),
        }.items():
            monkeypatch.setenv(name, value)
    for name in (
        "GXR_STUDIO_HOME",
        "GXR_STUDIO_LIBRARY",
        "GXR_STUDIO_EXPORT",
        "GXR_STUDIO_VOLUMES",
        "GXR_STUDIO_TOKEN",
        "GXR_STUDIO_SENTRY_DSN",
        "GXR_STUDIO_SENTRY_ENVIRONMENT",
        "GXR_STUDIO_SENTRY_RELEASE",
    ):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("GXR_MOBILE_DEFAULT_CALIB", "off")
    audit.network_attempts(clear=True)
    try:
        yield
        assert audit.network_attempts(clear=True) == [], "测试期间出现了联网尝试"
    finally:
        if os.environ.get("GXR_KEEP_TEST_TMP") != "1" and not getattr(request.node, "_gxr_failed", False):
            _prune_tmp_path(tmp_path)


@pytest.fixture
def volumes(tmp_path) -> Path:
    v = tmp_path / "volumes"
    v.mkdir()
    return v


@pytest.fixture
def card(volumes):
    """全合成的假卡（不含大文件）。"""
    return make_card(volumes, samples=None)


@pytest.fixture
def real_card(volumes):
    """含 4 对真实样本的假卡（约 90 MB）；样本从 GXR_STUDIO_TEST_PARENT 找（见 support/samples.py），找不到就跳过。"""
    folder = samples.a12_50_samples()
    if not folder.is_dir():
        samples.missing("captures/a12-50 样本不在本机")
    return make_card(volumes, samples=folder)


@pytest.fixture
def settings(tmp_path, volumes) -> Settings:
    return Settings(
        library_dir=tmp_path / "library",
        home_dir=tmp_path / "app-home",
        export_dir=tmp_path / "exports",
        volumes_roots=(volumes,),
        token="test-token-123",
        port=PORT,
        min_free_bytes=0,
    )


@pytest.fixture
def lib(settings) -> Library:
    library = Library(settings.library_dir).open()
    yield library
    library.close()
