.PHONY: setup dev check check-static check-full lint type security test test-serial dast profile openapi notes web dawn-setup \
	core core-test core-wasm mobile-dev mobile-build mobile-check \
	smoke safari-smoke verify-live linux-check

# core/rust-toolchain.toml 里的版本。PATH 上 Homebrew 的 cargo 没有 wasm32 标准库，所以先放 rustup 的目录。
CORE_TOOLCHAIN := $(shell awk -F'"' '/^channel/ {print $$2; exit}' core/rust-toolchain.toml)

define with_rust
	@if ! command -v rustup >/dev/null 2>&1; then \
		echo "要编手机核心：先安装 rustup，再执行 rustup toolchain install $(CORE_TOOLCHAIN)"; \
		exit 1; \
	fi
	@PATH="$$(dirname "$$(rustup which --toolchain $(CORE_TOOLCHAIN) cargo)"):$$HOME/.cargo/bin:$$PATH" $(1)
endef

setup:
	uv sync --frozen
	git config core.hooksPath .githooks
	@if command -v rustup >/dev/null 2>&1; then \
		rustup target add wasm32-unknown-unknown; \
	else \
		echo "要编手机核心：先安装 rustup，再执行 rustup toolchain install $(CORE_TOOLCHAIN) && rustup target add wasm32-unknown-unknown"; \
	fi

dev: setup
	uv run --frozen gxr-studio

lint:
	uv run --frozen ruff check src tests scripts
	uv run --frozen ruff format --check src tests scripts
	uv run --frozen python scripts/lint_test_redaction.py
	uv run --frozen python scripts/lint_static_guards.py

type:
	uv run --frozen python scripts/run_static_checks.py --only type

security:
	uv run --frozen python scripts/scan_secrets.py
	uv run --frozen python scripts/private_bytes.py --tracked --dist
	uv run --frozen bandit -q -r src/gxr_studio -c pyproject.toml

check-static:
	uv run --frozen python scripts/run_static_checks.py

GXR_BROWSER_LANES ?= 4
GXR_TEST_TIER ?= gate
GXR_NO_COV ?= $(if $(filter full,$(GXR_TEST_TIER)),0,1)
GXR_QUIET_MAX_WAIT_S ?= $(if $(filter full,$(GXR_TEST_TIER)),600,30)
GXR_TIMING_HISTORY ?= local/timing_history.jsonl
GXR_TEST_WEIGHTS ?= scripts/test_weights.json

test:
	GXR_BROWSER_LANES=$(GXR_BROWSER_LANES) GXR_TEST_TIER=$(GXR_TEST_TIER) GXR_NO_COV=$(GXR_NO_COV) GXR_QUIET_MAX_WAIT_S=$(GXR_QUIET_MAX_WAIT_S) GXR_TIMING_HISTORY=$(GXR_TIMING_HISTORY) GXR_TEST_WEIGHTS=$(GXR_TEST_WEIGHTS) uv run --frozen python -I scripts/run_tests.py

test-serial:
	GXR_TEST_TIER=full uv run --frozen python -I -m pytest -q --durations=20 --reruns 1 --cov=gxr_studio --cov-report=term-missing --cov-fail-under=85

dast:
	uv run --frozen python -I -m pytest -q tests/test_security.py tests/test_ops.py

check: check-static core core-test core-wasm mobile-check
	GXR_REQUIRE_CORE=1 GXR_TEST_TIER=$(GXR_TEST_TIER) GXR_NO_COV=$(GXR_NO_COV) GXR_QUIET_MAX_WAIT_S=$(GXR_QUIET_MAX_WAIT_S) GXR_TIMING_HISTORY=$(GXR_TIMING_HISTORY) GXR_TEST_WEIGHTS=$(GXR_TEST_WEIGHTS) $(MAKE) test

check-full:
	GXR_TEST_TIER=full GXR_NO_COV=0 GXR_QUIET_MAX_WAIT_S=600 GXR_TIMING_HISTORY=$(GXR_TIMING_HISTORY) $(MAKE) check

profile:
	uv run --frozen python scripts/profile_hot.py

openapi:
	uv run --frozen python scripts/export_openapi.py

notes:
	uv run --frozen python scripts/release_notes.py

# 显卡预览引擎（frontend/，TypeScript + WGSL）→ web/assets/gpu/。产物要提交；只有改了 frontend/ 才需要。
web:
	pnpm -C frontend install --frozen-lockfile
	pnpm -C frontend run build

# 可选的 Node + Dawn 真机 WebGPU 对拍后端依赖（仅本机设 GXR_GPU_BACKEND=dawn 时需要，不进产物也不进默认 setup）。
dawn-setup:
	pnpm -C tools/dawn install --frozen-lockfile

# 原生对拍工具。Python 测试没编过它就跳过；make check 会先编，并设 GXR_REQUIRE_CORE=1。
core:
	$(call with_rust,cargo build --manifest-path core/Cargo.toml --release -p gxr-cli)

core-test:
	$(call with_rust,cargo fmt --manifest-path core/Cargo.toml --all --check)
	$(call with_rust,cargo clippy --manifest-path core/Cargo.toml --all-targets -- -D warnings)
	$(call with_rust,cargo test --manifest-path core/Cargo.toml)

# profile.wasm 继承 release，并且 panic=abort。产物给 wasm-bindgen 打成网页能 import 的包。
core-wasm:
	$(call with_rust,cargo build --manifest-path core/Cargo.toml --profile wasm --target wasm32-unknown-unknown -p gxr-wasm)
	$(call with_rust,wasm-bindgen --target web --out-dir mobile/src/wasm-pkg "$${CARGO_TARGET_DIR:-core/target}/wasm32-unknown-unknown/wasm/gxr_wasm.wasm")

mobile-dev: core-wasm
	pnpm -C mobile exec vite --host 127.0.0.1 --port 5199 --strictPort

mobile-build: core-wasm
	pnpm -C mobile run build

mobile-check: mobile-build
	pnpm -C mobile exec tsc --noEmit -p .
	uv run --frozen python scripts/check_mobile_dist.py
	uv run --frozen python scripts/private_bytes.py --dist

smoke:
	GXR_TIMING_HISTORY=$(GXR_TIMING_HISTORY) uv run --frozen python scripts/smoke.py

safari-smoke:
	uv run --frozen python scripts/safari_smoke.py

verify-live:
	uv run --frozen python scripts/verify_live.py

linux-check:
	uv run --frozen python scripts/linux_check.py
