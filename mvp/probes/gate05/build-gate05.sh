#!/usr/bin/env bash
# Gate 0.5 构建：汇编两个「共享 JS-created Global」的微型 WASM，并分发到两个分包
#   g-primary.wasm   → pkg-cad/  （主包侧）
#   g-secondary.wasm → pkg-step/ （STEP 侧）
#
# 依据：doc/验证计划_离线STEP_2026_09_15.md §3.2
#   - 两模块均【只 import、不定义/导出】global
#   - import namespace / name / 类型 / mutable 必须完全一致
#   - .wasm.br 形态由 Windows 侧 tools/brotli.mjs 生成（见本脚本末尾提示）
set -euo pipefail
export EMSDK_QUIET=1
# shellcheck disable=SC1091
source ~/emsdk/emsdk_env.sh >/dev/null
cd "$(dirname "$0")"

WASM_AS=~/emsdk/upstream/bin/wasm-as
WASM_DIS=~/emsdk/upstream/bin/wasm-dis
MP=../../miniprogram

mkdir -p out abi

echo "== 汇编 =="
"$WASM_AS" g-primary.wat   -o out/g-primary.wasm   --enable-mutable-globals
"$WASM_AS" g-secondary.wat -o out/g-secondary.wasm --enable-mutable-globals

echo "== ABI 落盘 =="
"$WASM_DIS" out/g-primary.wasm   -o abi/g-primary.wat
"$WASM_DIS" out/g-secondary.wasm -o abi/g-secondary.wat

echo "== 校验 1：两模块都只有 import global，且【没有】global export =="
for f in g-primary g-secondary; do
  grep -q '(import "shared" "g" (global' "abi/$f.wat" \
    || { echo "FAIL: $f 未从 shared.g 导入 global"; exit 1; }
  if grep -qE '\(export "[^"]+" \(global' "abi/$f.wat"; then
    echo "FAIL: $f 不应导出任何 global（本实验要求 global 由 JS 创建）"; exit 1
  fi
  echo "  OK: $f 只 import shared.g，未导出 global"
done

echo "== 校验 2：两侧 import 的 global 类型必须一致（mut i32） =="
grep -q '(import "shared" "g" (global $gimport$0 (mut i32)))' abi/g-primary.wat \
  || grep -qE '\(import "shared" "g" \(global [^)]*\(mut i32\)' abi/g-primary.wat \
  || { echo "FAIL: primary 的 shared.g 不是 mut i32"; exit 1; }
grep -qE '\(import "shared" "g" \(global [^)]*\(mut i32\)' abi/g-secondary.wat \
  || { echo "FAIL: secondary 的 shared.g 不是 mut i32"; exit 1; }
echo "  OK: 两侧均为 mut i32"

echo "== 校验 3：导出函数齐备 =="
for fn in ready get; do
  grep -q "(export \"$fn\"" abi/g-primary.wat   || { echo "FAIL: primary 缺 $fn"; exit 1; }
  grep -q "(export \"$fn\"" abi/g-secondary.wat || { echo "FAIL: secondary 缺 $fn"; exit 1; }
done
grep -q '(export "inc"' abi/g-primary.wat     || { echo "FAIL: primary 缺 inc"; exit 1; }
grep -q '(export "add10"' abi/g-secondary.wat || { echo "FAIL: secondary 缺 add10"; exit 1; }
echo "  OK: 导出函数齐备"

echo "== 分发到分包（raw .wasm） =="
mkdir -p "$MP/pkg-cad" "$MP/pkg-step"
cp out/g-primary.wasm   "$MP/pkg-cad/g-primary.wasm"
cp out/g-secondary.wasm "$MP/pkg-step/g-secondary.wasm"
ls -la "$MP/pkg-cad/g-primary.wasm" "$MP/pkg-step/g-secondary.wasm"

echo
echo "== 下一步（Windows 侧）：生成 .wasm.br 形态 =="
echo "  node mvp/tools/brotli.mjs --wasm mvp/miniprogram/pkg-cad/g-primary.wasm --out mvp/miniprogram/pkg-cad/g-primary.wasm.br"
echo "  node mvp/tools/brotli.mjs --wasm mvp/miniprogram/pkg-step/g-secondary.wasm --out mvp/miniprogram/pkg-step/g-secondary.wasm.br"
echo GATE05_BUILD_DONE
