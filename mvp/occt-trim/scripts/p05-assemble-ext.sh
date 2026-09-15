#!/usr/bin/env bash
# 组装 P0.5 联调目录（primary-ext / secondary-ext / glue）并复制到 Windows
set -euo pipefail
cd ~/p05-split/bykeep
DEST=/mnt/e/workspace/coding-agent/minicad-viewer/mvp/occt-trim/dist-split-ext
mkdir -p "$DEST"

cp ext/primary-ext.strip.wasm "$DEST/primary-ext.strip.wasm"
cp ext/secondary-ext.strip.wasm "$DEST/secondary-ext.strip.wasm"
# glue：必须与 base.wasm 同源（全量 STEP+BREP 的 -g 构建）。
# 注意：WSL 的 dist/ 已被 BREP-only 重链覆盖，故优先用已保存的全量 -g glue（dist-inst）。
if [ -f /mnt/e/workspace/coding-agent/minicad-viewer/mvp/occt-trim/dist-inst/occt-wasm.js ]; then
  cp /mnt/e/workspace/coding-agent/minicad-viewer/mvp/occt-trim/dist-inst/occt-wasm.js "$DEST/occt-wasm.js"
  echo "  glue 来源: dist-inst（全量 -g）"
else
  cp ~/mvp-occt-build/occt-wasm/dist/occt-wasm.js "$DEST/occt-wasm.js"
  echo "  glue 来源: WSL dist（需确认与 base.wasm 同源）"
fi
ls -la "$DEST"
echo ASSEMBLE_DONE
