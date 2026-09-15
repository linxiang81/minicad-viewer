#!/usr/bin/env bash
# MiniSTEP 勘察（二）：ReadStep 的实现形态 + 实体表的定义方式
set -uo pipefail
BASE=~/mvp-occt-build/occt-wasm/occt/src/DataExchange/TKDESTEP
cd "$BASE"

echo "=== 1) ReadStep 函数体前 60 行（判断是 switch 还是表）==="
sed -n '6744,6810p' RWStepAP214/RWStepAP214_ReadWriteModule.cxx

echo
echo "=== 2) THE_TYPENUMS / THE_TYPESHOR 的定义位置 ==="
grep -rn 'THE_TYPENUMS\|THE_TYPESHOR' RWStepAP214/*.cxx RWStepAP214/*.hxx 2>/dev/null | head -12

echo
echo "=== 3) 实体表定义文件（TKDESTEP 内的 entities 表）==="
ls -la RWStepAP214/ | head -20
grep -rln 'AddEntity\|entities\|Entities' RWStepAP214/*.cxx 2>/dev/null | head

echo
echo "=== 4) ReadWriteModule 头部 include 与静态数据 ==="
sed -n '1,60p' RWStepAP214/RWStepAP214_ReadWriteModule.cxx

echo
echo "=== 5) 全 TKDESTEP 中类似 'StepAP214_Protocol' 的协议类 ==="
find . -name '*_Protocol.cxx' | sed 's#^./##' | head -20

echo SURVEY2_DONE
