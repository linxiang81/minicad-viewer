#!/usr/bin/env bash
# 查 primary 的 placeholder 导入（惰性加载钩子）
set -uo pipefail
cd ~/p05-split/bykeep

echo "== primary-ext 的 placeholder 导入 =="
grep -n 'placeholder' pri-ext.wat | head -10
echo
echo "== placeholder 函数被引用情况（样例） =="
grep -n '(import "placeholder' pri-ext.wat
grep -c 'fimport.*placeholder\|placeholder.*import' pri-ext.wat 2>/dev/null || true
echo PLACEHOLDER_DONE
