#!/usr/bin/env bash
# P0.5：为 wasm-opt 也加 -g（binaryen 默认剥离 name 段，-g 才保留）
set -euo pipefail
export EMSDK_QUIET=1
# shellcheck disable=SC1091
source ~/emsdk/emsdk_env.sh >/dev/null
export PATH="$HOME/bin:$PATH"
[ -f ~/.cargo/env ] && source ~/.cargo/env
cd ~/mvp-occt-build/occt-wasm

echo "== 1) wasm-opt 命令追加 -g =="
python3 - <<'PY'
p = 'xtask/src/build.rs'
s = open(p).read()
if 'wasm-opt -O4 -g ' in s or 'wasm-opt -O4 -g' in s:
    print('  已含 -g')
else:
    old = 'wasm-opt -O4 '
    if old in s:
        s = s.replace(old, 'wasm-opt -O4 -g ', 1)
        open(p, 'w').write(s)
        print('  已追加 -g')
    else:
        print('  WARN: 未找到 wasm-opt -O4 锚点')
PY
grep -n 'wasm-opt' xtask/src/build.rs

echo
echo "== 2) 重链（约 3 分钟） =="
rm -rf build dist
cargo xtask build --release --size 2>&1 | tail -4

echo
echo "== 3) 检查 name 段 =="
if node /mnt/e/workspace/coding-agent/minicad-viewer/mvp/tools/wasm-func-names.mjs dist/occt-wasm.wasm --dump 5 2>&1 | grep -q '具名函数总数'; then
  node /mnt/e/workspace/coding-agent/minicad-viewer/mvp/tools/wasm-func-names.mjs dist/occt-wasm.wasm --dump 5 2>&1 | head -14
  cp dist/occt-wasm.wasm /mnt/e/workspace/coding-agent/minicad-viewer/mvp/occt-trim/occt-names.wasm
  echo "已导出 → mvp/occt-trim/occt-names.wasm"
  echo NAME_SECTION_OK
else
  echo "仍无 name 段 → 链接期即已丢弃，需改用 pre-wasm-opt 产物"
  node /mnt/e/workspace/coding-agent/minicad-viewer/mvp/tools/wasm-func-names.mjs dist/occt-wasm.wasm 2>&1 | head -6
fi
echo P05_WASMOPT_G_DONE
