#!/usr/bin/env bash
# P0.5：对真实 OCCT wasm 执行 wasm-split（按名拆分 STEP 读链到 secondary）
set -uo pipefail
export EMSDK_QUIET=1
# shellcheck disable=SC1091
source ~/emsdk/emsdk_env.sh >/dev/null
WASMOPT=~/emsdk/upstream/bin/wasm-opt
WASMSPLIT=~/emsdk/upstream/bin/wasm-split
PARSER=/mnt/e/workspace/coding-agent/minicad-viewer/mvp/tools/wasm-func-names.mjs
SRC=/mnt/e/workspace/coding-agent/minicad-viewer/mvp/occt-trim/occt-names.wasm
OUTDIR=$HOME/p05-split
mkdir -p "$OUTDIR"
cd "$OUTDIR"

FEATURES='--enable-bulk-memory --enable-sign-ext --enable-nontrapping-float-to-int --enable-mutable-globals'

echo "== 1) 查看 binaryen 的 strip 选项（找"只去 DWARF 保留 name"的开关） =="
"$WASMOPT" --help 2>&1 | grep -iE 'strip' | head -10

echo
echo "== 2) 尝试剥离 DWARF（保留 name） =="
if "$WASMOPT" -O4 -g --strip-dwarf --strip-producers $FEATURES "$SRC" -o base.wasm 2>/dev/null; then
  echo "  使用 --strip-dwarf 成功"
else
  echo "  --strip-dwarf 不可用，退化为：仅 -O4 -g --strip-producers"
  "$WASMOPT" -O4 -g --strip-producers $FEATURES "$SRC" -o base.wasm
fi
ls -la base.wasm
node "$PARSER" base.wasm 2>&1 | head -6

echo
echo "== 3) 提取 STEP 相关函数名 =="
node "$PARSER" base.wasm --filter 'RWStep|StepToTopoDS|StepToGeom|STEPControl|StepData|StepFile|StepModel' --out "$OUTDIR/step-funcs.txt" 2>&1 | tail -3
wc -l "$OUTDIR/step-funcs.txt"

echo
echo "== 4) wasm-split（--split-funcs=@step-funcs.txt） =="
time "$WASMSPLIT" $FEATURES --export-prefix=% \
  --split-funcs=@"$OUTDIR/step-funcs.txt" \
  base.wasm -o1 primary.wasm -o2 secondary.wasm 2>&1 | tail -20

echo
echo "== 5) 结果 =="
ls -la primary.wasm secondary.wasm 2>/dev/null || { echo "wasm-split 未产出，见上方错误"; exit 1; }
echo
echo "-- primary globals/exports --"
node /mnt/e/workspace/coding-agent/minicad-viewer/mvp/tools/wasm-globals.mjs primary.wasm 2>&1 | head -12
echo
echo "-- secondary globals/exports --"
node /mnt/e/workspace/coding-agent/minicad-viewer/mvp/tools/wasm-globals.mjs secondary.wasm 2>&1 | head -16
echo P05_SPLIT_DONE
