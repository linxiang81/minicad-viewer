#!/usr/bin/env bash
# 小实验：确认 -g 能否让 emcc 产物保留 name 段（决定是否需要全量 -g 重编 OCCT）
set -uo pipefail
export EMSDK_QUIET=1
# shellcheck disable=SC1091
source ~/emsdk/emsdk_env.sh >/dev/null
cd /tmp

cat > nametest.c <<'EOF'
int helper_add(int a, int b) { return a + b; }
int helper_mul(int a, int b) { return a * b; }
int main(void) { return helper_add(helper_mul(2, 3), 4); }
EOF

echo "== A) 当前 OCCT 同款 flags（无 -g） =="
emcc -O2 -ffunction-sections -fdata-sections --no-entry -sEXPORTED_FUNCTIONS=_helper_add,_helper_mul nametest.c -o nt_nog.wasm
~/emsdk/upstream/bin/wasm-opt -O4 --strip-producers nt_nog.wasm -o nt_nog_opt.wasm
"$HOME/emsdk/upstream/bin/wasm-dis" nt_nog_opt.wasm -o nt_nog.wat
printf '  custom="name": %s\n' "$(grep -c '(custom "name"' nt_nog.wat || true)"

echo "== B) 加 -g =="
emcc -O2 -g -ffunction-sections -fdata-sections --no-entry -sEXPORTED_FUNCTIONS=_helper_add,_helper_mul nametest.c -o nt_g.wasm
~/emsdk/upstream/bin/wasm-opt -O4 --strip-producers nt_g.wasm -o nt_g_opt.wasm
"$HOME/emsdk/upstream/bin/wasm-dis" nt_g_opt.wasm -o nt_g.wat
printf '  custom="name": %s\n' "$(grep -c '(custom "name"' nt_g.wat || true)"
grep -oE '\(func \$[a-zA-Z_][a-zA-Z0-9_]*' nt_g.wat | head -5

echo "== 结论 =="
if grep -q '(custom "name"' nt_g.wat; then
  echo "  -g 可保留 name 段 → 需为 OCCT 加 -g 重编（约 10 分钟）"
else
  echo "  -g 仍无 name 段 → 需改用 --instrument + profile 路线"
fi
echo NAMETEST_DONE
