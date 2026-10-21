#!/bin/bash
set -euo pipefail
export EMSDK_QUIET=1
source ~/dev/minicad-viewer/emsdk/emsdk_env.sh >/dev/null
export PATH="$HOME/bin:$PATH"
[ -f ~/.cargo/env ] && source ~/.cargo/env
cd ~/dev/minicad-viewer/poc-occt/mvp-occt-build/occt-wasm
[ -z "${OCCT_ALLOC_INSTRUMENT:-}" ] || { echo 'OCCT_ALLOC_INSTRUMENT must be unset'; exit 2; }
export OCCT_NAMES=1
rm -rf build dist
cargo xtask build --release --size
