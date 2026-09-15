// p05-profile.mjs — 用 Node 跑「BREP 核心 workload」采集 wasm-split profile
// 前提：已被 wasm-split --instrument 插桩的模块（导出 __write_profile）
// 依据：验证计划 §4 ／ 指引 §11（profile 阶段【不执行 STEP import】，使 BREP 进 primary、STEP 进 secondary）
//
// 用法: node p05-profile.mjs --dist <插桩版 dist 目录> --assets <测试件目录> --out profile.data
import { readFileSync, writeFileSync, mkdirSync, copyFileSync } from 'node:fs';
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
const distDir = resolve(here, argOf('--dist', '../occt-trim/dist-inst'));
const assetsDir = resolve(here, argOf('--assets', '../miniprogram/assets'));
const outFile = resolve(here, argOf('--out', '../occt-trim/profile.data'));

// ── 载入插桩模块 ──
// 用 instantiateWasm 钩子自行捕获 instance：__write_profile 不在 EXPORTED_FUNCTIONS 中，
// 不经 glue 暴露，但它是 wasm 的导出，可从 instance.exports 直接取。
// 注意：必须使用与插桩模块【同源】的 glue（-g 构建的 glue 用 "env" 命名空间；-Oz 的用 "a"）。
const gluePath = resolve(distDir, 'occt-wasm.js');
const wasmPath = resolve(distDir, 'occt-wasm.wasm');
const wasmBytes = readFileSync(wasmPath);
const src = readFileSync(gluePath, 'utf8');
let capturedExports = null;
const hook = (imports, successCallback) => {
  WebAssembly.instantiate(wasmBytes, imports).then((res) => {
    capturedExports = res.instance.exports;
    successCallback(res.instance, res.module);
  }).catch((e) => {
    console.error('[profile] instantiate failed:', e && e.message);
    throw e;
  });
  return {};
};
let factory;
if (/export\s+default/.test(src)) {
  const mod = await import(pathToFileURL(gluePath).href);
  factory = mod.default || mod.createOcctWasm || mod;
} else {
  factory = require(gluePath);
}
const Module = await factory({ instantiateWasm: hook });
console.log('插桩模块已实例化（已捕获 wasm exports）');

const kernel = new Module.OcctKernel();

// ── BREP 核心 workload（不含 STEP import；尽量覆盖产品会用到的 facade 全表面）──
const files = ['box.brep', 'cylinder.brep', 'filletbox.brep', 'compound.brep'];
// 逐项 try/catch：个别签名不符不应中断整体采集
const tryCall = (fn, label) => { try { return fn(); } catch (e) { /* 记录但不中断 */ } };

for (const f of files) {
  const data = readFileSync(resolve(assetsDir, f + '.json'), 'utf8');
  const id = kernel.fromBREP(data);
  const v = kernel.getVolume(id);
  const a = kernel.getSurfaceArea(id);
  const L = kernel.getLength(id);
  const bb = kernel.getBoundingBox(id, false);
  const edges = kernel.getSubShapes(id, 'edge');
  for (let i = 0; i < edges.size(); i++) {
    const e = edges.get(i);
    kernel.curveLength(e);
    tryCall(() => kernel.curveType(e), 'curveType');
    tryCall(() => kernel.curveParameters(e), 'curveParameters');
    tryCall(() => kernel.curveIsClosed(e), 'curveIsClosed');
    tryCall(() => kernel.curvePointAtParam(e, 0.5), 'curvePointAtParam');
  }
  // 面/线/顶点/壳/体 拓扑遍历 + 各谓词
  for (const st of ['face', 'wire', 'vertex', 'shell', 'solid']) {
    tryCall(() => kernel.getSubShapes(id, st).size(), 'getSubShapes:' + st);
  }
  tryCall(() => kernel.subShapeCount(id), 'subShapeCount');
  tryCall(() => kernel.subShapeHashes(id), 'subShapeHashes');
  tryCall(() => kernel.shapeOrientation(id), 'shapeOrientation');
  tryCall(() => kernel.hashCode(id), 'hashCode');
  tryCall(() => kernel.isNull(id), 'isNull');
  tryCall(() => kernel.isSame(id, id), 'isSame');
  tryCall(() => kernel.isEqual(id, id), 'isEqual');
  tryCall(() => kernel.getShapeType(id), 'getShapeType');
  tryCall(() => kernel.iterShapes(id), 'iterShapes');
  tryCall(() => kernel.edgeToFaceMap(id), 'edgeToFaceMap');
  tryCall(() => kernel.adjacentFaces(id), 'adjacentFaces');
  tryCall(() => kernel.sharedEdges(id), 'sharedEdges');
  tryCall(() => kernel.downcast(id, 'solid'), 'downcast');
  // 测量族
  tryCall(() => kernel.getCenterOfMass(id), 'getCenterOfMass');
  tryCall(() => kernel.getInertia(id), 'getInertia');
  tryCall(() => kernel.getLinearCenterOfMass(id), 'getLinearCenterOfMass');
  tryCall(() => kernel.getSurfaceCenterOfMass(id), 'getSurfaceCenterOfMass');
  tryCall(() => kernel.containsPoint(id, 1, 1, 1), 'containsPoint');
  tryCall(() => kernel.surfaceType(id), 'surfaceType');
  tryCall(() => kernel.vertexPosition(kernel.getSubShapes(id, 'vertex').get(0)), 'vertexPosition');
  tryCall(() => kernel.distanceBetween(id, id), 'distanceBetween');
  // 网格化族
  tryCall(() => kernel.hasTriangulation(id), 'hasTriangulation');
  tryCall(() => kernel.meshShape(id, 0.2, 0.6), 'meshShape');
  tryCall(() => kernel.tessellateRelative(id, 0.2, 0.6), 'tessellateRelative');
  tryCall(() => kernel.meshBatch, 'meshBatch:ref');
  // 基础设施
  tryCall(() => kernel.checkpoint(), 'checkpoint');
  tryCall(() => kernel.getShapeCount(), 'getShapeCount');
  tryCall(() => kernel.allocBytes(64), 'allocBytes');
  const mesh = kernel.tessellate(id, 0.1, 0.5);
  console.log(f, 'vol=' + v.toFixed(3), 'area=' + a.toFixed(3), 'len=' + L.toFixed(3),
    'edges=' + edges.size(), 'tris=' + mesh.indexCount / 3);
  tryCall(() => kernel.releaseSince(0), 'releaseSince');
  kernel.releaseAll();
  tryCall(() => kernel.makeNullShape(), 'makeNullShape');
}
// 异常路径（帮助 split 将 EH/错误链保留在 primary）
try { kernel.fromBREP('not a brep'); } catch (e) { /* expected */ }
try { kernel.getVolume(999999); } catch (e) { /* expected */ }
console.log('BREP workload 完成（含 facade 全面覆盖）');

// ── 取 profile ──
// 实际签名：__write_profile(addr, size) -> i32（embedder 指定写入地址）
const ex = capturedExports || {};
const wp = ex.__write_profile
  || Module.__write_profile
  || (Module.asm && Module.asm.__write_profile)
  || (Module.wasmExports && Module.wasmExports.__write_profile);
if (typeof wp !== 'function') {
  console.error('未找到 __write_profile 导出（模块是否已 --instrument？）');
  console.error('captured exports 样例:', Object.keys(ex).filter((k) => k.indexOf('profile') >= 0).join(',') || '(无 profile 相关)');
  console.error('captured exports 数量:', Object.keys(ex).length);
  process.exit(2);
}

const mem = (Module.HEAPU32 && new Uint8Array(Module.HEAPU32.buffer))
  || (Module.HEAP32 && new Uint8Array(Module.HEAP32.buffer))
  || (Module.HEAPU8)
  || (ex.memory && new Uint8Array(ex.memory.buffer));
if (!mem) {
  console.error('无法访问线性内存。可用键:', Object.keys(Module).filter((k) => k.indexOf('HEAP') >= 0).join(','),
    '| wasm exports 含 memory:', !!(ex.memory && ex.memory.buffer));
  process.exit(3);
}

// workload 已结束 → 写到内存尾部，覆盖无害（取完即退出）
const SIZE = 1 << 20; // 1MB 足够容纳 1 字节/函数
const addr = mem.length - SIZE;
const ret = wp(addr, SIZE);
console.log('__write_profile(addr=' + addr + ', size=' + SIZE + ') 返回:', ret);

const len = (typeof ret === 'number' && ret > 0) ? ret : SIZE;
const profile = Buffer.from(mem.subarray(addr, addr + len));
let ones = 0;
for (const b of profile) if (b === 1) ones++;
console.log('profile 长度=' + profile.length + '，已执行标记数=' + ones);
mkdirSync(dirname(outFile), { recursive: true });
writeFileSync(outFile, profile);
console.log('已写出 profile →', outFile);
console.log('P05_PROFILE_DONE');
