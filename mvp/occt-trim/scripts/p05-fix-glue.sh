#!/usr/bin/env bash
# 修复 dist-inst 的 glue：改用与插桩模块【同源】的 -g 构建 glue（避免 import 命名空间 a/env 不匹配）
set -uo pipefail
cd ~/mvp-occt-build/occt-wasm
DEST=/mnt/e/workspace/coding-agent/minicad-viewer/mvp/occt-trim/dist-inst

echo "== 当前 dist（-g 构建）的 glue 是否用 env 命名空间 =="
node -e "
const s=require('fs').readFileSync('dist/occt-wasm.js','utf8');
const i=s.indexOf('getWasmImports');
console.log(i>=0 ? JSON.stringify(s.substring(i, i+120)) : '未找到 getWasmImports');
"

echo
echo "== 复制同源 glue 到 dist-inst =="
cp dist/occt-wasm.js "$DEST/occt-wasm.js"
ls -la "$DEST"
echo GLUE_FIX_DONE
