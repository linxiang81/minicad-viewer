#!/usr/bin/env bash
# P0.5 路径 B：转义函数名后重试 --split-funcs（预期 STEP 函数被正确拆到 secondary）
set -uo pipefail
export EMSDK_QUIET=1
# shellcheck disable=SC1091
source ~/emsdk/emsdk_env.sh >/dev/null
WASMSPLIT=~/emsdk/upstream/bin/wasm-split
WASMOPT=~/emsdk/upstream/bin/wasm-opt
FEATURES='--enable-bulk-memory --enable-sign-ext --enable-nontrapping-float-to-int --enable-mutable-globals'
WORK=$HOME/p05-split
OUT=$HOME/p05-split/byname
mkdir -p "$OUT"
cd "$WORK"

echo "== 1) 转义函数名 =="
node /mnt/e/workspace/coding-agent/minicad-viewer/mvp/tools/p05-escape-funcs.mjs \
  "$WORK/step-funcs.txt" "$WORK/step-funcs-escaped.txt"
head -1 "$WORK/step-funcs-escaped.txt" | cut -c1-140

echo
echo "== 2) wasm-split（转义后的名单） =="
time "$WASMSPLIT" $FEATURES --export-prefix=% \
  --split-funcs=@"$WORK/step-funcs-escaped.txt" \
  base.wasm -o1 "$OUT/primary.wasm" -o2 "$OUT/secondary.wasm" 2>&1 | grep -cE 'does not exist' || echo "0 warnings"

echo
echo "== 3) 结果 =="
ls -la "$OUT"/primary.wasm "$OUT"/secondary.wasm

echo
echo "== 4) 两侧 strip 后体积 + globals =="
"$WASMOPT" -O4 --strip-debug --strip-producers $FEATURES "$OUT/primary.wasm"   -o "$OUT/primary.strip.wasm"
"$WASMOPT" -O4 --strip-debug --strip-producers $FEATURES "$OUT/secondary.wasm" -o "$OUT/secondary.strip.wasm"
ls -la "$OUT"/*.strip.wasm
echo
echo "-- primary globals --"
node /mnt/e/workspace/coding-agent/minicad-viewer/mvp/tools/wasm-globals.mjs "$OUT/primary.wasm" 2>&1 | head -9
echo "-- secondary globals --"
node /mnt/e/workspace/coding-agent/minicad-viewer/mvp/tools/wasm-globals.mjs "$OUT/secondary.wasm" 2>&1 | head -9
echo P05_SPLIT_NAME_DONE
