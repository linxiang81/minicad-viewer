#!/usr/bin/env bash
# Build LibreDWG (GPL-3.0-or-later) as WebAssembly and link the
# memory-in/memory-out DWG -> ASCII DXF harness for the mini program viewer.
#
# Run inside WSL (Ubuntu), not on Windows:
#   wsl -d Ubuntu -- bash -l tools/dwg-wasm/build.sh
#
# Artifacts land in $DWGWASM_OUT (default ~/dwg-wasm-out), deliberately outside
# the repository: LibreDWG is GPL-3.0-or-later, so nothing may be vendored or
# committed until the plan's G0 legal gate is cleared.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC="${LIBREDWG_SRC:-$HOME/libredwg-src}"
BUILD="${LIBREDWG_BUILD:-$HOME/libredwg-build-wasm}"
OUT="${DWGWASM_OUT:-$HOME/dwg-wasm-out}"

# shellcheck disable=SC1090
source "$HOME/emsdk/emsdk_env.sh" >/dev/null 2>&1

if [ ! -d "$SRC" ]; then
  git clone --depth 1 https://github.com/LibreDWG/libredwg.git "$SRC"
fi

echo "== configure (emscripten) =="
emcmake cmake -S "$SRC" -B "$BUILD" \
  -DCMAKE_BUILD_TYPE=MinSizeRel \
  -DLIBREDWG_LIBONLY=On \
  -DLIBREDWG_DISABLE_WRITE=On \
  -DLIBREDWG_DISABLE_JSON=On \
  -DDXF_PRECISION=6 \
  -DENABLE_LTO=Off \
  -DDISABLE_WERROR=On \
  -DBUILD_TESTING=Off \
  -DCMAKE_DISABLE_FIND_PACKAGE_Iconv=ON \
  -DHAVE_ICONV=0 -DHAVE_ICONV_H=0 -DHAVE_PCRE2_H=0 \
  -DCMAKE_C_FLAGS="-Oz -DNDEBUG"

echo "== build libredwg =="
cmake --build "$BUILD" --target redwg -j"$(nproc)"

echo "== link harness =="
mkdir -p "$OUT"
emcc "$HERE/dwg2dxf-wasm.c" \
  -I"$SRC/include" -I"$SRC/src" -I"$BUILD/src" \
  "$BUILD/libredwg.a" \
  -o "$OUT/libredwg.js" \
  -Oz -DNDEBUG \
  --no-entry \
  -sDYNAMIC_EXECUTION=0 \
  -sTEXTDECODER=1 \
  -sENVIRONMENT=worker,node \
  -sMODULARIZE=1 \
  -sEXPORT_NAME=createLibreDWG \
  -sALLOW_MEMORY_GROWTH=1 \
  -sFORCE_FILESYSTEM=1 \
  -sASSERTIONS=0 \
  -sEXPORTED_FUNCTIONS=_dwg_to_dxf,_dwg_out_ptr,_dwg_out_len,_dwg_out_free,_dwg_last_error,_dwg_version_code,_malloc,_free \
  -sEXPORTED_RUNTIME_METHODS=HEAPU8,UTF8ToString,FS

echo "== sizes =="
ls -l "$OUT"
printf 'wasm bytes: '; stat -c%s "$OUT/libredwg.wasm"
printf 'glue bytes: '; stat -c%s "$OUT/libredwg.js"

echo "== enforce worker guard (AGENTS constraint #6) =="
node "$HERE/patch-glue.cjs" "$OUT/libredwg.js"

echo "== brotli packaging =="
node "$HERE/brotli.cjs" "$OUT/libredwg.wasm" "$OUT/libredwg.wasm.br"
