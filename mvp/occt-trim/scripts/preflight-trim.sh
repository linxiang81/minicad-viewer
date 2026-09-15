#!/usr/bin/env bash
# apply-trim.py 前置校验：确认分支与所有精确匹配串都在预期位置
set -euo pipefail
cd ~/mvp-occt-build/occt-wasm

echo "== branch =="
git symbolic-ref --short refs/remotes/origin/HEAD || true
git branch --show-current

echo "== build.rs exact strings (each should be 1) =="
s1='let c_flags = "-fwasm-exceptions -O3 -msimd128 -DIGNORE_NO_ATOMICS=1 -DOCCT_NO_PLUGINS";'
printf 'c_flags: %s\n' "$(grep -cF "$s1" xtask/src/build.rs || true)"
printf 'em++ flags: %s\n' "$(grep -cF '"em++ -std=c++17 -fwasm-exceptions -O3 -msimd128' xtask/src/build.rs || true)"
printf 'INITIAL_MEMORY: %s\n' "$(grep -cF '"-sINITIAL_MEMORY=134217728".into(),' xtask/src/build.rs || true)"
printf 'EXPORT_ES6=1: %s\n' "$(grep -cF '"-sEXPORT_ES6=1".into(),' xtask/src/build.rs || true)"
printf 'EVAL_CTORS: %s\n' "$(grep -cF '"-sEVAL_CTORS=2".into(),' xtask/src/build.rs || true)"
printf 'patch_glue call: %s\n' "$(grep -cF 'patch_glue_for_bundlers(&root)?;' xtask/src/build.rs || true)"
printf 'libTKHelix anchor: %s\n' "$(grep -cF '"libTKHelix.a",' xtask/src/build.rs || true)"
printf 'wasm-opt enables: %s\n' "$(grep -cF -- '--enable-exception-handling --enable-simd --enable-tail-call' xtask/src/build.rs || true)"
printf 'fwasm link arg: %s\n' "$(grep -cF '"-fwasm-exceptions".into(),' xtask/src/build.rs || true)"
printf 'mtail-call link arg: %s\n' "$(grep -cF '"-mtail-call".into(),' xtask/src/build.rs || true)"

echo "== occt_kernel.h =="
printf 'TDF_Label include: %s\n' "$(grep -cF '#include <TDF_Label.hxx>' facade/include/occt_kernel.h || true)"
printf 'XCAF helpers decl: %s\n' "$(grep -cF 'const Handle(TDocStd_Application) & getXCAFApp();' facade/include/occt_kernel.h || true)"
printf 'XCAF document storage: %s\n' "$(grep -cF '// XCAF document storage' facade/include/occt_kernel.h || true)"
for s in EvolutionData ProjectionData NurbsCurveData XCAFLabelInfo; do
  printf 'struct %s: %s\n' "$s" "$(grep -cF "struct $s {" facade/include/occt_kernel.h || true)"
done

echo "== kernel.cpp =="
printf 'XCAFApp include: %s\n' "$(grep -cF '#include <XCAFApp_Application.hxx>' facade/src/kernel.cpp || true)"
printf 'getXCAFApp impl: %s\n' "$(grep -cF 'const Handle(TDocStd_Application) & getXCAFApp() {' facade/src/kernel.cpp || true)"
printf 'lookupLabel impl: %s\n' "$(grep -cF 'TDF_Label lookupLabel(const std::map<int, TDF_Label>& registry, int labelId) {' facade/src/kernel.cpp || true)"

echo "== emitter.rs =="
for s in ProjectionData NurbsCurveData EvolutionData XCAFLabelInfo; do
  printf '%s reg block: %s\n' "$s" "$(grep -cF "\"    // $s\"" xtask/src/codegen/emitter.rs || true)"
done

echo "== config.rs MethodSpec 总数 =="
grep -c '^    MethodSpec {' xtask/src/codegen/config.rs

echo PREFLIGHT_DONE
