#!/usr/bin/env bash
# 定位 name 段在哪一步丢失：emcc link → wasm-opt
set -uo pipefail
export EMSDK_QUIET=1
# shellcheck disable=SC1091
source ~/emsdk/emsdk_env.sh >/dev/null
cd /tmp
WASMDIS=~/emsdk/upstream/bin/wasm-dis
WASMOPT=~/emsdk/upstream/bin/wasm-opt

cat > nt2.c <<'EOF'
int helper_add(int a, int b) { return a + b; }
int helper_mul(int a, int b) { return a * b; }
int main(void) { return helper_add(helper_mul(2, 3), 4); }
EOF

chk() { # file label
  "$WASMDIS" "$1" -o /tmp/_chk.wat 2>/dev/null || true
  printf '  %-34s name段=%s\n' "$2" "$(grep -c '(custom "name"' /tmp/_chk.wat || true)"
}

echo "== 1) emcc -g 直接产物（不跑 wasm-opt） =="
emcc -O2 -g -ffunction-sections -fdata-sections --no-entry -sEXPORTED_FUNCTIONS=_helper_add,_helper_mul nt2.c -o nt2_g.wasm 2>/dev/null
chk nt2_g.wasm "emcc -g（raw link）"

echo "== 2) emcc -g + wasm-opt --strip-producers（不 -O4） =="
$WASMOPT --strip-producers nt2_g.wasm -o nt2_g_sp.wasm
chk nt2_g_sp.wasm "-g + strip-producers"

echo "== 3) emcc -g + wasm-opt -O4 --strip-producers =="
$WASMOPT -O4 --strip-producers nt2_g.wasm -o nt2_g_o4.wasm 2>/dev/null
chk nt2_g_o4.wasm "-g + -O4 + strip-producers"

echo "== 4) 无 -g 的 emcc 产物 =="
emcc -O2 -ffunction-sections -fdata-sections --no-entry -sEXPORTED_FUNCTIONS=_helper_add,_helper_mul nt2.c -o nt2_ng.wasm 2>/dev/null
chk nt2_ng.wasm "emcc 无 -g"

echo "== 5) -g 产物的具名函数样例 =="
"$WASMDIS" nt2_g.wasm -o /tmp/_nt2g.wat 2>/dev/null
grep -oE '\(func \$[a-zA-Z_][a-zA-Z0-9_]*' /tmp/_nt2g.wat | head -8
echo NAMETEST2_DONE
