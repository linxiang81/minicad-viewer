#!/usr/bin/env bash
# 精确提取：primary 的 global 定义（含初值） + secondary 的 global import
set -uo pipefail
cd ~/p05-split/bykeep

echo "== primary: global 定义（非 import） =="
grep -nE '^\s+\(global ' pri.wat | grep -v 'import'

echo
echo "== secondary: global import（非 func） =="
grep -nE '^\s+\(import "primary" "[^"]+" \(global' sec.wat

echo
echo "== primary: %yn/%zn 的 export 行 =="
grep -nE 'export "%y[n]"|export "%z[n]"' pri.wat
EXTRACT_DONE
