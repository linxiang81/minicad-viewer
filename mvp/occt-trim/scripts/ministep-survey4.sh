#!/usr/bin/env bash
# MiniSTEP 勘察（四）：codemod 所需的精确格式
set -uo pipefail
BASE=~/mvp-occt-build/occt-wasm/occt/src/DataExchange/TKDESTEP
cd "$BASE"

RW=RWStepAP214/RWStepAP214_ReadWriteModule.cxx
GM=RWStepAP214/RWStepAP214_GeneralModule.cxx

echo "=== 1) initializeTypenums 前 20 条 ==="
sed -n '3007,3040p' "$RW"

echo
echo "=== 2) initializeTypeshor 前 12 条 ==="
sed -n '3763,3780p' "$RW"

echo
echo "=== 3) ReadStep case 数 / NewEntity case 数 ==="
printf '  ReadStep cases : %s\n' "$(grep -cE '^    case [0-9]+: \{' "$RW")"
printf '  NewEntity cases: %s\n' "$(grep -cE '^    case [0-9]+: \{' "$GM")"

echo
echo "=== 4) ReadStep case 引用的读器类分布（按族）==="
grep -oE 'RWStep[A-Za-z0-9]+_RW' "$RW" | sort | uniq -c | sort -rn | head -20

echo
echo "=== 5) NewEntity 一个 case 样例 ==="
awk '/^    case 3: \{/{f=1} f{print NR": "$0; n++} n>10{exit}' "$GM"

echo
echo "=== 6) StepAP214_Protocol 是否直接引用 RW 读器 ==="
grep -nE 'RWStep|ReadWriteModule|GeneralModule' StepAP214/StepAP214_Protocol.cxx | head -12

echo
echo "=== 7) 协议如何声明实体（前 25 行相关）==="
sed -n '1,40p' StepAP214/StepAP214_Protocol.cxx | grep -vE '^//'
echo SURVEY4_DONE
