#!/usr/bin/env bash
# 裁剪版 + -Oz 链接（取最佳组合体积）
set -euo pipefail
export EMSDK_QUIET=1
# shellcheck disable=SC1091
source ~/emsdk/emsdk_env.sh >/dev/null
export PATH="$HOME/bin:$PATH"
[ -f ~/.cargo/env ] && source ~/.cargo/env
cd ~/mvp-occt-build/occt-wasm

rm -rf build dist
cargo xtask build --release --size 2>&1 | tail -4
stat -c%s dist/occt-wasm.wasm
cp dist/occt-wasm.wasm /mnt/e/workspace/coding-agent/minicad-viewer/mvp/occt-trim/occt-pruned-oz.wasm
echo PRUNED_OZ_DONE
