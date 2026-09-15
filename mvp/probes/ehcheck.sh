#!/usr/bin/env bash
# 验证 emcc 默认（无 flags）下 C++ throw/catch 是否工作
set -uo pipefail
export EMSDK_QUIET=1
# shellcheck disable=SC1091
source ~/emsdk/emsdk_env.sh >/dev/null
cd /mnt/e/workspace/coding-agent/minicad-viewer/mvp/probes

echo "== 无 flags（默认） =="
em++ -O2 ehcheck.cpp -o /tmp/eh-default.js 2>&1 | head -3
node /tmp/eh-default.js || echo "EXIT=$?"

echo "== -fexceptions =="
em++ -O2 -fexceptions ehcheck.cpp -o /tmp/eh-fexc.js 2>&1 | head -3
node /tmp/eh-fexc.js || echo "EXIT=$?"

echo "== -fwasm-exceptions（基线形态） =="
em++ -O2 -fwasm-exceptions ehcheck.cpp -o /tmp/eh-wasm.js 2>&1 | head -3
node /tmp/eh-wasm.js || echo "EXIT=$?"
echo EHCHECK_DONE
