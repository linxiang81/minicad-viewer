#!/usr/bin/env bash
# TKDESTEP 静态库 .o 组成（量化 STEP 实体读器 dispatch 死代码占比）
set -uo pipefail
cd ~/mvp-occt-build/occt-wasm
echo "== TKDESTEP .o 按包前缀分组 =="
ar t occt/build/lin32/clang/lib/libTKDESTEP.a \
  | awk -F_ '{print $1"_"$2}' \
  | sort | uniq -c | sort -rn
echo "== TKDESTEP .a 总大小 =="
stat -c%s occt/build/lin32/clang/lib/libTKDESTEP.a
echo "== 各已链接 .a 体积（archive 全量，非实际拉入量）=="
for lib in TKernel TKMath TKG2d TKG3d TKGeomBase TKGeomAlgo TKTopAlgo TKMesh TKBRep TKShHealing TKXSBase TKDESTEP; do
  f="occt/build/lin32/clang/lib/lib$lib.a"
  [ -f "$f" ] && printf '%10s  %s\n' "$(stat -c%s "$f")" "$lib"
done | sort -rn
echo CENSUS_DONE
