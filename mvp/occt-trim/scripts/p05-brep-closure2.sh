#!/usr/bin/env bash
# P0.5：修正版 -g 补丁（处理 --strip-debug 两种形态）+ 重链 BREP-only
set -euo pipefail
export EMSDK_QUIET=1
# shellcheck disable=SC1091
source ~/emsdk/emsdk_env.sh >/dev/null
export PATH="$HOME/bin:$PATH"
[ -f ~/.cargo/env ] && source ~/.cargo/env
cd ~/mvp-occt-build/occt-wasm

BRANCH=$(git rev-parse --abbrev-ref HEAD)
echo "当前分支: $BRANCH"

echo "== 1) 健壮的 -g 补丁 =="
python3 - <<'PY'
p = 'xtask/src/build.rs'
s = open(p).read()
changed = []

# 1) c_flags: -Os → -Os -g（若未含）
import re
m = re.search(r'let c_flags = "([^"]*)"', s)
if m and '-g' not in m.group(1):
    s = s.replace(m.group(0), m.group(0).replace('-Os ', '-Os -g '), 1)
    changed.append('c_flags +g')

# 2) link: -lembind 后插入 -g（若未含）
if '"-g".into(),' not in s:
    anchor = '        "-lembind".into(),\n'
    if anchor in s:
        s = s.replace(anchor, anchor + '        "-g".into(),\n', 1)
        changed.append('link +g')

# 3) wasm-opt：去 --strip-debug、加 -g（两种形态都处理）
for wo, wn in [
    ('{wasm_opt_bin} -O4 --strip-debug --strip-producers', '{wasm_opt_bin} -O4 -g --strip-producers'),
    ('{wasm_opt_bin} -O4 --strip-producers', '{wasm_opt_bin} -O4 -g --strip-producers'),
]:
    if wo in s:
        s = s.replace(wo, wn, 1)
        changed.append('wasm-opt ' + ('strip-debug->g' if 'strip-debug' in wo else '+g'))
        break

open(p, 'w').write(s)
print('  已修改:', changed if changed else '(无，可能已应用)')
PY
grep -n 'wasm_opt_bin} -O4' xtask/src/build.rs | head -2
grep -n '"-g".into(),' xtask/src/build.rs | head -2

echo
echo "== 2) 重链（OCCT 缓存，约 3 分钟） =="
rm -rf build dist
cargo xtask build --release --size 2>&1 | grep -E 'wasm-opt|Build complete' | tail -3

echo
echo "== 3) 校验 name 段并提取函数 =="
node /mnt/e/workspace/coding-agent/minicad-viewer/mvp/tools/wasm-func-names.mjs dist/occt-wasm.wasm 2>&1 | head -6
node /mnt/e/workspace/coding-agent/minicad-viewer/mvp/tools/wasm-func-names.mjs dist/occt-wasm.wasm \
  --filter '.' --out ~/p05-split/brep-funcs-raw.txt 2>&1 | tail -2
node /mnt/e/workspace/coding-agent/minicad-viewer/mvp/tools/p05-escape-funcs.mjs \
  ~/p05-split/brep-funcs-raw.txt ~/p05-split/brep-funcs-escaped.txt
wc -l ~/p05-split/brep-funcs-escaped.txt

echo
echo "== 4) 切回 poc-trim 并恢复 =="
git checkout -- .
git checkout -q poc-trim
echo "  已回到 poc-trim（-g 补丁需按 p05-build-g.sh 重新应用才能重建全量带名产物）"
echo P05_BREP_FUNCS_V2_DONE
