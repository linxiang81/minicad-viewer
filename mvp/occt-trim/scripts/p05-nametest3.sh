#!/usr/bin/env bash
# 用【持久路径】复核：-g 是否保留 name 段（/tmp 在本环境为每次调用独立的私有 tmpfs，不可用于跨调用）
set -uo pipefail
export EMSDK_QUIET=1
# shellcheck disable=SC1091
source ~/emsdk/emsdk_env.sh >/dev/null
WORK="$HOME/nametest"
mkdir -p "$WORK"
cd "$WORK"

cat > nt.c <<'EOF'
int helper_add(int a, int b) { return a + b; }
int helper_mul(int a, int b) { return a * b; }
int main(void) { return helper_add(helper_mul(2, 3), 4); }
EOF

echo "== 编译（-g） =="
emcc -O2 -g -ffunction-sections -fdata-sections --no-entry \
  -sEXPORTED_FUNCTIONS=_helper_add,_helper_mul nt.c -o nt_g.wasm 2>/dev/null
ls -la nt_g.wasm

echo
echo "== 用二进制 name 段解析器检查 =="
node /mnt/e/workspace/coding-agent/minicad-viewer/mvp/tools/wasm-func-names.mjs nt_g.wasm --filter 'helper' --dump 5

echo
echo "== 对照：无 -g =="
emcc -O2 -ffunction-sections -fdata-sections --no-entry \
  -sEXPORTED_FUNCTIONS=_helper_add,_helper_mul nt.c -o nt_ng.wasm 2>/dev/null
node /mnt/e/workspace/coding-agent/minicad-viewer/mvp/tools/wasm-func-names.mjs nt_ng.wasm 2>&1 | tail -4
echo NAMETEST3_DONE
