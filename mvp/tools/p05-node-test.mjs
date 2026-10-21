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

// 默认联调产品分包中的压缩 wasm；--ext 可指向含两份 wasm 和 glue 的构建目录。
const extArg = argOf('--ext', null);
const extDir = extArg ? resolve(here, extArg) : null;
const primaryDir = extDir || resolve(here, '../../miniprogram/pkg-cad');
const secondaryDir = extDir || resolve(here, '../../miniprogram/pkg-step');
const glueDir = extDir || resolve(here, '../../miniprogram/workers/lib');
const assetsDir = resolve(here, argOf('--assets', '../miniprogram/assets'));
const { brotliDecompressSync } = await import('node:zlib');
function readWasm(dir, baseName) {
  try { return readFileSync(resolve(dir, baseName)); }
  catch (e) {
    if (e.code !== 'ENOENT') throw e;
    return brotliDecompressSync(readFileSync(resolve(dir, baseName + '.br')));
  }
}

const primaryWasm = readWasm(primaryDir, extDir ? 'primary-ext.strip.wasm' : 'occt-primary.wasm');
const secondaryWasm = readWasm(secondaryDir, extDir ? 'secondary-ext.strip.wasm' : 'occt-secondary.wasm');
const glueSrc = readFileSync(resolve(glueDir, 'occt-wasm.js'), 'utf8');

console.log('primary:', primaryWasm.length, 'B; secondary:', secondaryWasm.length, 'B');

// ── 1) JS 创建 shared globals（初值来自 primary 的原始定义） ──
const g0 = new WebAssembly.Global({ value: 'i32', mutable: true }, 10937408);
const g1 = new WebAssembly.Global({ value: 'i32', mutable: true }, 0);
const shared = { '%yn': g0, '%zn': g1 };
console.log('shared globals: %yn=10937408, %zn=0');

// ── 2) 实例化 primary（emscripten glue 提供 env 导入 + 注入 shared + placeholder 转发） ──
// wasm-split 机制：primary 的 placeholder.deferred.<idx> 导入被调用时，
// 必须转发到【共享 table 的第 idx 项】—— secondary 实例化时用其 elem 段填入真实函数。
let primaryInstance = null;
let primaryTable = null;
let secInstance = null;
let placeholderCalls = 0;
const placeholderFns = new Set();

const placeholderNS = {};
for (let i = 0; i <= 22000; i++) {
  placeholderNS[String(i)] = (...args) => {
    placeholderCalls++;
    const fn = primaryTable.get(i);
    if (placeholderFns.has(fn)) throw new Error('placeholder ' + i + '：table[' + i + '] 仍是占位符 → secondary 尚未填充（加载顺序错误）');
    if (typeof fn !== 'function') throw new Error('placeholder ' + i + ' → table[' + i + '] 不是函数');
    return fn(...args);
  };
  placeholderFns.add(placeholderNS[String(i)]);
}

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
  const mod = await import(pathToFileURL(resolve(glueDir, 'occt-wasm.js')).href);
  factory = mod.default || mod.createOcctWasm || mod;
} else {
  factory = require(resolve(glueDir, 'occt-wasm.js'));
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

// 名称版 API 回归：样例的唯一 transfer root 应返回其 PRODUCT 名称，
// 并且该 root 必须能唯一映射到收集到的面与边。
let namedImport = null;
let nameMapping = null;
if (typeof kernel.importStepNamed === 'function' && typeof kernel.getShapeRootData === 'function') {
  const stepText = readFileSync(resolve(assetsDir, 'box.step.json'), 'utf8');
  namedImport = kernel.importStepNamed(stepText);
  const namedRoots = namedImport.rootNames;
  const rootName = namedRoots && namedRoots.size() > 0 ? namedRoots.get(0) : '';
  const faceIds = new Module.VectorUint32();
  const edgeIds = new Module.VectorUint32();
  let rootData = null;
  let faceList = null;
  let edgeList = null;
  try {
    faceList = kernel.getSubShapes(namedImport.shapeId, 'face');
    edgeList = kernel.getSubShapes(namedImport.shapeId, 'edge');
    const faceCount = faceList.size();
    for (let i = 0; i < faceCount; i++) faceIds.push_back(faceList.get(i));
    for (let i = 0; i < edgeList.size(); i++) edgeIds.push_back(edgeList.get(i));
    rootData = kernel.getShapeRootData(namedImport.shapeId, faceIds, edgeIds);
    nameMapping = {
      rootName,
      facesMapped: rootData.faceRoots.size(),
      edgesMapped: rootData.edgeRoots.size(),
      faceRootsValid: rootData.faceRoots.size() > 0 && Array.from({ length: rootData.faceRoots.size() }, (_, i) => rootData.faceRoots.get(i)).every((v) => v === 0),
      edgeRootsValid: rootData.edgeRoots.size() > 0 && Array.from({ length: rootData.edgeRoots.size() }, (_, i) => rootData.edgeRoots.get(i)).every((v) => v === 0),
    };
  } finally {
    if (rootData) {
      if (rootData.faceRoots && typeof rootData.faceRoots.delete === 'function') rootData.faceRoots.delete();
      if (rootData.edgeRoots && typeof rootData.edgeRoots.delete === 'function') rootData.edgeRoots.delete();
    }
    if (faceList) faceList.delete();
    if (edgeList) edgeList.delete();
    faceIds.delete();
    edgeIds.delete();
    if (namedRoots) namedRoots.delete();
  }
  checks.namedProduct = nameMapping.rootName === 'Open CASCADE STEP translator 8.0 1';
  checks.namedFacesMapped = nameMapping.faceRootsValid;
  checks.namedEdgesMapped = nameMapping.edgeRootsValid;

  // ISO 10303-21 的 X2 转义以 UTF-16BE 表示非 ASCII 名称。
  const sourceProductName = "'Open CASCADE STEP translator 8.0 1'";
  if (!stepText.includes(sourceProductName)) throw new Error('STEP name fixture anchor missing');
  const chineseStepText = stepText.replaceAll(sourceProductName, "'\\X2\\4E2D658796F64EF6\\X0\\'");
  const chineseNamed = kernel.importStepNamed(chineseStepText);
  const chineseNames = chineseNamed.rootNames;
  const chineseName = chineseNames.size() > 0 ? chineseNames.get(0) : '';
  checks.chineseProduct = chineseName === '中文零件';
  console.log('Chinese STEP X2 name:', JSON.stringify(chineseName));
  chineseNames.delete();

  const utf8StepText = stepText.replaceAll(sourceProductName, "'中文零件'");
  const utf8Named = kernel.importStepNamed(utf8StepText);
  const utf8Names = utf8Named.rootNames;
  const utf8Name = utf8Names.size() > 0 ? utf8Names.get(0) : '';
  checks.utf8ChineseProduct = utf8Name === '中文零件';
  console.log('Chinese STEP UTF-8 name:', JSON.stringify(utf8Name));
  utf8Names.delete();

  console.log('STEP names:', JSON.stringify(nameMapping));
} else {
  checks.namedApi = false;
  console.log('STEP names: named API unavailable');
}
console.log('Golden:', JSON.stringify(checks));
const pass = Object.values(checks).every(Boolean);
console.log(pass ? 'P05_NODE_TEST_PASS' : 'P05_NODE_TEST_FAIL');
if (!pass) process.exit(1);
