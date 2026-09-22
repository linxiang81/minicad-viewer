// large-step-node-test.mjs — 用真实拆分产物在 Node 侧跑大 STEP 的「阶段隔离」诊断（B/C/D/E）。
// 目的：没有真机时也能定位主要内存增长阶段，并验证修复后的显式释放协议可完成全流程。
// 说明：本脚本镜像产品 Worker 的解析算法用于诊断，不是产品代码本身。
// 用法: node tools/large-step-node-test.mjs [--file C:\path\to\model.stp] [--no-delete]
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, '..');
const EXT = resolve(ROOT, 'mvp/occt-trim/dist-split-ext');
const argv = process.argv.slice(2);
const argOf = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
const FILE = argOf('--file', 'C:/Users/linxi/Desktop/06L.stp');
const NO_DELETE = argv.includes('--no-delete');
const EDGE_POINT_BUDGET = 150000;

if (!existsSync(resolve(EXT, 'primary-ext.strip.wasm'))) redirect('LARGE_STEP_TEST_SKIP（缺少 dist-split-ext 归档产物）');
if (!existsSync(FILE)) redirect('LARGE_STEP_TEST_SKIP（样本不存在：' + FILE + '）');
function redirect(msg) { console.log(msg); process.exit(0); }

const MB = 1024 * 1024;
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
const mem = primaryInstance.exports.memory;
const heapMB = () => (mem.buffer.byteLength / MB).toFixed(1);

const buf = readFileSync(FILE);
const sha = createHash('sha256').update(buf).digest('hex');
const text = buf.toString('latin1');
console.log(`样本: ${basename(FILE)} ${buf.length} B, sha256=${sha}`);
console.log(`模式: ${NO_DELETE ? '不 delete（复现修复前泄漏）' : '显式 delete（修复后）'}`);
console.log(`初始 wasm 线性内存: ${heapMB()} MB`);

const retained = []; // NO_DELETE 模式下保留引用，模拟泄漏
let created = 0, deleted = 0, errors = [];
function release(o) {
  if (!o) return;
  if (NO_DELETE) { retained.push(o); return; }
  try { o.delete(); deleted++; } catch (e) { errors.push(String(e.message)); }
}
function drain() { if (NO_DELETE) return; for (let i = retained.length - 1; i >= 0; i--) release(retained[i]); retained.length = 0; }

let failedAt = null;
function stage(name, fn) {
  const t0 = Date.now();
  const before = heapMB();
  try {
    const r = fn();
    console.log(`  [${name}] ${Date.now() - t0}ms, heap ${before} -> ${heapMB()} MB`);
    return r;
  } catch (e) {
    console.log(`  [${name}] ${Date.now() - t0}ms FAILED @heap ${heapMB()} MB: ${e && e.message}`);
    failedAt = name;
    throw e;
  }
}

try {
  // B) 导入
  const shapeId = stage('B-import', () => kernel.importStep(text));

  // C) 测量
  const metrics = stage('C-measure', () => ({
    shapeType: kernel.getShapeType(shapeId),
    volume: kernel.getVolume(shapeId),
    area: kernel.getSurfaceArea(shapeId),
    length: kernel.getLength(shapeId),
    bbox: kernel.getBoundingBox(shapeId, false),
  }));
  console.log(`       shapeType=${metrics.shapeType} volume=${metrics.volume} area=${metrics.area} length=${metrics.length}`);

  // D) 边提取 + 采样（产品预算算法）
  const edgeInfo = stage('D-edges', () => {
    const ev = kernel.getSubShapes(shapeId, 'edge'); created++;
    const n = ev.size();
    const infos = [];
    let desired = 0;
    for (let i = 0; i < n; i++) {
      const eid = ev.get(i);
      let type = 'other', len = 0, closed = false, first = 0, last = 1;
      try { type = kernel.curveType(eid) || 'other'; } catch (e) {}
      try { len = kernel.curveLength(eid); } catch (e) {}
      try { closed = kernel.curveIsClosed(eid); } catch (e) {}
      let pr = null;
      try { pr = kernel.curveParameters(eid); created++; } catch (e) { pr = null; }
      if (pr) { try { first = pr.get(0); last = pr.get(1); } finally { release(pr); } }
      const segs = type === 'line' ? 2 : Math.min(96, Math.max(4, Math.ceil(len * 2)));
      desired += segs + 1 + (closed ? 1 : 0);
      infos.push({ eid, type, len, closed, first, last, segs });
    }
    const scale = desired > EDGE_POINT_BUDGET ? EDGE_POINT_BUDGET / desired : 1;
    let points = 0;
    for (const e of infos) { e.finalSegs = Math.max(2, Math.floor(e.segs * scale)); points += e.finalSegs + 1 + (e.closed ? 1 : 0); }
    let sampled = 0;
    for (const e of infos) {
      for (let s = 0; s <= e.finalSegs; s++) {
        const tt = e.first + (e.last - e.first) * s / e.finalSegs;
        const p = kernel.curvePointAtParam(e.eid, tt); created++;
        try { p.get(0); } finally { release(p); }
        sampled++;
      }
      if (e.closed) { const p = kernel.curvePointAtParam(e.eid, e.first); created++; try { p.get(0); } finally { release(p); } sampled++; }
    }
    release(ev);
    return { edgeCount: n, points, sampled, scale };
  });
  console.log(`       edges=${edgeInfo.edgeCount} 采样点=${edgeInfo.points}（scale=${edgeInfo.scale.toFixed(3)}）`);

  // E) 网格化 + 拷出（含超限加粗重网格化）
  const meshInfo = stage('E-tessellate', () => {
    const diagMath = Math.hypot(
      metrics.bbox.xmax - metrics.bbox.xmin,
      metrics.bbox.ymax - metrics.bbox.ymin,
      metrics.bbox.zmax - metrics.bbox.zmin) || 1;
    let useRelative = diagMath > 500;
    let deflect = 0.003;
    const MAX_TRIS = 400000;
    let remesh = 0;
    const tess = (rel, lin, ang) => {
      const m = rel ? kernel.tessellateRelative(shapeId, lin, ang) : kernel.tessellate(shapeId, lin, ang);
      created++;
      return m;
    };
    let mesh = useRelative ? tess(true, deflect, 0.5) : tess(false, 0.1, 0.5);
    while (mesh.indexCount / 3 > MAX_TRIS && remesh < 2) {
      remesh++; deflect = Math.min(0.02, deflect * 3); useRelative = true;
      release(mesh);
      mesh = tess(true, deflect, 0.6);
    }
    const stats = {
      positionCount: mesh.positionCount, normalCount: mesh.normalCount,
      indexCount: mesh.indexCount, faceGroupCount: mesh.faceGroupCount,
    };
    const b = mem.buffer;
    const positions = new Float32Array(b, mesh.getPositionsPtr(), stats.positionCount).slice();
    const normals = (stats.normalCount > 0)
      ? new Float32Array(b, mesh.getNormalsPtr(), stats.normalCount).slice()
      : new Float32Array(positions.length);
    const indices = new Uint32Array(b, mesh.getIndicesPtr(), stats.indexCount).slice();
    let faceGroups = null;
    try { const p = mesh.getFaceGroupsPtr(); if (p && stats.faceGroupCount) faceGroups = new Int32Array(b, p, stats.faceGroupCount).slice(); } catch (e) {}
    release(mesh);
    return {
      remesh, tri: indices.length / 3, verts: positions.length / 3,
      bytes: positions.byteLength + normals.byteLength + indices.byteLength + (faceGroups ? faceGroups.byteLength : 0),
    };
  });
  console.log(`       remesh=${meshInfo.remesh} 三角形=${meshInfo.tri} 顶点=${meshInfo.verts} 拷出=${(meshInfo.bytes / MB).toFixed(2)} MB`);

  stage('releaseAll', () => { kernel.releaseAll(); drain(); return true; });
  console.log(`最终 wasm 线性内存: ${heapMB()} MB`);
  console.log(`对象: created=${created} deleted=${deleted} 未释放=${created - deleted} 释放错误=${errors.length}`);
  const ok = !failedAt && (NO_DELETE || created === deleted) && errors.length === 0;
  console.log(ok ? 'LARGE_STEP_TEST_PASS' : 'LARGE_STEP_TEST_FAIL');
  process.exit(ok ? 0 : 1);
} catch (e) {
  drain();
  console.log(`失败阶段: ${failedAt}`);
  console.log(`最终 wasm 线性内存: ${heapMB()} MB`);
  console.log('LARGE_STEP_TEST_FAIL');
  process.exit(1);
}
