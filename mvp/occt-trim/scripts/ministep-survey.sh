#!/usr/bin/env bash
# MiniSTEP 裁剪可行性勘察（OCCT V8 布局：src/DataExchange/TKDESTEP/...）
set -uo pipefail
BASE=~/mvp-occt-build/occt-wasm/occt/src/DataExchange/TKDESTEP
cd "$BASE"

echo "=== 1) dispatch 核心文件规模 ==="
for f in StepAP214/StepAP214_Protocol.cxx \
         RWStepAP214/RWStepAP214_ReadWriteModule.cxx \
         RWStepAP214/RWStepAP214_GeneralModule.cxx; do
  [ -f "$f" ] && printf '  %-50s %6s 行\n' "$f" "$(wc -l < "$f")"
done

echo
echo "=== 2) 各族目录与文件数 ==="
for d in RWStep*/ Step*/; do
  [ -d "$d" ] && printf '  %-26s %4d 个 .cxx\n' "$d" "$(find "$d" -name '*.cxx' | wc -l)"
done

echo
echo "=== 3) RWStepAP214_ReadWriteModule: CaseStep / ReadStep ==="
grep -n 'CaseStep\|::ReadStep' RWStepAP214/RWStepAP214_ReadWriteModule.cxx | head -12
echo "  'case Step' 数: $(grep -c 'case Step' RWStepAP214/RWStepAP214_ReadWriteModule.cxx)"

echo
echo "=== 4) RWStepAP214_GeneralModule: NewEntity ==="
grep -n 'NewEntity' RWStepAP214/RWStepAP214_GeneralModule.cxx | head -8
echo "  'case Step' 数: $(grep -c 'case Step' RWStepAP214/RWStepAP214_GeneralModule.cxx)"

echo
echo "=== 5) 协议实体登记方式（StepAP214_Protocol 前 40 行登记语句）==="
grep -nE 'AddEntity|AddBasic|AddGeometry|AddShape|AddRepr|AddVisual|AddKinematics|AddDimTol|AddFEA|AddElement|AddProduct' \
  StepAP214/StepAP214_Protocol.cxx | head -40

echo
echo "=== 6) CaseStep 样例（前 25 行 switch）==="
awk '/CaseStep/{f=1} f{print NR": "$0; n++} n>25{exit}' RWStepAP214/RWStepAP214_ReadWriteModule.cxx
echo SURVEY_DONE
