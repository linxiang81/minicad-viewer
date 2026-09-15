#!/usr/bin/env bash
# 诊断 --split-funcs 名称匹配：单名测试 + verbose 输出分析
set -uo pipefail
export EMSDK_QUIET=1
# shellcheck disable=SC1091
source ~/emsdk/emsdk_env.sh >/dev/null
WASMSPLIT=~/emsdk/upstream/bin/wasm-split
FEATURES='--enable-bulk-memory --enable-sign-ext --enable-nontrapping-float-to-int --enable-mutable-globals'
cd ~/p05-split

echo "== 1) step-funcs.txt 前 3 行（原始字节） =="
head -3 step-funcs.txt | cat -A | head -6

echo
echo "== 2) 取一个最简单的名字（无特殊字符优先） =="
grep -m1 '^Step[A-Za-z0-9_:]*$' step-funcs.txt || head -1 step-funcs.txt

echo
echo "== 3) 单名 split 测试（用第一个名字） =="
NAME=$(head -1 step-funcs.txt)
echo "测试名: $NAME"
"$WASMSPLIT" $FEATURES --verbose --split-funcs="$NAME" \
  base.wasm -o1 /dev/null -o2 /dev/null 2>&1 | head -20

echo
echo "== 4) 尝试不含签名部分的基名 =="
BASE_NAME=$(echo "$NAME" | sed 's/(.*//')
echo "基名: $BASE_NAME"
"$WASMSPLIT" $FEATURES --verbose --split-funcs="$BASE_NAME" \
  base.wasm -o1 /dev/null -o2 /dev/null 2>&1 | head -20

echo
echo "== 5) verbose + 完整列表：统计匹配情况 =="
"$WASMSPLIT" $FEATURES --verbose --split-funcs=@step-funcs.txt \
  base.wasm -o1 /tmp/vp.wasm -o2 /tmp/vs.wasm 2>&1 | grep -cE 'warning.*does not exist' || echo 0
ls -la /tmp/vs.wasm 2>/dev/null
echo DIAG_DONE
