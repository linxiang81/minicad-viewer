#!/usr/bin/env bash
# P0.5 externalize transformer：把 primary/secondary 的共享 mutable global
# 从「primary 定义并导出、secondary 从 primary 导入」改为「双方从 shared(JS 创建) 导入」
# 依据：Gate 0.5 已验证 JS-created Global 在三环境可用；Gate 0 已验证 WASM 导出全局在 iOS 不可用
set -euo pipefail
export EMSDK_QUIET=1
# shellcheck disable=SC1091
source ~/emsdk/emsdk_env.sh >/dev/null
WASMAS=~/emsdk/upstream/bin/wasm-as
WASMOPT=~/emsdk/upstream/bin/wasm-opt
FEATURES='--enable-bulk-memory --enable-sign-ext --enable-nontrapping-float-to-int --enable-mutable-globals'
cd ~/p05-split/bykeep
OUT=ext
mkdir -p "$OUT"

echo "== 1) primary: global 定义/导出 → shared 导入 =="
python3 - <<'PY'
import re

s = open('pri.wat', encoding='utf-8').read()

# 提取初值（供 JS 创建 Global 时使用）
m0 = re.search(r'\(global \$global\$0 \(mut i32\) \(i32\.const (\d+)\)\)', s)
m1 = re.search(r'\(global \$global\$1 \(mut i32\) \(i32\.const (\d+)\)\)', s)
init0 = m0.group(1) if m0 else None
init1 = m1.group(1) if m1 else None
print(f'  初值: global$0={init0}, global$1={init1}')

# 1) 删除 global 定义
s = s.replace('(global $global$0 (mut i32) (i32.const %s))\n' % init0, '')
s = s.replace('(global $global$1 (mut i32) (i32.const %s))\n' % init1, '')

# 2) 删除 %yn/%zn 的导出
s = s.replace('(export "%yn" (global $global$0))\n', '')
s = s.replace('(export "%zn" (global $global$1))\n', '')

# 3) 在第一个 import 之前插入 shared 命名空间的 global 导入
#    （导入全局在索引空间排最前，且原 global$0/$1 是仅有的两个 → 索引保持 0/1 不变）
imp = ('  (import "shared" "%yn" (global $global$0 (mut i32)))\n'
       '  (import "shared" "%zn" (global $global$1 (mut i32)))\n')
idx = s.index('(import ')
s = s[:idx] + imp + s[idx:]

open('pri-ext.wat', 'w', encoding='utf-8').write(s)
print('  pri-ext.wat 已生成')
PY

echo
echo "== 2) secondary: global import 的命名空间 primary → shared =="
python3 - <<'PY'
s = open('sec.wat', encoding='utf-8').read()
n0 = s.count('(import "primary" "%yn" (global')
n1 = s.count('(import "primary" "%zn" (global')
s = s.replace('(import "primary" "%yn" (global', '(import "shared" "%yn" (global')
s = s.replace('(import "primary" "%zn" (global', '(import "shared" "%zn" (global')
open('sec-ext.wat', 'w', encoding='utf-8').write(s)
print(f'  已替换: %yn×{n0}, %zn×{n1} → shared 命名空间')
PY

echo
echo "== 3) 重新汇编 =="
"$WASMAS" pri-ext.wat -o "$OUT/primary-ext.wasm" --enable-mutable-globals --enable-bulk-memory --enable-sign-ext --enable-nontrapping-float-to-int
"$WASMAS" sec-ext.wat -o "$OUT/secondary-ext.wasm" --enable-mutable-globals --enable-bulk-memory --enable-sign-ext --enable-nontrapping-float-to-int

echo
echo "== 4) strip 后体积 =="
"$WASMOPT" -O4 --strip-debug --strip-producers $FEATURES "$OUT/primary-ext.wasm"   -o "$OUT/primary-ext.strip.wasm"
"$WASMOPT" -O4 --strip-debug --strip-producers $FEATURES "$OUT/secondary-ext.wasm" -o "$OUT/secondary-ext.strip.wasm"
ls -la "$OUT"/*.strip.wasm

echo
echo "== 5) ABI 验证 =="
echo "-- primary-ext: global 段（应为 0 个定义） + shared 导入 --"
node /mnt/e/workspace/coding-agent/minicad-viewer/mvp/tools/wasm-globals.mjs "$OUT/primary-ext.wasm" 2>&1 | grep -E 'global 总数|可写|导出.*global 数'
~/emsdk/upstream/bin/wasm-dis "$OUT/primary-ext.wasm" 2>/dev/null | grep -c '(import "shared"'
echo "-- secondary-ext: shared 导入 --"
~/emsdk/upstream/bin/wasm-dis "$OUT/secondary-ext.wasm" 2>/dev/null | grep -E 'import "shared"'
echo EXTERNALIZE_DONE
