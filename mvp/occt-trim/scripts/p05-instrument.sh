#!/usr/bin/env bash
# P0.5 方案2（profile 路线）：插桩 base.wasm → 生成插桩 dist（供 Node 跑 workload）
set -uo pipefail
export EMSDK_QUIET=1
# shellcheck disable=SC1091
source ~/emsdk/emsdk_env.sh >/dev/null
WASMSPLIT=~/emsdk/upstream/bin/wasm-split
FEATURES='--enable-bulk-memory --enable-sign-ext --enable-nontrapping-float-to-int --enable-mutable-globals'
WORK=$HOME/p05-split
DEST=/mnt/e/workspace/coding-agent/minicad-viewer/mvp/occt-trim/dist-inst
mkdir -p "$DEST"
cd "$WORK"

echo "== 1) 插桩 base.wasm（保留 name 段以便 profile 可读） =="
time "$WASMSPLIT" $FEATURES --instrument -g base.wasm -o inst.wasm
ls -la inst.wasm

echo
echo "== 2) 校验插桩模块导出 __write_profile =="
~/emsdk/upstream/bin/wasm-dis inst.wasm 2>/dev/null | grep -m3 '__write_profile' || echo "  （wasm-dis 未找到，继续由 Node 侧验证）"

echo
echo "== 3) 组装插桩 dist（glue 复用裁剪版；wasm 换为插桩版） =="
cp "$WORK/inst.wasm" "$DEST/occt-wasm.wasm"
cp /mnt/e/workspace/coding-agent/minicad-viewer/mvp/occt-trim/dist-trim/occt-wasm.js "$DEST/occt-wasm.js"
ls -la "$DEST"
echo P05_INSTRUMENT_DONE
