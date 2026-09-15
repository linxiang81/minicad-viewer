#!/usr/bin/env bash
# P0.5 前置：重建一份【保留函数名】的 OCCT wasm，供 wasm-split --split-funcs 按名拆分
#   做法：临时从 wasm-opt 参数中去掉 --strip-debug（该选项会移除 name 段）
#   产物：mvp/occt-trim/occt-names.wasm（体积含 name 段，仅供拆分实验，非生产产物）
set -euo pipefail
export EMSDK_QUIET=1
# shellcheck disable=SC1091
source ~/emsdk/emsdk_env.sh >/dev/null
export PATH="$HOME/bin:$PATH"
[ -f ~/.cargo/env ] && source ~/.cargo/env
cd ~/mvp-occt-build/occt-wasm

BRANCH=$(git rev-parse --abbrev-ref HEAD)
echo "当前分支: $BRANCH"
case "$BRANCH" in
  poc-trim|poc-trim-brep) ;;
  *) echo "需在裁剪分支上（poc-trim / poc-trim-brep）"; exit 1 ;;
esac

echo "== 临时移除 --strip-debug（保留 name 段） =="
python3 - <<'PY'
p = 'xtask/src/build.rs'
s = open(p).read()
if '--strip-debug' not in s:
    print('  （已无 --strip-debug）')
else:
    s = s.replace('--strip-debug ', '')
    open(p, 'w').write(s)
    print('  已移除')
PY

echo "== 重新链接（约 3 分钟） =="
rm -rf build dist
cargo xtask build --release --size 2>&1 | tail -3

echo "== 校验 name 段是否存在 =="
python3 - <<'PY'
import struct
p = 'dist/occt-wasm.wasm'
data = open(p, 'rb').read()
off = 8
found = []
while off < len(data):
    sid = data[off]; off += 1
    size = 0; shift = 0
    while True:
        b = data[off]; off += 1
        size |= (b & 0x7f) << shift
        if not (b & 0x80): break
        shift += 7
    if sid == 0:
        nlen = 0; shift = 0
        o2 = off
        while True:
            b = data[o2]; o2 += 1
            nlen |= (b & 0x7f) << shift
            if not (b & 0x80): break
            shift += 7
        name = data[o2:o2+nlen].decode('utf8', 'replace')
        found.append(name)
    off += size
print('  custom sections:', found)
print('  含 name 段:', 'name' in found)
PY

cp dist/occt-wasm.wasm /mnt/e/workspace/coding-agent/minicad-viewer/mvp/occt-trim/occt-names.wasm
echo "已导出 → mvp/occt-trim/occt-names.wasm ($(stat -c%s dist/occt-wasm.wasm) 字节)"
echo P05_NAMES_BUILD_DONE
