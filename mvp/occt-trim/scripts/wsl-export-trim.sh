#!/usr/bin/env bash
# 导出裁剪构建产物到 mvp/：
#   dist-trim/ 副本（可复现交付物）+ miniprogram 三份 glue。
#   wasm.br 在 Windows 侧由 mvp/tools/brotli.mjs 产出后复制为 pkg-cad/occt.wasm.br。
set -euo pipefail

cd ~/mvp-occt-build/occt-wasm
MVP=/mnt/e/workspace/coding-agent/minicad-viewer/mvp
DEST="$MVP/occt-trim/dist-trim"
MP="$MVP/miniprogram"

mkdir -p "$DEST"
test -f dist/occt-wasm.wasm || { echo "dist/occt-wasm.wasm 不存在，先跑 wsl-build-trim.sh"; exit 1; }
cp dist/occt-wasm.js dist/occt-wasm.wasm "$DEST/"

cp dist/occt-wasm.js "$MP/pkg-cad/glue.js"
cp dist/occt-wasm.js "$MP/workers/lib/glue.js"
cp dist/occt-wasm.js "$MP/pkg-workers/lib/glue.js"

ls -la "$DEST"
echo "EXPORT_DONE"
echo "下一步（Windows 侧）："
echo "  node mvp/tools/brotli.mjs --wasm mvp/occt-trim/dist-trim/occt-wasm.wasm --out mvp/miniprogram/pkg-cad/occt.wasm.br"
echo "  node mvp/tools/size-guard.mjs"
