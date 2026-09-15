#!/usr/bin/env bash
# MiniSTEP 决策测量：用 wasm-ld link map 精确统计
#   1) 实际被拉入 wasm 的 TKDESTEP 成员及其体积
#   2) 按 STEP 实体族（RWStep* / Step*）聚合 → 得到"砍掉该族可省多少"的上界
set -euo pipefail
export EMSDK_QUIET=1
# shellcheck disable=SC1091
source ~/emsdk/emsdk_env.sh >/dev/null
export PATH="$HOME/bin:$PATH"
[ -f ~/.cargo/env ] && source ~/.cargo/env
cd ~/mvp-occt-build/occt-wasm

git checkout -q poc-trim

echo "== 注入 link map 标志（临时） =="
python3 - <<'PY'
p = 'xtask/src/build.rs'
s = open(p).read()
if 'occt-link.map' not in s:
    s = s.replace('"-Wl,--gc-sections".into(),',
                  '"-Wl,--gc-sections".into(),\n        "-Wl,-Map=/tmp/occt-link.map".into(),')
    open(p, 'w').write(s)
    print('injected')
else:
    print('already present')
PY

echo "== 重链接（OCCT 库复用，约 2-3 分钟） =="
rm -rf build dist
cargo xtask build --release

ls -la /tmp/occt-link.map 2>/dev/null || { echo "FAIL: 未生成 link map"; exit 1; }
echo "== 分析 =="
python3 /mnt/e/workspace/coding-agent/minicad-viewer/mvp/occt-trim/scripts/analyze-link-map.py \
  /tmp/occt-link.map "$HOME/mvp-occt-build/occt-wasm/occt/build/lin32/clang/lib/libTKDESTEP.a"
echo MAP_ANALYSIS_DONE
