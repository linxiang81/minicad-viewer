#!/usr/bin/env bash
# 提取 primary 的 global 定义与 export（externalize 所需的初值）
set -uo pipefail
export EMSDK_QUIET=1
# shellcheck disable=SC1091
source ~/emsdk/emsdk_env.sh >/dev/null
WASMDIS=~/emsdk/upstream/bin/wasm-dis
cd ~/p05-split/bykeep

"$WASMDIS" primary.wasm -o pri.wat 2>/dev/null
echo "== global 定义 =="
grep -nE '^\s+\(global ' pri.wat
echo
echo "== global 相关 export =="
grep -nE '^\s+\(export "%' pri.wat
echo
echo "== import 段（前 3 条，确认命名空间） =="
grep -nE '^\s+\(import' pri.wat | head -3
echo GET_GLOBALS_DONE
