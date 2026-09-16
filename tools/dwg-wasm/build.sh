#!/usr/bin/env bash
# Build LibreDWG (GPL-3.0-or-later) as WebAssembly and link the
# memory-in/memory-out DWG -> ASCII DXF harness for the mini program viewer.
#
# Run inside WSL (Ubuntu), not on Windows:
#   wsl -d Ubuntu -- bash -l tools/dwg-wasm/build.sh
#
# Artifacts land in $DWGWASM_OUT (default ~/dev/minicad-viewer/dwg-wasm-out), deliberately
# outside the repository: LibreDWG is GPL-3.0-or-later, so nothing may be vendored or
# committed until the plan's G0 legal gate is cleared.
#
# WSL 目录约定（AGENTS §5）：本项目所有 WSL 侧目录都在 $MINICAD_WSL_ROOT
# （默认 ~/dev/minicad-viewer）下，不要写回用户根目录。
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJ="${MINICAD_WSL_ROOT:-$HOME/dev/minicad-viewer}"
SRC="${LIBREDWG_SRC:-$PROJ/libredwg-src}"
BUILD="${LIBREDWG_BUILD:-$PROJ/libredwg-build-wasm}"
OUT="${DWGWASM_OUT:-$PROJ/dwg-wasm-out}"

# 已验证的上游版本：LibreDWG 没有 release tag，必须钉住 commit 才能复现同一份 wasm。
# 升级步骤：改这里的 REF → 重新构建 → 跑 tools/dwg-node-test.cjs 与语料扫描
# （tools/dwg-wasm/corpus-scan.cjs）→ 把新的 wasm.br / glue 复制进产品目录并提交。
REF="${LIBREDWG_REF:-34f02f54b9aacb5708c1d3d2070efb3e4b2d8c43}"
# 已验证的 Emscripten：换版本会改变 codegen/体积 → 产物字节可能不同（功能等价）
VERIFIED_EMCC="${VERIFIED_EMCC:-5.0.3}"

# shellcheck disable=SC1090
source "$PROJ/emsdk/emsdk_env.sh" >/dev/null 2>&1

emcc_ver="$(emcc --version | head -1 | sed -n 's/.* \([0-9][0-9.]*\) (.*/\1/p')"
if [ "$emcc_ver" != "$VERIFIED_EMCC" ]; then
  echo "warn: emcc $emcc_ver != 已验证的 $VERIFIED_EMCC —— 产物功能应等价但字节可能不同（无法与已提交产物比对 hash）" >&2
fi

if [ ! -d "$SRC/.git" ]; then
  git clone --quiet https://github.com/LibreDWG/libredwg.git "$SRC"
fi
if git -C "$SRC" cat-file -e "$REF^{commit}" 2>/dev/null; then
  git -C "$SRC" checkout --detach --quiet "$REF"
elif git -C "$SRC" fetch --depth 1 --quiet origin "$REF"; then
  git -C "$SRC" checkout --detach --quiet "$REF"
else
  echo "warn: 取不到 $REF，回退到 origin HEAD（产物可能不可复现）" >&2
  git -C "$SRC" fetch --depth 1 --quiet origin HEAD
  git -C "$SRC" checkout --detach --quiet FETCH_HEAD
fi
echo "libredwg @ $(git -C "$SRC" rev-parse HEAD)"
echo "toolchain: $(emcc --version | head -1) / cmake $(cmake --version | head -1 | awk '{print $3}')"

echo "== configure (emscripten) =="
mkdir -p "$OUT"
# 必须在 LibreDWG 源码目录内运行 cmake：它的版本探测用的是相对路径
# （`if (EXISTS ".version")`，缺失时 fallback `git describe` 在当前目录），
# 若在别的 git 仓库（比如本仓库）里运行，会把**那个仓库的 HEAD** 当成版本编进 wasm
# （实测曾写入 `PACKAGE_STRING "LibreDWG 1659668"`，即本仓库的 HEAD 短 SHA，且每次提交都变）。
if ! (
  cd "$SRC"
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
) >"$OUT/cmake-configure.log" 2>&1; then
  echo "cmake configure 失败，日志尾部：" >&2
  tail -30 "$OUT/cmake-configure.log" >&2
  exit 1
fi
built_ver="$(sed -n 's/^#define PACKAGE_VERSION "\(.*\)"/\1/p' "$BUILD/src/config.h")"
echo "PACKAGE_VERSION: $built_ver"
# 不变量：嵌入的版本必须指向钉住的 LibreDWG commit（形如 0.14.8597-0-g34f02f5）
case "$built_ver" in
  *"${REF:0:7}"*) ;;
  *) echo "warn: 嵌入版本($built_ver)未指向钉住的 REF(${REF:0:7})，可能复用了污染的构建缓存；建议 rm -rf \"$BUILD\" 后重建" >&2 ;;
esac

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
