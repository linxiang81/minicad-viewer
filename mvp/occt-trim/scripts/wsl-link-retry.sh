#!/usr/bin/env bash
# 仅重跑链接步骤并提取未定义符号（用于 EXCLUDED_LIBS 迭代）
set -uo pipefail
export EMSDK_QUIET=1
# shellcheck disable=SC1091
source ~/emsdk/emsdk_env.sh >/dev/null
export PATH="$HOME/bin:$PATH"
[ -f ~/.cargo/env ] && source ~/.cargo/env
cd ~/mvp-occt-build/occt-wasm

cargo xtask build --release 2>&1 | tee /tmp/trim-link.log | grep -E 'undefined symbol|error:|warning: undefined' | sort -u | head -60
echo "LINK_RETRY_DONE (exit ${PIPESTATUS[0]})"
