// wasm-leak-test.mjs — 用真实拆分产物验证 Embind 返回值所有权对 wasm 线性内存的影响。
//   A) 采样显式 delete → 内存稳定；B) 采样不 delete → 内存持续增长（即产品修复前的行为）。
// 产物目录与测试件取自只读归档 mvp/；目录缺失时 SKIP（不阻塞）。
// 用法: node tools/wasm-leak-test.mjs
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, '..');
const EXT = resolve(ROOT, 'mvp/occt-trim/dist-split-ext');
const ASSETS = resolve(ROOT, 'mvp/miniprogram/assets');

const need = ['primary-ext.strip.wasm', 'secondary-ext.strip.wasm', 'occt-wasm.js'];
if (!need.every((f) => existsSync(resolve(EXT, f))) || !existsSync(resolve(ASSETS, 'box.step.json'))) {
  console.log('WASM_LEAK_TEST_SKIP（缺少 dist-split-ext 或测试件；归档产物不在本机）');
  process.exit(0);
}

let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log('  PASS ' + name); }
  else { fail++; console.log('  FAIL ' + name + (extra !== undefined ? ' :: ' + JSON.stringify(extra) : '')); }
};

const primaryWasm = readFileSync(resolve(EXT, 'primary-ext.strip.wasm'));
const secondaryWasm = readFileSync(resolve(EXT, 'secondary-ext.strip.wasm'));
const g0 = new WebAssembly.Global({ value: 'i32', mutable: true }, 10934640);
const g1 = new WebAssembly.Global({ value: 'i32', mutable: true }, 0);
const shared = { '%yn': g0, '%zn': g1 };
let primaryInstance = null, primaryTable = null;
const phNS = {};
for (let i = 0; i <= 21095; i++) phNS[String(i)] = function (...a) { return primaryTable.get(i)(...a); };
const hook = (imports, successCallback) => {
  imports.shared = shared;
  imports['placeholder.deferred'] = phNS;
  WebAssembly.instantiate(primaryWasm, imports).then(async (res) => {
    primaryInstance = res.instance;
    primaryTable = primaryInstance.exports.__indirect_function_table;
    await WebAssembly.instantiate(secondaryWasm, { primary: primaryInstance.exports, shared });
    successCallback(res.instance, res.module);
  }).catch((e) => { console.error('instantiate failed:', e.message); process.exit(2); });
  return {};
};

const Module = await require(resolve(EXT, 'occt-wasm.js'))({ instantiateWasm: hook });
const kernel = new Module.OcctKernel();
const id = kernel.importStep(readFileSync(resolve(ASSETS, 'box.step.json'), 'utf8'));
const edges = kernel.getSubShapes(id, 'edge');
const eids = [];
for (let i = 0; i < edges.size(); i++) eids.push(edges.get(i));
const heap = () => primaryInstance.exports.memory.buffer.byteLength;
const MB = 1024 * 1024;

// 所有权确认（打印实测类型）
const sample = kernel.curvePointAtParam(eids[0], 0.5);
console.log('所有权实测: curvePointAtParam ->', sample.constructor.name, 'delete=', typeof sample.delete === 'function');
const meshProbe = kernel.tessellate(id, 0.1, 0.5);
console.log('所有权实测: tessellate ->', meshProbe.constructor.name, 'delete=', typeof meshProbe.delete === 'function');
ok('采样返回 VectorDouble 且可 delete', sample.constructor.name === 'VectorDouble' && typeof sample.delete === 'function');
ok('tessellate 返回 MeshData 且可 delete', meshProbe.constructor.name === 'MeshData' && typeof meshProbe.delete === 'function');
sample.delete();
meshProbe.delete();

const CAP = 3000000;

function sampleLoop(doDelete, cap) {
  const base = heap();
  for (let i = 0; i < cap; i++) {
    const p = kernel.curvePointAtParam(eids[i % eids.length], (i % 100) / 100);
    p.get(0);
    if (doDelete) p.delete();
    if (heap() !== base) return { grewAt: i, delta: heap() - base, loops: i + 1 };
  }
  return { grewAt: -1, delta: heap() - base, loops: cap };
}

// A) 显式 delete（修复后行为）：内存应保持稳定
{
  const r = sampleLoop(true, CAP);
  console.log(`显式 delete 采样 ${r.loops} 次: delta ${r.delta} B`);
  ok('显式 delete：内存稳定（<64KB）', r.delta < 64 * 1024, r);
}
// B) 不 delete（修复前行为）：内存最终必然增长（初始 32MB 堆有富余空间，故需跑满）
let leakedAt = 0;
{
  const r = sampleLoop(false, CAP);
  leakedAt = r.grewAt;
  console.log(`不 delete 采样: 第 ${r.grewAt} 次时线性内存增长，增长后 delta ${(r.delta / MB).toFixed(2)} MB`);
  ok('不 delete：内存持续增长', r.grewAt > 0, r);
}

// MeshData：此时堆已接近用满，可快速观察到不释放的增长
{
  const M = 2000;
  const before = heap();
  for (let i = 0; i < M; i++) { const m = kernel.tessellate(id, 0.1, 0.5); m.delete(); }
  const del = heap();
  console.log(`MeshData ${M} 次（delete）: delta ${del - before} B`);
  ok('MeshData delete 内存稳定（<64KB）', (del - before) < 64 * 1024, { delta: del - before });

  const before2 = heap();
  let grewAt = -1;
  const MCAP = 20000;
  for (let i = 0; i < MCAP; i++) {
    kernel.tessellate(id, 0.1, 0.5);
    if (heap() !== before2) { grewAt = i; break; }
  }
  console.log(`MeshData（不 delete）: 第 ${grewAt} 次时线性内存增长，delta ${heap() - before2} B (采样泄漏点 ${leakedAt})`);
  ok('MeshData 不 delete 会增长', grewAt > 0, { grewAt });
}

kernel.releaseAll();
console.log(`\nWASM_LEAK_TEST ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
