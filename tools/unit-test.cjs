// unit-test.cjs — 纯逻辑单测（无需 DevTools）：STL 解析、格式识别、store。
// 用法: node tools/unit-test.cjs
const path = require('path');
const ROOT = path.resolve(__dirname, '..', 'miniprogram');

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  PASS ' + name); }
  else { fail++; console.log('  FAIL ' + name + (extra ? ' :: ' + extra : '')); }
}
function approx(a, b, eps) { return Math.abs(a - b) <= (eps || 1e-6); }

// ── STL ──
const { parseSTL } = require(path.join(ROOT, 'core/stl-parser.js'));

function makeBox() {
  const X = 10, Y = 20, Z = 30;
  const v = [[0, 0, 0], [X, 0, 0], [X, Y, 0], [0, Y, 0], [0, 0, Z], [X, 0, Z], [X, Y, Z], [0, Y, Z]];
  const f = [[0, 1, 2], [0, 2, 3], [4, 6, 5], [4, 7, 6], [0, 4, 5], [0, 5, 1], [1, 5, 6], [1, 6, 2], [2, 6, 7], [2, 7, 3], [3, 7, 4], [3, 4, 0]];
  return f.map((t) => t.map((i) => v[i]));
}
function triNormal(a, b, c) {
  const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], w = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
  const n = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]];
  const l = Math.hypot(n[0], n[1], n[2]) || 1;
  return n.map((x) => x / l);
}
function binarySTL(tris) {
  const buf = new ArrayBuffer(84 + tris.length * 50);
  const dv = new DataView(buf);
  dv.setUint32(80, tris.length, true);
  let off = 84;
  for (const [a, b, c] of tris) {
    const n = triNormal(a, b, c);
    [n[0], n[1], n[2]].forEach((x) => { dv.setFloat32(off, x, true); off += 4; });
    [a, b, c].forEach((p) => p.forEach((x) => { dv.setFloat32(off, x, true); off += 4; }));
    dv.setUint16(off, 0, true); off += 2;
  }
  return buf;
}
function asciiSTL(tris) {
  let s = 'solid box\n';
  for (const [a, b, c] of tris) {
    const n = triNormal(a, b, c);
    s += '  facet normal ' + n.join(' ') + '\n    outer loop\n';
    [a, b, c].forEach((p) => { s += '      vertex ' + p.join(' ') + '\n'; });
    s += '    endloop\n  endfacet\n';
  }
  return s + 'endsolid box\n';
}

const box = makeBox();
{
  const r = parseSTL(binarySTL(box));
  ok('binary STL 三角面数=12', r.indices.length / 3 === 12, 'got ' + r.indices.length / 3);
  ok('binary STL 顶点数=36', r.positions.length / 3 === 36, 'got ' + r.positions.length / 3);
  ok('binary STL bbox', approx(r.bbox.min[0], 0) && approx(r.bbox.min[1], 0) && approx(r.bbox.min[2], 0)
    && approx(r.bbox.max[0], 10) && approx(r.bbox.max[1], 20) && approx(r.bbox.max[2], 30), JSON.stringify(r.bbox));
  ok('binary STL 法线已归一', approx(Math.hypot(r.normals[0], r.normals[1], r.normals[2]), 1, 1e-5));
}
{
  const enc = new TextEncoder().encode(asciiSTL(box));
  const r = parseSTL(enc.buffer.slice(enc.byteOffset, enc.byteOffset + enc.byteLength));
  ok('ASCII STL 三角面数=12', r.indices.length / 3 === 12, 'got ' + r.indices.length / 3);
  ok('ASCII STL bbox', approx(r.bbox.max[0], 10) && approx(r.bbox.max[1], 20) && approx(r.bbox.max[2], 30), JSON.stringify(r.bbox));
}

// ── 格式识别 / 不支持提示 ──
const { detectFormat } = require(path.join(ROOT, 'core/file-intake.js'));
ok('detectFormat .step', detectFormat('a.step') === 'step');
ok('detectFormat .stp', detectFormat('a.STP') === 'step');
ok('detectFormat .stl', detectFormat('a.stl') === 'stl');
ok('detectFormat .brep', detectFormat('a.brep') === 'brep');
ok('detectFormat 未知', detectFormat('a.dwg') === null);
const { unsupportedFormat, translate, classify } = require(path.join(ROOT, 'core/errors.js'));
ok('DWG 提示含 DXF/STEP', /DXF/.test(unsupportedFormat('x.dwg')) && /STEP/.test(unsupportedFormat('x.dwg')));
ok('IGES 提示含 STEP', /STEP/.test(unsupportedFormat('x.igs')));
ok('translate STEP 失败', translate('StepFile reader error: bad').zh.indexOf('STEP') >= 0);
ok('translate OOM', /内存/.test(translate('out of memory').zh));
ok('translate 未知兜底', translate('weird thing').zh.indexOf('出错') >= 0);

// 错误分类：内存越界不得误报为 OOM（P0）
ok('classify OOM', classify('out of memory').category === 'oom');
ok('classify wasm 越界不是 OOM', classify('RuntimeError: memory access out of bounds').category === 'wasm_bounds');
ok('wasm 越界中文不含内存不足', translate('memory access out of bounds').zh.indexOf('内存不足') < 0,
  translate('memory access out of bounds').zh);
ok('classify 超时', classify('读取文件超时：x').category === 'timeout');
ok('classify 用户取消', classify('任务已取消').category === 'cancelled');
ok('classify 缺失导入', classify('missing import function').category === 'missing_import');
ok('classify 网格化失败', classify('tessellate: meshing failed').category === 'tessellate');

// ── diag：阶段/对象计数/去重副本 ──
// core/diag.js（主线程）与 workers/lib/diag.js（Worker）因 require 隔离而有意重复，
// 用正文比对防止两边漂移。
{
  const fs = require('fs');
  const coreSrc = fs.readFileSync(path.join(ROOT, 'core/diag.js'), 'utf8');
  const workerSrc = fs.readFileSync(path.join(ROOT, 'workers/lib/diag.js'), 'utf8');
  const bodyOf = (s) => s.slice(s.indexOf('const MAX_STAGES'));
  ok('core/worker diag 实现保持同步', bodyOf(coreSrc) === bodyOf(workerSrc));
}
const { createDiag, markRunStart, readUnfinishedRun } = require(path.join(ROOT, 'core/diag.js'));
{
  const d = createDiag({ scope: 'worker', runId: 't1' });
  const st = d.beginStage('parse');
  d.track('embind'); d.track('embind');
  d.untrack('embind');
  st.end('ok');
  d.setMemory('wasm', { byteLength: 1234 });
  d.fail('oom', 'out of memory', 'parse');
  const j = d.toJSON();
  ok('diag 阶段记录', j.stages.length === 1 && j.stages[0].name === 'parse' && j.stages[0].status === 'ok');
  ok('diag 对象存活计数', j.objects.live.embind === 1, j.objects);
  ok('diag 对象峰值计数', j.objects.peak.embind === 2, j.objects);
  ok('diag wasm 内存记录', j.memory && j.memory.bytes === 1234, j.memory);
  ok('diag 故障分类记录', j.failure && j.failure.category === 'oom' && j.failure.stage === 'parse', j.failure);
  ok('diag 不因 wx 缺失抛错', j.device === null);
  d.untrack('embind');
  ok('diag 释放后归零', d.toJSON().objects.live.embind === 0);

  const a = new Float32Array(4);
  const b = new Float32Array(a.buffer);
  const c = new Float32Array(8);
  const u = d.uniqueBuffers([{ arr: a }, { arr: b }, { arr: c }]);
  ok('diag 共享 ArrayBuffer 去重', u.uniqueBuffers === 2 && u.bytes === (a.buffer.byteLength + c.buffer.byteLength), u);

  markRunStart({ name: 'x' });
  ok('无 wx 时退出标记安全', readUnfinishedRun() === null);
}

// ── diag 持久化轨迹 + 设备信息（plan-IOS A3）──
{
  const store = new Map();
  global.wx = {
    getStorageSync: (k) => (store.has(k) ? store.get(k) : ''),
    setStorageSync: (k, v) => { store.set(k, v); },
    removeStorageSync: (k) => { store.delete(k); },
    getDeviceInfo: () => ({ model: 'iPhone 13 mini', system: 'iOS 17.0', platform: 'ios', benchmarkLevel: 50, memorySize: 4096 }),
    getAppBaseInfo: () => ({ version: '8.0.49', SDKVersion: '2.27.3' }),
    getAccountInfoSync: () => ({ miniProgram: { envVersion: 'develop' } }),
  };
  const diag2 = require(path.join(ROOT, 'core/diag.js'));
  diag2.clearTrail();
  ok('trail 初始为空', diag2.readTrail().length === 0);
  for (let i = 0; i < 80; i++) diag2.persistTrail({ kind: 'stage', stage: 's' + i, phase: 'enter' });
  const trail = diag2.readTrail();
  ok('trail 有界（≤64）', trail.length === 64, trail.length);
  ok('trail 保留最新条目', trail[trail.length - 1].stage === 's79' && trail[0].stage === 's16');
  diag2.persistWarning(3);
  const dev = diag2.createDiag({ scope: 'main' }).toJSON().device;
  ok('safeDevice 使用设备/应用专用接口', !!dev && dev.model === 'iPhone 13 mini' && dev.wechat === '8.0.49' && dev.env === 'develop', dev);
  const lastTrail = diag2.readTrail();
  ok('告警进入 trail 且 device.memoryWarnings 可见',
    lastTrail[lastTrail.length - 1].kind === 'warning' && lastTrail[lastTrail.length - 1].level === 3
    && dev.memoryWarnings.length === 1);
  diag2.persistTrail({ kind: 'error', message: 'x'.repeat(500) });
  ok('trail 长消息截断', diag2.readTrail().slice(-1)[0].message.length === 200);
  diag2.clearTrail();
  ok('clearTrail 清空', diag2.readTrail().length === 0);
  delete global.wx;
}

// ── store ──
const { createStore } = require(path.join(ROOT, 'core/store.js'));
{
  const s = createStore({ a: 1 });
  let seen = null;
  s.subscribe((st) => { seen = st.a; });
  s.set({ a: 2 });
  ok('store set + notify', seen === 2);
  s.set((st) => ({ a: st.a + 1 }));
  ok('store 函数式更新', s.get().a === 3);
}

// ── DXF / glTF ──
const samples = require(path.join(ROOT, 'assets/samples.js'));
const { parseDXF } = require(path.join(ROOT, 'core/dxf-parser.js'));
const { parseGLTF } = require(path.join(ROOT, 'core/gltf-parser.js'));

{
  const enc = new TextEncoder().encode(samples['plan.dxf'].text);
  const r = parseDXF(enc.buffer.slice(enc.byteOffset, enc.byteOffset + enc.byteLength));
  ok('DXF 实体数=4', r.entities.length === 4, 'got ' + r.entities.length);
  ok('DXF 含 LINE/CIRCLE/ARC/LWPOLYLINE',
    ['LINE', 'CIRCLE', 'ARC', 'LWPOLYLINE'].every((t) => r.entities.some((e) => e.type === t)),
    JSON.stringify(r.entities.map((e) => e.type)));
  ok('DXF 段数>0', r.segments.length > 0, 'segs=' + r.segments.length / 6);
  ok('DXF bbox 合理', r.bbox.min[0] <= -40 && r.bbox.max[0] >= 100 && r.bbox.min[1] <= -40 && r.bbox.max[1] >= 80,
    JSON.stringify(r.bbox));
  ok('DXF 图层', r.layers.indexOf('OUTLINE') >= 0, JSON.stringify(r.layers));
}

function gltfCheck(tag, buffer) {
  const r = parseGLTF(buffer, tag);
  ok(tag + ' 三角面=12', r.measures.triangleCount === 12, 'got ' + r.measures.triangleCount);
  ok(tag + ' 顶点=8', r.measures.positionCount === 8, 'got ' + r.measures.positionCount);
  ok(tag + ' bbox', approx(r.bbox.min[0], 0) && approx(r.bbox.max[0], 10) && approx(r.bbox.max[1], 20) && approx(r.bbox.max[2], 30),
    JSON.stringify(r.bbox));
}
{
  const enc = new TextEncoder().encode(samples['box.gltf'].text);
  gltfCheck('gltf', enc.buffer.slice(enc.byteOffset, enc.byteOffset + enc.byteLength));
  const glb = Buffer.from(samples['box.glb'].b64, 'base64');
  gltfCheck('glb', glb.buffer.slice(glb.byteOffset, glb.byteOffset + glb.byteLength));
}

console.log(`\nUNIT ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
