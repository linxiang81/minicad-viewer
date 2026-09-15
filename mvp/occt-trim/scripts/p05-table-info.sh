#!/usr/bin/env bash
# 查 primary 的 table/memory 导出名（placeholder 转发需要 table）
set -uo pipefail
cd ~/p05-split/bykeep

echo "== primary-ext 的 table/memory 导出 =="
grep -nE '\(export "[^"]+" \((table|memory)' pri-ext.wat
echo
echo "== placeholder 导入的索引范围 =="
grep -oE '\(import "placeholder\.deferred" "[0-9]+"' pri-ext.wat | grep -oE '[0-9]+' | sort -n | head -3
echo "  ..."
grep -oE '\(import "placeholder\.deferred" "[0-9]+"' pri-ext.wat | grep -oE '[0-9]+' | sort -n | tail -3
echo
echo "== secondary 的 elem 段数量（填充共享 table 用） =="
grep -c '(elem' sec-ext.wat
echo
echo "== secondary 的 elem 段样例（看是否写入 imported table） =="
grep -n '(elem' sec-ext.wat | head -3
echo TABLE_INFO_DONE
