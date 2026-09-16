/*
 * dwg-node-test.cjs — C2: run the LibreDWG wasm DWG → ASCII DXF conversion in
 * plain Node (no wx, no DevTools) on the committed fixture and compare the
 * parseDXF result against the native golden with a 1e-6 relative tolerance.
 *
 * usage: node tools/dwg-node-test.cjs
 *
 * The firmware wasm is read straight from miniprogram/pkg-dwg/libredwg.wasm.br
 * (brotli) and handed to the glue as `wasmBinary`, so the artifact that ships in
 * the subpackage is the artifact under test.
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const ROOT = path.resolve(__dirname, '..', 'miniprogram');
const FIX = path.resolve(__dirname, 'dwg-wasm', 'fixtures');

let pass = 0;
let fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  PASS ' + name); }
  else { fail++; console.log('  FAIL ' + name + (extra ? ' :: ' + extra : '')); }
}
function relClose(a, b, eps) {
  const d = Math.abs(a - b);
  return d <= eps || d <= eps * Math.abs(b);
}

async function main() {
  const golden = JSON.parse(fs.readFileSync(path.join(FIX, 'plan-r2000.golden.json'), 'utf8'));
  const dwg = fs.readFileSync(path.join(FIX, 'plan-r2000.dwg'));

  const wasmBr = fs.readFileSync(path.join(ROOT, 'pkg-dwg', 'libredwg.wasm.br'));
  ok('wasm.br 可 brotli 解压', (() => {
    try { return zlib.brotliDecompressSync(wasmBr).length > 0; } catch (e) { return false; }
  })());
  const wasmBinary = new Uint8Array(zlib.brotliDecompressSync(wasmBr));

  const gluePath = path.join(ROOT, 'workers', 'lib', 'libredwg.js');
  const glueSrc = fs.readFileSync(gluePath, 'utf8');
  ok('glue 保留 worker 守卫（约束 #6）', /ENVIRONMENT_IS_WORKER&&typeof self!="undefined"&&self\.location/.test(glueSrc));

  const factory = require(gluePath);
  const Module = await factory({ wasmBinary });
  ok('wasm 实例化成功', !!Module && typeof Module._dwg_to_dxf === 'function');

  const ptr = Module._malloc(dwg.length);
  Module.HEAPU8.set(dwg, ptr);
  const t0 = Date.now();
  const rc = Module._dwg_to_dxf(ptr, dwg.length, Module._dwg_version_code(-1));
  const convertMs = Date.now() - t0;
  Module._free(ptr);
  ok('转换返回 0', rc === 0, 'rc=' + rc + ' err=' + Module.UTF8ToString(Module._dwg_last_error()));

  if (rc !== 0) {
    console.log(`\nDWG-NODE ${pass} passed, ${fail} failed`);
    process.exit(1);
  }

  const outPtr = Module._dwg_out_ptr();
  const outLen = Module._dwg_out_len();
  const dxf = new Uint8Array(Module.HEAPU8.subarray(outPtr, outPtr + outLen));
  Module._dwg_out_free();

  const sig = 'AutoCAD Binary DXF';
  let isBinary = dxf.length >= sig.length;
  for (let i = 0; isBinary && i < sig.length; i++) if (dxf[i] !== sig.charCodeAt(i)) isBinary = false;
  ok('输出为 ASCII DXF（非二进制）', !isBinary);

  const { parseDXF } = require(path.join(ROOT, 'core', 'dxf-parser.js'));
  const r = parseDXF(dxf);

  ok('实体数 = ' + golden.entities, r.entities.length === golden.entities, 'got ' + r.entities.length);
  ok('实体类型一致', JSON.stringify(r.entities.map((e) => e.type).sort()) === JSON.stringify(golden.entityTypes),
    JSON.stringify(r.entities.map((e) => e.type)));
  ok('图层一致', JSON.stringify([...r.layers].sort()) === JSON.stringify(golden.layers), JSON.stringify(r.layers));
  ok('段数 = ' + golden.segments, r.segments.length / 6 === golden.segments, 'got ' + r.segments.length / 6);
  ok('总长相对误差 < 1e-6', relClose(r.measures.length, golden.length, 1e-6),
    `got ${r.measures.length} want ${golden.length}`);
  ok('bbox.min 相对误差 < 1e-6', golden.bbox.min.every((v, i) => relClose(r.bbox.min[i], v, 1e-6)), JSON.stringify(r.bbox.min));
  ok('bbox.max 相对误差 < 1e-6', golden.bbox.max.every((v, i) => relClose(r.bbox.max[i], v, 1e-6)), JSON.stringify(r.bbox.max));

  console.log(`  (convertMs ${convertMs}, in ${dwg.length}B, out ${dxf.length}B)`);
  console.log(`\nDWG-NODE ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('dwg-node-test failed:', e);
  process.exit(1);
});
