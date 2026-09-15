#!/usr/bin/env bash
# 盘点 p05-split 体积构成（为 .gitignore 决策）
set -uo pipefail
cd ~/p05-split
echo "=== 目录体积 ==="
du -sh bykeep byname prof 2>/dev/null
echo
echo "=== bykeep 明细 ==="
ls -la bykeep/ | head -14
echo
echo "=== bykeep/ext ==="
ls -la bykeep/ext/ 2>/dev/null | head -10
echo
echo "=== 体积 top 10 ==="
find . -type f -printf '%s\t%p\n' 2>/dev/null | sort -rn | head -10 | while IFS=$'\t' read -r sz path; do
  printf '%8.1f MB  %s\n' "$(echo "scale=1; $sz/1048576" | bc)" "$path"
done
echo SIZES_DONE
