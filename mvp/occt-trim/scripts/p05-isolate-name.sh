#!/usr/bin/env bash
# 隔离实验：定位 name 段在哪一步丢失（emcc link -g / wasm-opt -O4 / --strip-producers）
set -uo pipefail
export EMSDK_QUIET=1
# shellcheck disable=SC1091
source ~/emsdk/emsdk_env.sh >/dev/null
WORK="$HOME/nametest2"
mkdir -p "$WORK"
cd "$WORK"
PARSER=/mnt/e/workspace/coding-agent/minicad-viewer/mvp/tools/wasm-func-names.mjs
WASMOPT=~/emsdk/upstream/bin/wasm-opt

cat > n.c <<'EOF'
int helper_add(int a, int b) { return a + b; }
int helper_mul(int a, int b) { return a * b; }
int main(void) { return helper_add(helper_mul(2, 3), 4); }
EOF

has_name() { node "$PARSER" "$1" 2>/dev/null | grep -q 'custom sections.*name' && echo "有 name" || echo "无 name"; }

echo "== A) emcc -O2 -g（link） =="
emcc -O2 -g --no-entry -sEXPORTED_FUNCTIONS=_helper_add,_helper_mul n.c -o A.wasm 2>/dev/null
printf '  A: %s\n' "$(has_name A.wasm)"

echo "== B) emcc -O2 -g + wasm-opt --strip-producers（不 -O4） =="
$WASMOPT --strip-producers A.wasm -o B.wasm
printf '  B: %s\n' "$(has_name B.wasm)"

echo "== C) emcc -O2 -g + wasm-opt -O4 --strip-producers =="
$WASMOPT -O4 --strip-producers A.wasm -o C.wasm 2>/dev/null
printf '  C: %s\n' "$(has_name C.wasm)"

echo "== D) emcc -O2 -g + wasm-opt -O4 --strip-producers -g（显式保留调试信息） =="
$WASMOPT -O4 --strip-producers -g A.wasm -o D.wasm 2>/dev/null
printf '  D: %s\n' "$(has_name D.wasm)"

echo "== E) emcc -O2 -g 但链接带 -Oz =="
emcc -O2 -g -Oz --no-entry -sEXPORTED_FUNCTIONS=_helper_add,_helper_mul n.c -o E.wasm 2>/dev/null
printf '  E: %s\n' "$(has_name E.wasm)"

echo
echo "== 各产物 custom sections 明细 =="
for f in A B C D E; do
  [ -f $f.wasm ] && printf '  %s: %s\n' "$f" "$(node "$PARSER" $f.wasm 2>/dev/null | grep 'custom sections' | sed 's/.*: //')"
done
echo ISOLATE_DONE
