#!/usr/bin/env bash
# 诊断：对比 base.wasm 与 inst.wasm 的 import 段（定位 "Import #0 env" 不匹配根因）
set -uo pipefail
export EMSDK_QUIET=1
# shellcheck disable=SC1091
source ~/emsdk/emsdk_env.sh >/dev/null
WASMDIS=~/emsdk/upstream/bin/wasm-dis
cd ~/p05-split

imp() { # file
  "$WASMDIS" "$1" 2>/dev/null | grep -oE '\(import "[^"]+" "[^"]+"' | sed 's/(import //' | sort | uniq -c | sort -rn
}

echo "=== base.wasm imports（前 12） ==="
imp base.wasm | head -12
echo
echo "=== inst.wasm imports（前 12） ==="
imp inst.wasm | head -12
echo
echo "=== 差异（base 有而 inst 无 / 反之） ==="
imp base.wasm | awk '{$1="";print}' | sort > /tmp/a.txt 2>/dev/null || true
imp base.wasm | awk '{$1="";print}' | sort > "$HOME/p05-split/a.txt"
imp inst.wasm | awk '{$1="";print}' | sort > "$HOME/p05-split/b.txt"
echo "-- only in base --"; comm -23 "$HOME/p05-split/a.txt" "$HOME/p05-split/b.txt" | head -10
echo "-- only in inst --"; comm -13 "$HOME/p05-split/a.txt" "$HOME/p05-split/b.txt" | head -10
echo IMPORTCMP_DONE
