#!/usr/bin/env bash
# MiniSTEP 勘察（三）：实体表 initializeTypenums 的位置与形态
set -uo pipefail
BASE=~/mvp-occt-build/occt-wasm/occt/src/DataExchange/TKDESTEP
cd "$BASE"

echo "=== 1) initializeTypenums 函数体（起止）==="
grep -n 'initializeTypenums\|initializeTypeshor' RWStepAP214/RWStepAP214_ReadWriteModule.cxx | head
echo
echo "=== 2) 相关 .pxx / 生成文件 ==="
ls -la RWStepAP214/*.pxx
echo
echo "=== 3) .pxx 内容预览 ==="
for f in RWStepAP214/RWStepAP214.pxx RWStepAP214/RWStepAP214_GeneralModule.pxx; do
  echo "--- $f ---"
  head -30 "$f"
done
echo
echo "=== 4) GeneralModule 的 NewEntity 形态 ==="
grep -n 'NewEntity' RWStepAP214/RWStepAP214_GeneralModule.cxx | head -5
awk '/::NewEntity/{f=1} f{print NR": "$0; n++} n>18{exit}' RWStepAP214/RWStepAP214_GeneralModule.cxx
echo
echo "=== 5) 统计：ReadStep 的 case 数 / NewEntity 的 case 数 ==="
grep -c '^    case [0-9]*:' RWStepAP214/RWStepAP214_ReadWriteModule.cxx
grep -c '^    case [0-9]*:' RWStepAP214/RWStepAP214_GeneralModule.cxx
echo
echo "=== 6) 实体名→case 的登记样例（initializeTypenums 内部）==="
awk '/void initializeTypenums|static void initializeTypenums/{f=1} f{print NR": "$0; n++} n>25{exit}' RWStepAP214/RWStepAP214_ReadWriteModule.cxx
echo SURVEY3_DONE
