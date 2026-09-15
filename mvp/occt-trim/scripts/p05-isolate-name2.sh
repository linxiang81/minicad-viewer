#!/usr/bin/env bash
# 决定性小实验：-Oz / --gc-sections / -O4 组合下 name 段是否保留
set -uo pipefail
export EMSDK_QUIET=1
# shellcheck disable=SC1091
source ~/emsdk/emsdk_env.sh >/dev/null
WORK="$HOME/nametest3"
mkdir -p "$WORK"
cd "$WORK"
PARSER=/mnt/e/workspace/coding-agent/minicad-viewer/mvp/tools/wasm-func-names.mjs
WASMOPT=~/emsdk/upstream/bin/wasm-opt

cat > n.c <<'EOF'
int helper_add(int a, int b) { return a + b; }
static int helper_mul(int a, int b) { return a * b; }
int probe(void) { return helper_add(helper_mul(2, 3), 4); }
EOF

report() { # file label
  if node "$PARSER" "$1" 2>/dev/null | grep -q '具名函数总数'; then
    printf '  %-46s name=有  (%s)\n' "$2" "$(node "$PARSER" "$1" 2>/dev/null | grep '具名函数总数' | sed 's/.*: //')"
  else
    printf '  %-46s name=无\n' "$2"
  fi
}

echo "== 组合测试（均带 -g） =="
emcc -Os -g -ffunction-sections -fdata-sections --no-entry -sEXPORTED_FUNCTIONS=_probe n.c -o g1.wasm 2>/dev/null
report g1.wasm "emcc -Os -g（无 gc-sections）"

emcc -Os -g -ffunction-sections -fdata-sections -Wl,--gc-sections --no-entry -sEXPORTED_FUNCTIONS=_probe n.c -o g2.wasm 2>/dev/null
report g2.wasm "emcc -Os -g + --gc-sections"

emcc -Oz -g -ffunction-sections -fdata-sections -Wl,--gc-sections --no-entry -sEXPORTED_FUNCTIONS=_probe n.c -o g3.wasm 2>/dev/null
report g3.wasm "emcc -Oz -g + --gc-sections"

echo
echo "== wasm-opt 是否保留（加 -g 对照） =="
$WASMOPT -O4 --strip-producers g1.wasm -o g1_no.wasm 2>/dev/null
report g1_no.wasm "g1 + wasm-opt -O4（无 -g）"
$WASMOPT -O4 -g --strip-producers g1.wasm -o g1_g.wasm 2>/dev/null
report g1_g.wasm "g1 + wasm-opt -O4 -g（保留）"
echo ISOLATE2_DONE
