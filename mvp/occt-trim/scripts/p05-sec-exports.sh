#!/usr/bin/env bash
# 查 secondary 的导出（应与 primary 的 placeholder 导入名对应）
set -uo pipefail
cd ~/p05-split/bykeep

echo "== secondary 的导出名样例（前 10） =="
grep -oE '\(export "[^"]+"' sec-ext.wat | head -10
echo
echo "== secondary 导出总数 =="
grep -cE '^\s+\(export ' sec-ext.wat
echo
echo "== 对照：primary 的 placeholder 导入名 vs secondary 的导出名 =="
grep -oE '\(import "placeholder\.deferred" "[0-9]+"' pri-ext.wat | grep -oE '"[0-9]+"' | tr -d '"' | sort -n > /tmp/ph-names.txt
grep -oE '\(export "[0-9]+"' sec-ext.wat | grep -oE '"[0-9]+"' | tr -d '"' | sort -n > /tmp/sec-exports.txt
echo "  placeholder 导入数: $(wc -l < /tmp/ph-names.txt)"
echo "  secondary 数字导出数: $(wc -l < /tmp/sec-exports.txt)"
echo "  交集: $(comm -12 /tmp/ph-names.txt /tmp/sec-exports.txt | wc -l)"
echo "  placeholder 有而 secondary 无: $(comm -23 /tmp/ph-names.txt /tmp/sec-exports.txt | wc -l)"
echo SEC_EXPORTS_DONE
