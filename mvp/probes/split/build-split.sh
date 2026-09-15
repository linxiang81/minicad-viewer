#!/usr/bin/env bash
# Gate 0 构建：汇编两个微型 WASM（A 导出 / B 导入）并分发到两个分包
#   primary   → pkg-cad/split-primary.wasm
#   secondary → pkg-step/split-secondary.wasm
set -euo pipefail
export EMSDK_QUIET=1
# shellcheck disable=SC1091
source ~/emsdk/emsdk_env.sh >/dev/null
cd "$(dirname "$0")"

WASM_AS=~/emsdk/upstream/bin/wasm-as
WASM_DIS=~/emsdk/upstream/bin/wasm-dis
MP=../../miniprogram

echo "== 汇编 primary =="
"$WASM_AS" split-primary.wat -o split-primary.wasm --enable-mutable-globals --enable-reference-types
echo "== 汇编 secondary =="
"$WASM_AS" split-secondary.wat -o split-secondary.wasm --enable-mutable-globals --enable-reference-types

echo "== ABI 落盘（报告 §15 要求：imports/exports 必须实测落盘） =="
mkdir -p abi
"$WASM_DIS" split-primary.wasm -o abi/split-primary.wat
"$WASM_DIS" split-secondary.wasm -o abi/split-secondary.wat

echo "== 校验：secondary 必须导入 primary 的 memory/table/global/function =="
for need in 'memory' 'table' 'sharedGlobal' 'add' 'getGlobal'; do
  grep -q "(import \"primary\" \"$need\"" abi/split-secondary.wat \
    || { echo "FAIL: secondary 缺少 import primary.$need"; exit 1; }
done
grep -q '(export "memory"' abi/split-primary.wat || { echo "FAIL: primary 未导出 memory"; exit 1; }
grep -q '(export "table"' abi/split-primary.wat || { echo "FAIL: primary 未导出 table"; exit 1; }
grep -q '(export "sharedGlobal"' abi/split-primary.wat || { echo "FAIL: primary 未导出 sharedGlobal"; exit 1; }
echo "OK: ABI 校验通过"

mkdir -p "$MP/pkg-cad" "$MP/pkg-step"
cp split-primary.wasm "$MP/pkg-cad/split-primary.wasm"
cp split-secondary.wasm "$MP/pkg-step/split-secondary.wasm"
ls -la split-primary.wasm split-secondary.wasm
ls -la "$MP/pkg-cad/split-primary.wasm" "$MP/pkg-step/split-secondary.wasm"
echo SPLIT_BUILD_DONE
