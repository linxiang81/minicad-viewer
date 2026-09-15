#!/usr/bin/env bash
# P0.5：给 wasm-opt 加 -g（保留 name 段，供 wasm-split --split-funcs）
# 注：这是【拆分实验专用】的构建形态；生产产物应继续剥离调试信息。
set -euo pipefail
export EMSDK_QUIET=1
# shellcheck disable=SC1091
source ~/emsdk/emsdk_env.sh >/dev/null
export PATH="$HOME/bin:$PATH"
[ -f ~/.cargo/env ] && source ~/.cargo/env
cd ~/mvp-occt-build/occt-wasm

echo "== 1) wasm-opt 加 -g =="
python3 - <<'PY'
p = 'xtask/src/build.rs'
s = open(p).read()
old = '{wasm_opt_bin} -O4 --strip-producers'
new = '{wasm_opt_bin} -O4 -g --strip-producers'
if new in s:
    print('  已含 -g')
elif old in s:
    s = s.replace(old, new, 1)
    open(p, 'w').write(s)
    print('  已追加 -g')
else:
    print('  WARN: 未找到锚点')
PY
grep -n 'wasm_opt_bin} -O4' xtask/src/build.rs

echo
echo "== 2) 重链（约 3 分钟） =="
rm -rf build dist
cargo xtask build --release --size 2>&1 | tail -5

echo
echo "== 3) 检查 name 段 =="
node /mnt/e/workspace/coding-agent/minicad-viewer/mvp/tools/wasm-func-names.mjs dist/occt-wasm.wasm --dump 5 2>&1 | head -14
echo
echo "== 4) STEP 相关函数统计 =="
node /mnt/e/workspace/coding-agent/minicad-viewer/mvp/tools/wasm-func-names.mjs dist/occt-wasm.wasm \
  --filter 'RWStep|StepToTopoDS|StepToGeom|STEPControl' --dump 5 2>&1 | tail -10

cp dist/occt-wasm.wasm /mnt/e/workspace/coding-agent/minicad-viewer/mvp/occt-trim/occt-names.wasm
ls -la /mnt/e/workspace/coding-agent/minicad-viewer/mvp/occt-trim/occt-names.wasm
echo P05_NAMES_OK
