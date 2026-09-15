#!/usr/bin/env bash
# 分析 primary/secondary 的 import/export ABI（P0.5 的关键接口清单）
set -uo pipefail
export EMSDK_QUIET=1
# shellcheck disable=SC1091
source ~/emsdk/emsdk_env.sh >/dev/null
WASMDIS=~/emsdk/upstream/bin/wasm-dis
cd ~/p05-split/bykeep

echo "===== secondary 的 imports（从 primary 取什么） ====="
"$WASMDIS" secondary.wasm -o /tmp/sec.wat 2>/dev/null
grep -E '^\s*\(import' /tmp/sec.wat | head -40
echo "  ..."
echo "  import 总数: $(grep -cE '^\s*\(import' /tmp/sec.wat)"
echo "  -- 其中 global import: $(grep -cE '^\s*\(import "[^"]+" "[^"]+" \(global' /tmp/sec.wat)"
echo "  -- 其中 memory import: $(grep -cE '^\s*\(import "[^"]+" "[^"]+" \(memory' /tmp/sec.wat)"
echo "  -- 其中 table import: $(grep -cE '^\s*\(import "[^"]+" "[^"]+" \(table' /tmp/sec.wat)"
echo "  -- 其中 func import: $(grep -cE '^\s*\(import "[^"]+" "[^"]+" \(func' /tmp/sec.wat)"

echo
echo "===== primary 的 exports（secondary 需要的接口） ====="
"$WASMDIS" primary.wasm -o /tmp/pri.wat 2>/dev/null
grep -E '^\s*\(export' /tmp/pri.wat | grep -vE 'func' | head -20
echo "  global exports: $(grep -cE '^\s*\(export "[^"]+" \(global' /tmp/pri.wat)"
echo "  memory exports: $(grep -cE '^\s*\(export "[^"]+" \(memory' /tmp/pri.wat)"
echo "  table exports: $(grep -cE '^\s*\(export "[^"]+" \(table' /tmp/pri.wat)"
echo "  func exports: $(grep -cE '^\s*\(export "[^"]+" \(func' /tmp/pri.wat)"

echo
echo "===== secondary 的 global import 明细 ====="
grep -E '^\s*\(import "[^"]+" "[^"]+" \(global' /tmp/sec.wat

echo
echo "===== import 命名空间 ====="
grep -oE '^\s*\(import "[^"]+"' /tmp/sec.wat | sort -u | head -5
echo ABI_ANALYSIS_DONE
