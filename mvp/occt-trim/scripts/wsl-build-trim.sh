#!/usr/bin/env bash
# 裁剪构建（apply-trim.py 之后运行）：
#   OCCT 全量重编（保守 flags）→ facade → 链接 → wasm-opt
# 用法: wsl-build-trim.sh [speed|size]   speed=-O3（默认） size=-Oz
set -euo pipefail

export EMSDK_QUIET=1
# shellcheck disable=SC1091
source ~/emsdk/emsdk_env.sh >/dev/null
export PATH="$HOME/bin:$PATH"
[ -f ~/.cargo/env ] && source ~/.cargo/env

MODE="${1:-speed}"
cd ~/mvp-occt-build/occt-wasm

CURRENT_BRANCH=$(git rev-parse --abbrev-ref HEAD)
case "$CURRENT_BRANCH" in
  poc-trim|poc-trim-brep) ;;
  *)
    echo "当前分支 $CURRENT_BRANCH 不是裁剪分支。请先运行 apply-trim.py（或 git checkout poc-trim）。"
    exit 1
    ;;
esac

# OCCT 保守 flags 需要"全新" cmake 配置（build.ninja 存在时 build.rs 会跳过配置）。
# 默认保留已编好的 OCCT 静态库（-O3/-Oz 只是链接档位差异，OCCT 编译档不变）；
# 需要重配 OCCT 时用 FRESH_OCCT=1 wsl-build-trim.sh
if [ "${FRESH_OCCT:-0}" = "1" ]; then
  echo "== FRESH_OCCT=1：清理 occt/build（全量重编，约 40 分钟） =="
  rm -rf occt/build
fi
rm -rf build dist

if [ "$MODE" = "size" ]; then
  echo "== 裁剪构建：--release --size (-Oz) =="
  cargo xtask build --release --size
else
  echo "== 裁剪构建：--release (-O3) =="
  cargo xtask build --release
fi

ls -la dist/
echo "TRIM_BUILD_DONE ($MODE)"
