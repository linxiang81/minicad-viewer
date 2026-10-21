#!/usr/bin/env bash
set -euo pipefail
export EMSDK_QUIET=1
source /home/linxiang/dev/minicad-viewer/emsdk/emsdk_env.sh >/dev/null
REPO=/mnt/e/workspace/coding-agent/minicad-viewer
SRC=/home/linxiang/dev/minicad-viewer/poc-occt/mvp-occt-build/occt-wasm/dist
KEEP=/home/linxiang/dev/minicad-viewer/poc-occt/p05-split/brep-funcs-escaped.txt
WORK=/home/linxiang/dev/minicad-viewer/scratch/name-split
OUT="$WORK/bykeep"
DEST="$REPO/miniprogram/workers/lib"
WASMOPT=/home/linxiang/dev/minicad-viewer/emsdk/upstream/bin/wasm-opt
WASMSPLIT=/home/linxiang/dev/minicad-viewer/emsdk/upstream/bin/wasm-split
WASMDIS=/home/linxiang/dev/minicad-viewer/emsdk/upstream/bin/wasm-dis
WASMAS=/home/linxiang/dev/minicad-viewer/emsdk/upstream/bin/wasm-as
FEATURES='--enable-bulk-memory --enable-sign-ext --enable-nontrapping-float-to-int --enable-mutable-globals'
mkdir -p "$OUT" "$DEST"
cd "$WORK"
rm -f base.wasm base-clean.wasm "$OUT"/primary.wasm "$OUT"/secondary.wasm "$OUT"/pri.wat "$OUT"/sec.wat
rm -rf "$OUT/ext"
echo '== 1) strip DWARF, preserve name section =='
"$WASMOPT" -O4 -g --strip-dwarf --strip-producers $FEATURES "$SRC/occt-wasm.wasm" -o base.wasm
node "$REPO/mvp/tools/wasm-func-names.mjs" base.wasm | head -4
echo '== 2) clean optimization =='
"$WASMOPT" -O4 -g --strip-dwarf --strip-producers $FEATURES base.wasm -o base-clean.wasm
echo '== 3) split =='
"$WASMSPLIT" $FEATURES --export-prefix=% --keep-funcs=@"$KEEP" base-clean.wasm -o1 "$OUT/primary.wasm" -o2 "$OUT/secondary.wasm"
echo '== 4) disassemble =='
"$WASMDIS" "$OUT/primary.wasm" -o "$OUT/pri.wat"
"$WASMDIS" "$OUT/secondary.wasm" -o "$OUT/sec.wat"
echo '== 5) externalize shared globals =='
python3 - <<'PY'
import re
from pathlib import Path
p = Path('bykeep/pri.wat')
s = p.read_text(encoding='utf-8')
exports = re.findall(r'\(export "(%[a-zA-Z0-9_]+)" \(global \$global\$(\d+)\)\)', s)
globals_map = {int(idx): name for name, idx in exports}
print(f'primary global exports: {globals_map}')
g0, g1 = globals_map.get(0), globals_map.get(1)
if not g0 or not g1:
    raise SystemExit('FATAL: primary did not export both mutable globals')
init0 = re.search(r'\(global \$global\$0 \(mut i32\) \(i32\.const (-?\d+)\)\)', s)
init1 = re.search(r'\(global \$global\$1 \(mut i32\) \(i32\.const (-?\d+)\)\)', s)
print('global initializers:', init0.group(1) if init0 else None, init1.group(1) if init1 else None)
if not init0 or not init1:
    raise SystemExit('FATAL: could not read mutable global initializers')
s = s.replace(init0.group(0) + '\n', '').replace(init1.group(0) + '\n', '')
s = s.replace(f'(export "{g0}" (global $global$0))\n', '').replace(f'(export "{g1}" (global $global$1))\n', '')
imp = '  (import "shared" "%yn" (global $global$0 (mut i32)))\n  (import "shared" "%zn" (global $global$1 (mut i32)))\n'
s = s[:s.index('(import ')] + imp + s[s.index('(import '):]
Path('bykeep/pri-ext.wat').write_text(s, encoding='utf-8')
s2 = Path('bykeep/sec.wat').read_text(encoding='utf-8')
n0 = s2.count(f'(import "primary" "{g0}" (global')
n1 = s2.count(f'(import "primary" "{g1}" (global')
s2 = s2.replace(f'(import "primary" "{g0}" (global', '(import "shared" "%yn" (global')
s2 = s2.replace(f'(import "primary" "{g1}" (global', '(import "shared" "%zn" (global')
Path('bykeep/sec-ext.wat').write_text(s2, encoding='utf-8')
print(f'secondary imports remapped: {g0} x{n0}, {g1} x{n1}')
PY
mkdir -p "$OUT/ext"
"$WASMAS" "$OUT/pri-ext.wat" -o "$OUT/ext/primary-ext.wasm" $FEATURES
"$WASMAS" "$OUT/sec-ext.wat" -o "$OUT/ext/secondary-ext.wasm" $FEATURES
"$WASMOPT" -O4 --strip-debug --strip-producers $FEATURES "$OUT/ext/primary-ext.wasm" -o "$OUT/ext/primary-ext.strip.wasm"
"$WASMOPT" -O4 --strip-debug --strip-producers $FEATURES "$OUT/ext/secondary-ext.wasm" -o "$OUT/ext/secondary-ext.strip.wasm"
echo '== 6) publish products =='
cp "$OUT/ext/primary-ext.strip.wasm" "$DEST/primary-ext.strip.wasm"
cp "$OUT/ext/secondary-ext.strip.wasm" "$DEST/secondary-ext.strip.wasm"
cp "$SRC/occt-wasm.js" "$DEST/occt-wasm.js"
node "$REPO/tools/dwg-wasm/brotli.cjs" "$DEST/primary-ext.strip.wasm" "$DEST/primary-ext.strip.wasm.br"
node "$REPO/tools/dwg-wasm/brotli.cjs" "$DEST/secondary-ext.strip.wasm" "$DEST/secondary-ext.strip.wasm.br"
node "$REPO/mvp/tools/wasm-globals.mjs" "$OUT/ext/primary-ext.wasm" | head -8
stat -c '%s %n' "$DEST"/primary-ext.strip.wasm.br "$DEST"/secondary-ext.strip.wasm.br "$DEST/occt-wasm.js"
echo NAMED_PRODUCT_SPLIT_DONE
