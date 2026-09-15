#!/usr/bin/env bash
# 提取 externalize 所需的全部细节
set -uo pipefail
export EMSDK_QUIET=1
# shellcheck disable=SC1091
source ~/emsdk/emsdk_env.sh >/dev/null
cd ~/p05-split/bykeep

echo "== primary global 定义 =="
grep -n '(global $' pri.wat | grep -v import

echo
echo "== secondary 生成与 global import =="
if [ ! -f sec.wat ]; then
  ~/emsdk/upstream/bin/wasm-dis secondary.wasm -o sec.wat 2>/dev/null
fi
grep -n '(import "primary" "%y' sec.wat
grep -n '(import "primary" "%z' sec.wat
echo DETAILS_DONE
