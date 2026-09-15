#!/usr/bin/env bash
# MiniSTEP 实验：按实体族裁剪 STEP 读器 → 增量重编 OCCT → 重链接 → 测量体积
# 用法: ministep-experiment.sh [--revert] [--drop Visual,Kinematics,FEA,DimTol,Element]
set -euo pipefail
export EMSDK_QUIET=1
# shellcheck disable=SC1091
source ~/emsdk/emsdk_env.sh >/dev/null
export PATH="$HOME/bin:$PATH"
[ -f ~/.cargo/env ] && source ~/.cargo/env

OCTW="$HOME/mvp-occt-build/occt-wasm"
SCRIPTS=/mnt/e/workspace/coding-agent/minicad-viewer/mvp/occt-trim/scripts
cd "$OCTW"

if [ "${1:-}" = "--revert" ]; then
  echo "== 回滚 OCCT 子模块改动 =="
  git -C occt checkout -- .
  echo "已回滚。如需恢复构建请重跑 ninja。"
  exit 0
fi

DROP="${2:-Visual,Kinematics,FEA,DimTol,Element}"

echo "== 0) 裁剪前基线 =="
[ -f dist/occt-wasm.wasm ] && echo "  当前 dist: $(stat -c%s dist/occt-wasm.wasm) 字节" || echo "  （无 dist）"

echo
echo "== 1) 应用 MiniSTEP 裁剪（族: $DROP） =="
python3 "$SCRIPTS/ministep-prune.py" "$OCTW/occt/src" --drop "$DROP" --report /tmp/prune-report.json

echo
echo "== 2) 增量重编 OCCT（仅改动文件 + 重新归档 TKDESTEP.a） =="
ninja -C occt/build 2>&1 | tail -6

echo
echo "== 3) 重新链接 wasm =="
rm -rf build dist
cargo xtask build --release 2>&1 | tail -8

echo
echo "== 4) 结果 =="
if [ -f dist/occt-wasm.wasm ]; then
  echo "  wasm: $(stat -c%s dist/occt-wasm.wasm) 字节"
  cp dist/occt-wasm.wasm /tmp/occt-pruned.wasm
  cp dist/occt-wasm.js /tmp/occt-pruned.js 2>/dev/null || true
  echo "  已复制到 /tmp/occt-pruned.wasm（Windows 侧再跑 brotli）"
else
  echo "  FAIL: 未生成 dist/occt-wasm.wasm"
  exit 1
fi
echo MINISTEP_EXPERIMENT_DONE
