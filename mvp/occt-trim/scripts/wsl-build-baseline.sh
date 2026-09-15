#!/usr/bin/env bash
# Baseline (unpatched) occt-wasm release build — validates the pipeline and
# produces the stock reference dist (with aggressive flags; not for the mini program).
set -euo pipefail

export EMSDK_QUIET=1
# shellcheck disable=SC1091
source ~/emsdk/emsdk_env.sh >/dev/null
export PATH="$HOME/bin:$PATH"
[ -f ~/.cargo/env ] && source ~/.cargo/env

cd ~/mvp-occt-build/occt-wasm
cargo xtask build --release

echo "BASELINE_BUILD_DONE"
