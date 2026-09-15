#!/usr/bin/env bash
# P0.5 前置：带 -g 重编 OCCT（保留 name 段）→ 供 wasm-split --split-funcs 按名拆分
# 注意：本环境 WSL /tmp 为每次调用独立的私有 tmpfs，故中间产物一律放 ~/ 或 /mnt/e
set -euo pipefail
export EMSDK_QUIET=1
# shellcheck disable=SC1091
source ~/emsdk/emsdk_env.sh >/dev/null
export PATH="$HOME/bin:$PATH"
[ -f ~/.cargo/env ] && source ~/.cargo/env
cd ~/mvp-occt-build/occt-wasm

echo "== 1) 为 OCCT cmake flags 追加 -g（保留 name 段） =="
python3 - <<'PY'
p = 'xtask/src/build.rs'
s = open(p).read()
old = 'let c_flags = "-fexceptions -Os -ffunction-sections -fdata-sections -DIGNORE_NO_ATOMICS=1 -DOCCT_NO_PLUGINS";'
if '-g ' in s:
    print('  已含 -g，跳过')
elif old in s:
    new = old.replace('-fexceptions -Os', '-fexceptions -Os -g')
    s = s.replace(old, new)
    open(p, 'w').write(s)
    print('  已追加 -g')
else:
    print('  WARN: 未找到 c_flags 行，请手工确认')
PY
grep -n 'let c_flags' xtask/src/build.rs

echo
echo "== 2) 确保 wasm-opt 不剥离 name（去掉 --strip-debug） =="
python3 - <<'PY'
p = 'xtask/src/build.rs'
s = open(p).read()
if '--strip-debug' in s:
    s = s.replace('--strip-debug ', '')
    open(p, 'w').write(s)
    print('  已移除 --strip-debug')
else:
    print('  已无 --strip-debug')
PY

echo
echo "== 3) 全量重编（含 OCCT，约 10 分钟） =="
rm -rf occt/build build dist
cargo xtask build --release --size 2>&1 | tail -4

echo
echo "== 4) 结果 =="
ls -la dist/occt-wasm.wasm
cp dist/occt-wasm.wasm /mnt/e/workspace/coding-agent/minicad-viewer/mvp/occt-trim/occt-names.wasm
echo "已导出 → mvp/occt-trim/occt-names.wasm"

echo
echo "== 5) name 段函数统计 =="
node /mnt/e/workspace/coding-agent/minicad-viewer/mvp/tools/wasm-func-names.mjs \
  dist/occt-wasm.wasm --filter 'RWStep|StepToTopoDS|StepToGeom|STEPControl|StepData|StepBasic|StepGeom|StepShape' --dump 6 2>&1 | head -30
echo P05_G_BUILD_DONE
