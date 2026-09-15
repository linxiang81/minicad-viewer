#!/usr/bin/env bash
# wasm-opt shrink-level 实验（对已产出的 wasm 直接再优化，无需重编）
set -uo pipefail
export EMSDK_QUIET=1
# shellcheck disable=SC1091
source ~/emsdk/emsdk_env.sh >/dev/null
O=~/emsdk/upstream/bin/wasm-opt
FEAT="--enable-bulk-memory --enable-sign-ext --enable-nontrapping-float-to-int --enable-mutable-globals"
COMMON="--strip-debug --strip-producers --converge --gufa $FEAT"
IN=~/mvp-occt-build/occt-wasm/dist/occt-wasm.wasm

sz() { stat -c%s "$1"; }
echo "input (current -O4 default shrink): $(sz "$IN")"

"$O" -O4 --shrink-level=2 $COMMON "$IN" -o /tmp/s2.wasm && echo "-O4 --shrink-level=2: $(sz /tmp/s2.wasm)"
"$O" -Oz $COMMON "$IN" -o /tmp/oz.wasm && echo "-Oz: $(sz /tmp/oz.wasm)"
"$O" -Os $COMMON "$IN" -o /tmp/os.wasm && echo "-Os: $(sz /tmp/os.wasm)"
"$O" -O4 --shrink-level=2 $COMMON --dce --remove-unused-names --strip-target-features "$IN" -o /tmp/extra.wasm && echo "-O4 shrink2 + extra: $(sz /tmp/extra.wasm)"
echo WOPT_DONE
