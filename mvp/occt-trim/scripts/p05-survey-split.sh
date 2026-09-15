#!/usr/bin/env bash
# P0.5 前置勘察：wasm-split 能力与用法
set -uo pipefail
export EMSDK_QUIET=1
# shellcheck disable=SC1091
source ~/emsdk/emsdk_env.sh >/dev/null

WS=$(command -v wasm-split || echo "$HOME/emsdk/upstream/bin/wasm-split")
echo "wasm-split 路径: $WS"
"$WS" --version 2>&1 | head -2
echo
echo "=== 帮助（关键选项）==="
"$WS" --help 2>&1 | head -80
echo
echo "=== emsdk 自带 binaryen 版本 ==="
~/emsdk/upstream/bin/wasm-opt --version
echo SURVEY_SPLIT_DONE
