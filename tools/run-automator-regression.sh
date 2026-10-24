#!/usr/bin/env bash
# 逐个跑 pick 系 automator：每个脚本自己起 IDE，用完杀掉再跑下一个。
# 理由（AGENTS.md §6.1）：脚本里的 child.kill() 只杀 cmd.exe 包装，IDE 本体会残留；
# 残留实例会占住端口，下一个脚本连到的可能是上一轮的 IDE。
#
# ⚠️ 本脚本会 **强制杀掉本机所有微信开发者工具进程**（taskkill /F /IM）。
#    跑之前先关掉你自己开的 DevTools 窗口。
set -u
cd "$(dirname "$0")/.."
LOGDIR=logs/automator-regression
mkdir -p "$LOGDIR"
SCRIPTS=(
  probe-ambiguity.cjs
  probe-pick-geom.cjs
  probe-compare.cjs
  probe-occlusion-blame.cjs
  probe-slop.cjs
  probe-views.cjs
  probe-mode-pick.cjs
  pick-quality-automator.cjs
  product-experiments.cjs
)
fail=0
for s in "${SCRIPTS[@]}"; do
  echo "######## $s ########"
  taskkill //F //IM 微信开发者工具.exe //T >/dev/null 2>&1
  sleep 3
  node "tools/$s" > "$LOGDIR/$s.log" 2>&1
  rc=$?
  tail -14 "$LOGDIR/$s.log"
  echo "---- $s exit=$rc ----"
  [ $rc -ne 0 ] && fail=$((fail+1))
  sleep 2
done
taskkill //F //IM 微信开发者工具.exe //T >/dev/null 2>&1
echo "AUTOMATOR_REGRESSION_DONE failures=$fail"
exit $fail
