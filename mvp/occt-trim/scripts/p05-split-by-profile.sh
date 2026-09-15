#!/usr/bin/env bash
# P0.5 方案2：用采集到的 profile 执行 wasm-split
set -uo pipefail
export EMSDK_QUIET=1
# shellcheck disable=SC1091
source ~/emsdk/emsdk_env.sh >/dev/null
WASMSPLIT=~/emsdk/upstream/bin/wasm-split
WASMOPT=~/emsdk/upstream/bin/wasm-opt
FEATURES='--enable-bulk-memory --enable-sign-ext --enable-nontrapping-float-to-int --enable-mutable-globals'
WORK=$HOME/p05-split
PROFILE=/mnt/e/workspace/coding-agent/minicad-viewer/mvp/occt-trim/profile.data
OUT=$HOME/p05-split/prof
mkdir -p "$OUT"
cd "$WORK"

echo "== profile 概览 =="
"$WASMSPLIT" $FEATURES --print-profile "$PROFILE" 2>&1 | head -12 || true

echo
echo "== wasm-split --profile（基于 profile 拆分） =="
time "$WASMSPLIT" $FEATURES --export-prefix=% \
  --profile="$PROFILE" \
  base.wasm -o1 "$OUT/primary.wasm" -o2 "$OUT/secondary.wasm" 2>&1 | tail -12

echo
echo "== 结果 =="
ls -la "$OUT"/primary.wasm "$OUT"/secondary.wasm 2>/dev/null || { echo "未产出"; exit 1; }

echo
echo "-- primary globals --"
node /mnt/e/workspace/coding-agent/minicad-viewer/mvp/tools/wasm-globals.mjs "$OUT/primary.wasm" 2>&1 | head -10
echo "-- secondary globals --"
node /mnt/e/workspace/coding-agent/minicad-viewer/mvp/tools/wasm-globals.mjs "$OUT/secondary.wasm" 2>&1 | head -12

echo
echo "== 两侧 strip 后体积（生产口径） =="
"$WASMOPT" -O4 --strip-debug --strip-producers $FEATURES "$OUT/primary.wasm"   -o "$OUT/primary.strip.wasm"
"$WASMOPT" -O4 --strip-debug --strip-producers $FEATURES "$OUT/secondary.wasm" -o "$OUT/secondary.strip.wasm"
ls -la "$OUT"/*.strip.wasm
echo P05_SPLIT_PROFILE_DONE
