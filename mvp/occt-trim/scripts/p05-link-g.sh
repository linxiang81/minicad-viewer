#!/usr/bin/env bash
# P0.5：为【链接】加 -g（对象已带 -g，链接期默认会丢弃 name 段）→ 重链即可
set -euo pipefail
export EMSDK_QUIET=1
# shellcheck disable=SC1091
source ~/emsdk/emsdk_env.sh >/dev/null
export PATH="$HOME/bin:$PATH"
[ -f ~/.cargo/env ] && source ~/.cargo/env
cd ~/mvp-occt-build/occt-wasm

echo "== 1) 链接参数追加 -g =="
python3 - <<'PY'
p = 'xtask/src/build.rs'
s = open(p).read()
if '"-g".into(),' in s:
    print('  已含 -g')
else:
    anchor = '        "-lembind".into(),\n'
    if anchor in s:
        s = s.replace(anchor, anchor + '        "-g".into(),\n')
        open(p, 'w').write(s)
        print('  已在 -lembind 后插入 "-g"')
    else:
        print('  WARN: 未找到 -lembind 锚点')
PY
grep -n '"-g"\|"-lembind"' xtask/src/build.rs

echo
echo "== 2) 确认 wasm-opt 未剥离 name（不应含 --strip-debug） =="
grep -c -- '--strip-debug' xtask/src/build.rs || true

echo
echo "== 3) 重链（OCCT 库复用，约 3 分钟） =="
rm -rf build dist
cargo xtask build --release --size 2>&1 | tail -4

echo
echo "== 4) 检查 name 段 =="
node /mnt/e/workspace/coding-agent/minicad-viewer/mvp/tools/wasm-func-names.mjs \
  dist/occt-wasm.wasm --dump 6 2>&1 | head -20

echo
echo "== 5) 导出 =="
cp dist/occt-wasm.wasm /mnt/e/workspace/coding-agent/minicad-viewer/mvp/occt-trim/occt-names.wasm
ls -la /mnt/e/workspace/coding-agent/minicad-viewer/mvp/occt-trim/occt-names.wasm
echo P05_LINK_G_DONE
