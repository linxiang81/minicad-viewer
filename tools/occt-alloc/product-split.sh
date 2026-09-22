#!/usr/bin/env bash
# product-split.sh — 从 -g 全量 wasm 执行 wasm-split 管线（keep-funcs BREP → externalize → strip → brotli）
set -euo pipefail
export EMSDK_QUIET=1
source ~/emsdk/emsdk_env.sh >/dev/null
WASMOPT=~/emsdk/upstream/bin/wasm-split
WASMSPLIT=~/emsdk/upstream/bin/wasm-split
WASMDIS=~/emsdk/upstream/bin/wasm-dis
WASMAS=~/emsdk/upstream/bin/wasm-as
WASMOPTBIN=~/emsdk/upstream/bin/wasm-opt
FEATURES='--enable-bulk-memory --enable-sign-ext --enable-nontrapping-float-to-int --enable-mutable-globals'
WORK=~/p05-split
OUT=~/p05-split/bykeep
REPO=/mnt/e/workspace/coding-agent/minicad-viewer
NAMES_WASM="$REPO/mvp/occt-trim/occt-names.wasm"

cd "$WORK"
rm -f base.wasm base-clean.wasm
rm -f "$OUT/primary.wasm" "$OUT/secondary.wasm" "$OUT/pri.wat" "$OUT/sec.wat"
rm -rf "$OUT/ext"

echo "== 1) base.wasm (strip DWARF, keep names) =="
time "$WASMOPTBIN" -O4 -g --strip-dwarf --strip-producers $FEATURES "$NAMES_WASM" -o base.wasm
ls -la base.wasm
node "$REPO/mvp/tools/wasm-func-names.mjs" base.wasm 2>&1 | head -4

echo
echo "== 2) base-clean.wasm =="
time "$WASMOPTBIN" -O4 -g --strip-dwarf --strip-producers $FEATURES base.wasm -o base-clean.wasm
ls -la base-clean.wasm

echo
echo "== 3) wasm-split --keep-funcs=@brep-funcs-escaped.txt =="
time "$WASMSPLIT" $FEATURES --export-prefix=% \
  --keep-funcs=@"$WORK/brep-funcs-escaped.txt" \
  base-clean.wasm -o1 "$OUT/primary.wasm" -o2 "$OUT/secondary.wasm" 2>&1 | tail -5
ls -la "$OUT/primary.wasm" "$OUT/secondary.wasm"

echo
echo "== 4) strip =="
"$WASMOPTBIN" -O4 --strip-debug --strip-producers $FEATURES "$OUT/primary.wasm"   -o "$OUT/primary.strip.wasm"
"$WASMOPTBIN" -O4 --strip-debug --strip-producers $FEATURES "$OUT/secondary.wasm" -o "$OUT/secondary.strip.wasm"
ls -la "$OUT"/*.strip.wasm

echo
echo "== 5) wasm-dis → pri.wat / sec.wat =="
"$WASMDIS" "$OUT/primary.wasm"   -o "$OUT/pri.wat" 2>/dev/null || "$WASMDIS" "$OUT/primary.wasm" > "$OUT/pri.wat"
"$WASMDIS" "$OUT/secondary.wasm" -o "$OUT/sec.wat" 2>/dev/null || "$WASMDIS" "$OUT/secondary.wasm" > "$OUT/sec.wat"
ls -la "$OUT/pri.wat" "$OUT/sec.wat"

echo
echo "== 6) externalize shared globals =="
cd "$OUT"
python3 - <<'PY'
import re

# 动态查找 primary 的两个 mut i32 global 导出名（wasm-split 可能用 %Bn/%Cn 或 %yn/%zn）
s = open('pri.wat', encoding='utf-8').read()
exports = re.findall(r'\(export "(%[a-zA-Z0-9_]+)" \(global \$global\$(\d+)\)\)', s)
globals_map = {int(idx): name for name, idx in exports}
print(f'  primary global exports: {globals_map}')

g0_name = globals_map.get(0)
g1_name = globals_map.get(1)
if not g0_name or not g1_name:
    print('FATAL: primary 未找到两个 global 导出'); raise SystemExit(1)

# 提取初值
m0 = re.search(r'\(global \$global\$0 \(mut i32\) \(i32\.const (\d+)\)\)', s)
m1 = re.search(r'\(global \$global\$1 \(mut i32\) \(i32\.const (\d+)\)\)', s)
init0 = m0.group(1) if m0 else None
init1 = m1.group(1) if m1 else None
print(f'  初值: global$0={init0} (was {g0_name}), global$1={init1} (was {g1_name})')

# 1) 删除 global 定义
if init0: s = s.replace('(global $global$0 (mut i32) (i32.const %s))\n' % init0, '')
if init1: s = s.replace('(global $global$1 (mut i32) (i32.const %s))\n' % init1, '')
# 2) 删除原导出（用动态名）
s = s.replace('(export "%s" (global $global$0))\n' % g0_name, '')
s = s.replace('(export "%s" (global $global$1))\n' % g1_name, '')
# 3) 插入 shared 导入（统一用 %yn/%zn，与 parse-worker.js 的 SHARED_INIT 一致）
imp = ('  (import "shared" "%yn" (global $global$0 (mut i32)))\n'
       '  (import "shared" "%zn" (global $global$1 (mut i32)))\n')
idx = s.index('(import ')
s = s[:idx] + imp + s[idx:]
open('pri-ext.wat', 'w', encoding='utf-8').write(s)
print('  pri-ext.wat done')

# secondary: 把 global import 从 "primary" 命名空间改到 "shared"，名字也改为 %yn/%zn
s2 = open('sec.wat', encoding='utf-8').read()
n0 = s2.count('(import "primary" "%s" (global' % g0_name)
n1 = s2.count('(import "primary" "%s" (global' % g1_name)
s2 = s2.replace('(import "primary" "%s" (global' % g0_name, '(import "shared" "%yn" (global')
s2 = s2.replace('(import "primary" "%s" (global' % g1_name, '(import "shared" "%zn" (global')
open('sec-ext.wat', 'w', encoding='utf-8').write(s2)
print(f'  sec-ext.wat done ({g0_name}×{n0}, {g1_name}×{n1} → shared %yn/%zn)')
PY

mkdir -p ext
"$WASMAS" pri-ext.wat -o ext/primary-ext.wasm --enable-mutable-globals --enable-bulk-memory --enable-sign-ext --enable-nontrapping-float-to-int
"$WASMAS" sec-ext.wat -o ext/secondary-ext.wasm --enable-mutable-globals --enable-bulk-memory --enable-sign-ext --enable-nontrapping-float-to-int
"$WASMOPTBIN" -O4 --strip-debug --strip-producers $FEATURES ext/primary-ext.wasm   -o ext/primary-ext.strip.wasm
"$WASMOPTBIN" -O4 --strip-debug --strip-producers $FEATURES ext/secondary-ext.wasm -o ext/secondary-ext.strip.wasm
ls -la ext/*.strip.wasm

echo
echo "== 7) copy to dist-split-ext + brotli =="
DEST="$REPO/mvp/occt-trim/dist-split-ext"
cp ext/primary-ext.strip.wasm "$DEST/primary-ext.strip.wasm"
cp ext/secondary-ext.strip.wasm "$DEST/secondary-ext.strip.wasm"
cp "$REPO/mvp/occt-trim/dist-inst/occt-wasm.js" "$DEST/occt-wasm.js"

# brotli（用 Node 的 zlib.brotliCompressSync，复用 tools/dwg-wasm/brotli.cjs）
BROTLI="$REPO/tools/dwg-wasm/brotli.cjs"
for f in primary-ext.strip secondary-ext.strip; do
  node "$BROTLI" "$DEST/$f.wasm" "$DEST/$f.wasm.br"
done

echo
echo "== 8) globals check =="
node "$REPO/mvp/tools/wasm-globals.mjs" ext/primary-ext.wasm 2>&1 | head -6
echo PRODUCT_SPLIT_DONE
