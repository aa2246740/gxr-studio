"""A lint for accidental leaks in the export-pipeline tests (Sol r4, threat model in docs/mobile.md).

The threat model: test code written in this repo's normal style, run with ``make test``,
``make check`` or pytest ``-q`` / ``-v`` / ``-vv``, must not leak photo-derived data by accident.
The guarantee comes from the redacted helpers in ``tests/support/export_pipeline_cases.py``; this
lint only catches the usual slips, over every ``tests/test_core_parity_export_pipeline*.py``,
``tests/test_core_parity_jpeg_optimize.py`` (real photos too) and the export-pipeline canary
support files. It does not try to resolve aliases or class-method tricks
(deliberately adversarial code is code review's job). Each violation is a rule code plus file:line:

- ``E_ASSERT``: a bare ``assert`` comparing anything but plain scalars (including ``len`` of a
  non-literal, and dynamic f-string format specs);
- ``E_RAISE``: ``raise AssertionError(...)`` or ``pytest.fail(...)`` with non-literal content
  (the message positional or as ``reason=`` / ``msg=``);
- ``E_OUTPUT``: ``print``, ``logging``, ``sys.stdout`` / ``sys.stderr`` or ``warnings.warn``;
- ``E_IDS``: parametrize ids that are not literals or ``anon_ids(<count>)``, a non-literal
  ``pytest.param(id=...)``, or fixture ``params`` / ``ids`` that are not literals;
- ``E_LABEL``: ``check(...)`` with a label that is not a literal string (positional or ``label=``);
- ``E_NPTEST``: any ``np.testing`` / ``numpy.testing`` use, or an ``assert_array_*`` /
  ``assert_allclose`` call: they print the array values; use ``same_pixels``;
- ``E_SYNTHETIC``: ``synthetic_failure`` (which prints its text) outside the WASM test.

Arguments are looked up the same way for every call: the positional slot first, then the keyword;
``*args`` / ``**kwargs`` count as non-literal. The other helpers print their label only as a hash
(with the caller's file:line), so their labels need no rule. The report adds a fixed hint per rule.
"""

from __future__ import annotations

import importlib.util
from pathlib import Path
from typing import Any

from support.export_pipeline_cases import check, lint_report

ROOT = Path(__file__).resolve().parents[1]
TESTS = ROOT / "tests"


def _redaction_mod() -> Any:
    spec = importlib.util.spec_from_file_location("gxr_lint_test_redaction", ROOT / "scripts" / "lint_test_redaction.py")
    check(spec is not None and spec.loader is not None, "redaction lint script missing")
    if spec is None or spec.loader is None:
        raise RuntimeError("redaction lint script missing")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


_REDACTION = _redaction_mod()
lint = _REDACTION.lint
PROBE = _REDACTION.PROBE
SLIP_MARK = _REDACTION.SLIP_MARK


def _files() -> list[Path]:
    return list(_REDACTION.target_files(TESTS))


def _deliberate(f: Path, violation: str) -> bool:
    return bool(_REDACTION.is_deliberate_probe(f, violation))


def test_export_pipeline_tests_pass_the_lint() -> None:
    files = _files()
    check(len(files) >= 7, "export-pipeline test files are missing")
    found = [(f, v) for f in files for v in lint(f.read_text(encoding="utf-8"), f.name)]
    lint_report([v for f, v in found if not _deliberate(f, v)])
    marked = [v for f, v in found if _deliberate(f, v)]
    check(marked == [f"E_LABEL {PROBE}:{_marked_line()}"], "the probe's marked slip is not exactly one E_LABEL")


def _marked_line() -> int:
    lines = (TESTS / "support" / PROBE).read_text(encoding="utf-8").split("\n")
    return next(i for i, line in enumerate(lines, 1) if line.rstrip().endswith(SLIP_MARK))


def test_lint_catches_the_known_patterns() -> None:
    bad = {
        "assert got == py_file": "E_ASSERT",
        "assert len(lens) == 0": "E_ASSERT",
        'assert len({"lens": lens}) == 0': "E_ASSERT",
        'assert 1 == 2, f"{0:{lens}}"': "E_ASSERT",
        "assert code == 0, payload": "E_ASSERT",
        "raise AssertionError(lens)": "E_RAISE",
        "pytest.fail(lens, pytrace=False)": "E_RAISE",
        "print(lens)": "E_OUTPUT",
        "import logging": "E_OUTPUT",
        "sys.stdout.write(lens)": "E_OUTPUT",
        "warnings.warn(lens)": "E_OUTPUT",
        "@pytest.mark.parametrize('c', CASES)\ndef test_x(c):\n    pass\n": "E_IDS",
        "@pytest.mark.parametrize('c', [0], ids=[lens])\ndef test_x(c):\n    pass\n": "E_IDS",
        "@pytest.mark.parametrize('c', [0], ids=anon_ids(lens, [0]))\ndef test_x(c):\n    pass\n": "E_IDS",
        "@pytest.mark.parametrize('c', [pytest.param(0, id=lens)], ids=['safe'])\ndef test_x(c):\n    pass\n": "E_IDS",
        "@pytest.fixture(params=[lens])\ndef f(request):\n    return 1\n": "E_IDS",
        'check(False, f"{lens}")': "E_LABEL",
        # Sol r5 P2-01: keyword forms follow the positional rule.
        'pytest.fail(reason=f"{lens} metadata mismatch", pytrace=False)': "E_RAISE",
        "pytest.fail(msg=lens)": "E_RAISE",
        "pytest.fail(*parts)": "E_RAISE",
        'check(ok=False, label=f"{lens} metadata")': "E_LABEL",
        "check(False, **opts)": "E_LABEL",
        # Sol r5 P2-02: numpy.testing prints the arrays.
        "np.testing.assert_array_equal(got, want)": "E_NPTEST",
        "np.testing.assert_allclose(got, want)": "E_NPTEST",
        "numpy.testing.assert_equal(got, want)": "E_NPTEST",
        "assert_allclose(got, want)": "E_NPTEST",
        "npt.assert_array_almost_equal(got, want)": "E_NPTEST",
        "from numpy.testing import assert_equal": "E_NPTEST",
        "from numpy import testing": "E_NPTEST",
        "import numpy.testing": "E_NPTEST",
        "t = np.testing": "E_NPTEST",
        'synthetic_failure(ok, text, "x")': "E_SYNTHETIC",
    }
    for src, rule in bad.items():
        found = lint(src, "probe.py")
        check(len(found) >= 1 and all(v.startswith(rule) for v in found), "the lint misses a known pattern")
    good = [
        "assert True",
        'assert 1 in (1, 2), "plain"',
        "assert len((1, 2)) == 2",
        'check(ok, "literal label")',
        'raise AssertionError("literal")',
        'pytest.fail("literal", pytrace=False)',
        'pytest.fail(reason="literal", pytrace=False)',
        'check(ok=False, label="literal")',
        'same_redacted(got, want, f"{stem} labels")',
        'same_pixels(got, want, label=f"{stem} canvas")',
        "np.argwhere(got != want)",
        "@pytest.mark.parametrize('c', [0, 1])\ndef test_x(c):\n    pass\n",
        "@pytest.mark.parametrize('c', CASES, ids=anon_ids(len(CASES)))\ndef test_x(c):\n    pass\n",
        "@pytest.mark.parametrize('c', CASES, ids=['a', 'b'])\ndef test_x(c):\n    pass\n",
        "@pytest.fixture(params=[1, 2])\ndef f(request):\n    return 1\n",
    ]
    for src in good:
        check(len(lint(src, "probe.py")) == 0, "the lint flags a plain pattern")


# Sol r5's ten slips (its probes/test_core_parity_export_pipeline_slips.py, inputs unchanged). The
# six helper calls are safe now (labels hashed; the canary probe runs them); the other four fail.
SOL_R5_SLIPS = """
def test_metadata_label(photo):
    same_redacted({"lens": photo}, {"lens": "expected"}, f"{photo} metadata")
def test_file_label(photo):
    same_file_redacted(photo.encode(), b"expected", f"{photo} export")
def test_pixels_label(photo):
    same_pixels(np.zeros(1, np.uint8), np.ones(1, np.uint8), f"{photo} canvas")
def test_cli_label(photo):
    cli_ok(2, {"error": {"kind": "bad_input", "message": photo}}, f"{photo} prepare")
def test_missing_output_label(photo):
    produced(None, {"error": {"kind": "bad_input"}}, f"{photo} complete")
def test_error_kind_label(photo):
    same_kind({"error": {"kind": "bad_input"}}, "json", f"{photo} kind")
def test_check_keyword_label(photo):
    check(ok=False, label=f"{photo} metadata")
def test_pytest_fail_keyword(photo):
    pytest.fail(reason=f"{photo} metadata mismatch", pytrace=False)
def test_numpy_pixels():
    np.testing.assert_array_equal(got, want)
def test_numpy_allclose():
    np.testing.assert_allclose(got, want)
"""


def test_lint_flags_sol_r5_slips() -> None:
    want = ["E_LABEL slips.py:15", "E_RAISE slips.py:17", "E_NPTEST slips.py:19", "E_NPTEST slips.py:21"]
    check(lint(SOL_R5_SLIPS, "slips.py") == sorted(want, key=lambda v: (v.split()[1], v)), "the lint misses a Sol r5 slip")


def test_lint_report_names_the_rule_file_and_line(tmp_path: Path) -> None:
    """P3-01: a violation is reported as its rule code and file:line, so it can be fixed."""
    import subprocess
    import sys

    bad = tmp_path / "test_core_parity_export_pipeline_bad.py"
    bad.write_text("def test_missing():\n    assert got == want\n    np.testing.assert_allclose(got, want)\n", encoding="utf-8")
    code = "import sys; sys.path[:0] = ['%s']; from support.export_pipeline_cases import lint_report; " % TESTS
    code += "from test_core_parity_export_pipeline_guard import lint; from pathlib import Path; "
    code += "p = Path('%s'); lint_report(lint(p.read_text(), p.name))" % bad
    proc = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, check=False, timeout=60)  # noqa: S603  # nosec B603
    check(proc.returncode != 0, "a violation did not fail the lint")
    out = proc.stdout + proc.stderr
    check("E_ASSERT test_core_parity_export_pipeline_bad.py:2" in out, "the report lacks the rule, file and line")
    check("E_NPTEST test_core_parity_export_pipeline_bad.py:3" in out, "the report lacks the numpy.testing rule")
    check("E_NPTEST: compare arrays with same_pixels" in out, "the report lacks the same_pixels hint")
