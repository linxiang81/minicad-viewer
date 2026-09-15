#!/usr/bin/env bash
# P0.5 终局：--keep-funcs=@BREP闭包 → primary=BREP核心 / secondary=STEP闭包
set -uo pipefail
export EMSDK_QUIET=1
# shellcheck disable=SC1091
source ~/emsdk/emsdk_env.sh >/dev/null
WASMSPLIT=~/emsdk/upstream/bin/wasm-split
WASMOPT=~/emsdk/upstream/bin/wasm-opt
FEATURES='--enable-bulk-memory --enable-sign-ext --enable-nontrapping-float-to-int --enable-mutable-globals'
WORK=$HOME/p05-split
OUT=$HOME/p05-split/bykeep
mkdir -p "$OUT"
cd "$WORK"

echo "== 1) 先把 base.wasm 的 DWARF 剥掉（保留 name） =="
if [ ! -f base-clean.wasm ]; then
  "$WASMOPT" -O4 -g --strip-dwarf --strip-producers $FEATURES base.wasm -o base-clean.wasm
fi
ls -la base-clean.wasm
node /mnt/e/workspace/coding-agent/minicad-viewer/mvp/tools/wasm-func-names.mjs base-clean.wasm 2>&1 | head -4

echo
echo "== 2) wasm-split --keep-funcs=@BREP 闭包（9,861 个） =="
time "$WASMSPLIT" $FEATURES --export-prefix=% \
  --keep-funcs=@"$WORK/brep-funcs-escaped.txt" \
  base-clean.wasm -o1 "$OUT/primary.wasm" -o2 "$OUT/secondary.wasm" 2>&1 | grep -cE 'warning' || echo "0 warnings"

echo
echo "== 3) 结果 =="
ls -la "$OUT"/primary.wasm "$OUT"/secondary.wasm

echo
echo "== 4) strip 后体积 =="
"$WASMOPT" -O4 --strip-debug --strip-producers $FEATURES "$OUT/primary.wasm"   -o "$OUT/primary.strip.wasm"
"$WASMOPT" -O4 --strip-debug --strip-producers $FEATURES "$OUT/secondary.wasm" -o "$OUT/secondary.strip.wasm"
ls -la "$OUT"/*.strip.wasm

echo
echo "== 5) globals / imports 检查 =="
echo "-- primary --"
node /mnt/e/workspace/coding-agent/minicad-viewer/mvp/tools/wasm-globals.mjs "$OUT/primary.wasm" 2>&1 | head -12
echo "-- secondary --"
node /mnt/e/workspace/coding-agent/minicad-viewer/mvp/tools/wasm-globals.mjs "$OUT/secondary.wasm" 2>&1 | head -12
echo P05_SPLIT_KEEP_DONE
