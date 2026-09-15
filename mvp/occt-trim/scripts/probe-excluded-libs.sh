#!/usr/bin/env bash
# 逐个测试排除候选 OCCT 静态库：链接是否成功 + 体积 delta + 失败时的首条未定义符号。
# 仅链 link 步骤（OCCT 库保留、facade 对象保留），快。
set -uo pipefail
export EMSDK_QUIET=1
# shellcheck disable=SC1091
source ~/emsdk/emsdk_env.sh >/dev/null
export PATH="$HOME/bin:$PATH"
[ -f ~/.cargo/env ] && source ~/.cargo/env
cd ~/mvp-occt-build/occt-wasm

BASE_SIZE=$(stat -c%s dist/occt-wasm.wasm 2>/dev/null || echo 0)
echo "baseline wasm: $BASE_SIZE bytes"

CANDIDATES="libTKGeomAlgo.a libTKTopAlgo.a libTKShHealing.a"

for lib in $CANDIDATES; do
  echo "==================== probe exclude $lib ===================="
  git stash -q 2>/dev/null || true
  git checkout -q -- xtask/src/build.rs
  # 临时把 lib 加进 EXCLUDED_LIBS（在 libTKExpress 后）
  python3 - "$lib" <<'PY'
import re, sys
lib = sys.argv[1]
p = "xtask/src/build.rs"
s = open(p).read()
needle = '    "' + lib + '",\n'
if needle in s:
    print("already excluded"); sys.exit(0)
# 在 EXCLUDED_LIBS 的最后一条（libTKExpress）后追加
s2 = s.replace('    "libTKExpress.a",\n', '    "libTKExpress.a",\n    "' + lib + '",\n')
if s2 == s:
    print("anchor not found"); sys.exit(1)
open(p, "w").write(s2)
PY
  if cargo xtask build --release 2>/tmp/probe-$lib.log; then
    S=$(stat -c%s dist/occt-wasm.wasm)
    echo "OK link: size=$S (delta=$((S-BASE_SIZE)))"
  else
    echo "FAIL link:"
    grep -oE 'undefined symbol: [^ ]+' /tmp/probe-$lib.log | sort -u | head -5
  fi
  git checkout -q -- xtask/src/build.rs
done
echo PROBE_DONE
