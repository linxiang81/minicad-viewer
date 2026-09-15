#!/usr/bin/env bash
# 清理 MiniSTEP 实验痕迹：回滚 OCCT 子模块改动 + 移除临时 link-map 标志
set -uo pipefail
cd ~/mvp-occt-build/occt-wasm

echo "== 1) 回滚 OCCT 子模块 =="
git -C occt checkout -- . && echo "  已回滚"
git -C occt status --porcelain | head -3

echo "== 2) 移除 build.rs 的临时 link-map 标志 =="
python3 - <<'PY'
p = 'xtask/src/build.rs'
s = open(p).read()
if 'occt-link.map' in s:
    s = s.replace('\n        "-Wl,-Map=/tmp/occt-link.map".into(),', '')
    open(p, 'w').write(s)
    print('  已移除')
else:
    print('  无需处理')
PY

echo "== 3) 重编 OCCT（恢复未裁剪的 TKDESTEP.a） =="
export EMSDK_QUIET=1
# shellcheck disable=SC1091
source ~/emsdk/emsdk_env.sh >/dev/null
ninja -C occt/build 2>&1 | tail -3

echo "== 4) 状态 =="
git -C occt status --porcelain | head -3 || true
echo CLEANUP_DONE
