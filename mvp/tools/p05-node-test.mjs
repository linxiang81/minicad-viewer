// p05-node-test.mjs — P0.5 联调：两阶段实例化（primary + secondary + JS-created shared globals）
// 验证：加载顺序、ABI 连接、importStep（STEP 路径走 secondary）、fromBREP（主路径）、Golden 数值
// 用法: node p05-node-test.mjs [--ext <ext 目录>] [--assets <测试件目录>]
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
function argOf(name, dflt) {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : dflt;
}

// ext 目录由 WSL 侧脚本产出后复制到 Windows（含 primary-ext / secondary-ext / glue）
const extDir = resolve(here, argOf('--ext', '../occt-trim/dist-split-ext'));
const assetsDir = resolve(here, argOf('--assets', '../miniprogram/assets'));

const primaryWasm = readFileSync(resolve(extDir, 'primary-ext.strip.wasm'));
const secondaryWasm = readFileSync(resolve(extDir, 'secondary-ext.strip.wasm'));
const glueSrc = readFileSync(resolve(extDir, 'occt-wasm.js'), 'utf8');

console.log('primary:', primaryWasm.length, 'B; secondary:', secondaryWasm.length, 'B');

// ── 1) JS 创建 shared globals（初值来自 primary 的原始定义） ──
const g0 = new WebAssembly.Global({ value: 'i32', mutable: true }, 10934640);
const g1 = new WebAssembly.Global({ value: 'i32', mutable: true }, 0);
const shared = { '%yn': g0, '%zn': g1 };
console.log('shared globals: %yn=10934640, %zn=0');

// ── 2) 实例化 primary（emscripten glue 提供 env 导入 + 注入 shared + placeholder 转发） ──
// wasm-split 机制：primary 的 placeholder.deferred.<idx> 导入被调用时，
// 必须转发到【共享 table 的第 idx 项】—— secondary 实例化时用其 elem 段填入真实函数。
let primaryInstance = null;
let primaryTable = null;
let secInstance = null;
let placeholderCalls = 0;
const placeholderFns = new Set();

const placeholderNS = new Proxy({}, {
  get(_t, prop) {
    const idx = Number(prop);
    const fwd = (...args) => {
      placeholderCalls++;
      const fn = primaryTable.get(idx);
      if (placeholderFns.has(fn)) {
        throw new Error('placeholder ' + prop + '：table[' + idx + '] 仍是占位符 → secondary 尚未填充（加载顺序错误）');
      }
      if (typeof fn !== 'function') {
        throw new Error('placeholder ' + prop + ' → table[' + idx + '] 不是函数');
      }
      return fn(...args);
    };
    placeholderFns.add(fwd);
    return fwd;
  },
});

const hook = (imports, successCallback) => {
  imports.shared = shared;                    // Gate 0.5 验证过的 ABI
  imports['placeholder.deferred'] = placeholderNS;
  WebAssembly.instantiate(primaryWasm, imports).then(async (res) => {
    primaryInstance = res.instance;
    primaryTable = primaryInstance.exports.__indirect_function_table;
    if (!primaryTable) throw new Error('primary 未导出 __indirect_function_table');
    // 关键：必须在 glue 运行 __wasm_call_ctors / embind 注册【之前】实例化 secondary，
    // 让 elem 段把真实函数写入共享 table，否则 primary 启动期的 placeholder 调用会递归。
    const secRes = await WebAssembly.instantiate(secondaryWasm, {
      primary: primaryInstance.exports,
      shared: shared,
    });
    secInstance = secRes.instance;
    console.log('secondary 已在 primary 启动前完成填充（elem 段写入共享 table）');
    successCallback(res.instance, res.module);
  }).catch((e) => {
    console.error('[primary] instantiate FAILED:', e.message);
    throw e;
  });
  return {};
};

let factory;
if (/export\s+default/.test(glueSrc)) {
  const mod = await import(pathToFileURL(resolve(extDir, 'occt-wasm.js')).href);
  factory = mod.default || mod.createOcctWasm || mod;
} else {
  factory = require(resolve(extDir, 'occt-wasm.js'));
}
const Module = await factory({ instantiateWasm: hook });
console.log('primary 已实例化（embind kernel 就绪）');

// ── 3) secondary 已在 hook 内实例化（此处仅确认） ──
if (!secInstance) {
  console.error('secondary 未在 primary 启动前实例化');
  process.exit(2);
}
console.log('secondary exports 数:', Object.keys(secInstance.exports).length, '（0 为正常：真实函数经共享 table 提供）');

// ── 4) 功能测试 ──
const kernel = new Module.OcctKernel();
const t0 = Date.now();
const id = kernel.importStep(readFileSync(resolve(assetsDir, 'box.step.json'), 'utf8'));
const parseMs = Date.now() - t0;
const vol = kernel.getVolume(id);
const area = kernel.getSurfaceArea(id);
const len = kernel.getLength(id);
const bbox = kernel.getBoundingBox(id, false);
const edges = kernel.getSubShapes(id, 'edge');
const mesh = kernel.tessellate(id, 0.1, 0.5);
console.log('importStep(box.step):', parseMs + 'ms',
  'vol=' + vol.toFixed(3), 'area=' + area.toFixed(3), 'len=' + len.toFixed(3),
  'edges=' + edges.size(), 'tris=' + mesh.indexCount / 3);

// BREP 路径（primary 内部）
const t1 = Date.now();
const id2 = kernel.fromBREP(readFileSync(resolve(assetsDir, 'box.brep.json'), 'utf8'));
const brepMs = Date.now() - t1;
console.log('fromBREP(box.brep):', brepMs + 'ms', 'vol=' + kernel.getVolume(id2).toFixed(3));

// ── 5) Golden 校验 ──
const golden = JSON.parse(readFileSync(resolve(assetsDir, 'golden.json'), 'utf8'));
const g = golden.files['box.step'].metrics;
const rel = (a, b) => Math.abs(a - b) / Math.max(Math.abs(a), Math.abs(b), 1e-12);
const checks = {
  volume: rel(vol, g.volume) < 1e-6,
  area: rel(area, g.area) < 1e-6,
  length: rel(len, g.length) < 1e-6,
  edgeCount: edges.size() === g.edgeCount,
  triangles: mesh.indexCount / 3 === g.triangleCount,
};
console.log('Golden:', JSON.stringify(checks));
const pass = Object.values(checks).every(Boolean);
console.log(pass ? 'P05_NODE_TEST_PASS' : 'P05_NODE_TEST_FAIL');
if (!pass) process.exit(1);
