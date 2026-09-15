#!/usr/bin/env bash
# V0 特性探针构建（WSL，emcc）：
#   1. 编译 5 个 C/C++ 探针 + 汇总 mutableglobals.wasm（Node 生成）
#   2. 用 wasm-dis 验证各探针确实含有目标特性指令
#   3. 复制到 mvp/miniprogram/probes-wasm/ 与 mvp/miniprogram/pkg-cad/probe-cross.wasm
set -euo pipefail

export EMSDK_QUIET=1
# shellcheck disable=SC1091
source ~/emsdk/emsdk_env.sh >/dev/null
cd "$(dirname "$0")"

OUT=../miniprogram/probes-wasm
mkdir -p "$OUT"

WASMDIS=~/emsdk/upstream/bin/wasm-dis

echo "== simd =="
emcc -O2 -msimd128 --no-entry -sEXPORTED_FUNCTIONS=_probe simd.c -o simd.wasm
"$WASMDIS" simd.wasm -o /tmp/probe-simd.wat
grep -q 'i32x4' /tmp/probe-simd.wat || { echo "FAIL: simd probe has no v128 ops"; exit 1; }

echo "== tailcall =="
emcc -O2 -mtail-call --no-entry -sEXPORTED_FUNCTIONS=_probe tailcall.c -o tailcall.wasm
"$WASMDIS" tailcall.wasm -o /tmp/probe-tailcall.wat
grep -q 'return_call' /tmp/probe-tailcall.wat || { echo "FAIL: tailcall probe has no return_call"; exit 1; }

echo "== exceptions =="
em++ -O2 -fwasm-exceptions --no-entry -sEXPORTED_FUNCTIONS=_probe exceptions.cpp -o exceptions.wasm
"$WASMDIS" exceptions.wasm -o /tmp/probe-exceptions.wat
grep -qE '\((try|catch|catch_all|throw|rethrow)\b' /tmp/probe-exceptions.wat || { echo "FAIL: exceptions probe has no EH ops"; exit 1; }
echo "-- imports (信息) --"
grep -E '^\s*\(import' /tmp/probe-exceptions.wat || echo "(无导入，tag 为模块内部定义)"

echo "== bulkmem =="
emcc -O2 -mbulk-memory --no-entry -sEXPORTED_FUNCTIONS=_probe bulkmem.c -o bulkmem.wasm
"$WASMDIS" bulkmem.wasm -o /tmp/probe-bulkmem.wat
grep -q 'memory.fill' /tmp/probe-bulkmem.wat || { echo "FAIL: bulkmem probe has no memory.fill"; exit 1; }

echo "== i64bigint =="
emcc -O2 -sWASM_BIGINT=1 --no-entry -sEXPORTED_FUNCTIONS=_probe i64bigint.c -o i64bigint.wasm

echo "== mutableglobals =="
test -f mutableglobals.wasm || { echo "先在 Windows 侧运行: node make-mutable-global.mjs"; exit 1; }

echo "== 复制到 miniprogram =="
cp simd.wasm tailcall.wasm exceptions.wasm bulkmem.wasm i64bigint.wasm mutableglobals.wasm "$OUT/"
cp simd.wasm ../miniprogram/pkg-cad/probe-cross.wasm
ls -la "$OUT"

echo "== Node 行为验证（参考；Node 不支持的特性记为 SKIP 即可，不阻断构建） =="
NODE_BIN="${NODE_BIN:-node}"
for p in simd tailcall bulkmem i64bigint mutableglobals exceptions; do
  cat > /tmp/probe-verify-$p.cjs <<'EOF'
const fs = require('fs');
const p = process.argv[2];
(async () => {
  try {
    const bytes = fs.readFileSync(p + '.wasm');
    let first;
    try {
      first = await WebAssembly.instantiate(bytes, {});
    } catch (e1) {
      if (p === 'exceptions' && typeof WebAssembly.Tag === 'function') {
        first = await WebAssembly.instantiate(bytes, {
          env: { __cpp_exception: new WebAssembly.Tag({ parameters: ['i32'] }) },
        });
      } else {
        throw e1;
      }
    }
    const inst = first.instance || first;
    const fn = inst.exports.probe || inst.exports._probe;
    let out;
    if (p === 'tailcall') {
      out = fn(65535) === 2147450880 ? 'PASS' : 'BAD:' + fn(65535);
    } else if (p === 'simd') {
      out = fn(10) === 50 ? 'PASS' : 'BAD:' + fn(10);
    } else if (p === 'mutableglobals') {
      inst.exports.set(9);
      out = (inst.exports.g.value === 9 && inst.exports.get() === 9) ? 'PASS' : 'BAD';
    } else if (p === 'i64bigint') {
      const v = fn();
      out = (typeof v === 'bigint' && v === 42n) ? 'PASS' : 'BAD:' + typeof v + ':' + v;
    } else {
      const v = fn();
      const expect = { exceptions: 42, bulkmem: 10944 }[p];
      out = v === expect ? 'PASS' : 'BAD:' + v;
    }
    console.log(p + ':', out);
  } catch (e) {
    console.log(p + ': SKIP/FAIL:', String((e && e.message) || e).slice(0, 140));
  }
})();
EOF
  (cd "$(dirname "$0")" && "$NODE_BIN" /tmp/probe-verify-$p.cjs "$p")
done

echo "PROBES_BUILD_DONE"
