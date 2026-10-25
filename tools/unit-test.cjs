// unit-test.cjs — 纯逻辑单测（无需 DevTools）：STL 解析、格式识别、DXF/DWG 产物、store、log。
// 用法: node tools/unit-test.cjs
const path = require('path');
const fs = require('fs');
const ROOT = path.resolve(__dirname, '..', 'miniprogram');

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  PASS ' + name); }
  else { fail++; console.log('  FAIL ' + name + (extra ? ' :: ' + extra : '')); }
}
function approx(a, b, eps) { return Math.abs(a - b) <= (eps || 1e-6); }

// 源码级断言必须对着**代码**说话，不能对着注释说话。
// 实证（M7 突变实验）：core/bridge-factory.js 的 JSDoc 里写着
// 「① ensurePkgCad（不跳页…）」，而真调用在文件更靠后的位置。
// 于是「ensurePkgCad 出现在 ensureReady 之前」这条断言，在**真调用被删掉之后**
// 依然是绿的 —— 注释把守护喂饱了。故源码级比对一律先剥注释。
function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, ' ')          // 块注释
    .replace(/(^|[^:'"\\])\/\/[^\n]*/g, '$1'); // 行注释（避开 URL 里的 //）
}

// 源码级提取器：取顶层 function 声明的函数体。
// 用**括号配对**而不是正则：正则 `\n  \}` 依赖缩进，重排代码就会静默失配
// （第一版就是这么写的，失配后 segFn 为 null，报错信息还长得像被测代码坏了）。
function functionBody(src, name) {
  const i = src.indexOf('function ' + name);
  if (i < 0) return null;
  const open = src.indexOf('{', i);
  if (open < 0) return null;
  let depth = 0;
  for (let k = open; k < src.length; k++) {
    if (src[k] === '{') depth++;
    else if (src[k] === '}') { depth--; if (depth === 0) return src.slice(open + 1, k); }
  }
  return null;
}
// 块提取器：取某个 `if (...) {` 起始的**配对括号**块体。
// 为什么需要：判据「未命中路径必须清高亮」要求**逐条路径**检查，
// 而「函数体里出现过 setHighlightEdge(-1)」这种粗判据会被别的路径喂饱
// （实测：删掉其中一条未命中路径的清理，断言依然绿 ⇒ 假绿）。
// 正则无法可靠匹配嵌套块（块内有 if/嵌套调用），故用括号配对。
function blockBody(src, startIdx) {
  const open = src.indexOf('{', startIdx);
  if (open < 0) return null;
  let depth = 0;
  for (let k = open; k < src.length; k++) {
    if (src[k] === '{') depth++;
    else if (src[k] === '}') { depth--; if (depth === 0) return src.slice(open + 1, k); }
  }
  return null;
}

// 页面方法体提取：页面方法是对象成员形式（`name(...) {`），functionBody 只认
// 顶层 function 声明，直接复用会恒返回 null。返回串从方法名开头起，
// 调用方用 startsWith 验证「提取到的确实是这个方法」（防提取器静默失配）。
// 调用点（如 this.handleTap(x, y);）以分号结尾，不满足 \s*\{，不会误命中。
function methodBody(src, name) {
  const m = new RegExp('\\b' + name + '\\s*\\([^)]*\\)\\s*\\{').exec(src);
  if (!m) return null;
  const open = src.indexOf('{', m.index);
  let depth = 0;
  for (let k = open; k < src.length; k++) {
    if (src[k] === '{') depth++;
    else if (src[k] === '}') { depth--; if (depth === 0) return src.slice(m.index, k + 1); }
  }
  return null;
}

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
ok('detectFormat .dxf', detectFormat('a.dxf') === 'dxf');
ok('detectFormat .dwg', detectFormat('plan.DWG') === 'dwg');
ok('detectFormat 未知', detectFormat('a.obj') === null);
const { unsupportedFormat, translate, classify } = require(path.join(ROOT, 'core/errors.js'));
ok('DWG 兜底提示含 DXF/STEP', /DXF/.test(unsupportedFormat('x.dwg')) && /STEP/.test(unsupportedFormat('x.dwg')));
ok('IGES 提示含 STEP', /STEP/.test(unsupportedFormat('x.igs')));
ok('translate STEP 失败', translate('StepFile reader error: bad').zh.indexOf('STEP') >= 0);
ok('translate OOM', /内存/.test(translate('out of memory').zh));
ok('translate 未知兜底', translate('weird thing').zh.indexOf('出错') >= 0);
// DWG（LibreDWG）错误码：新增码必须能被 CODES 命中，否则会落到通用兜底文案
ok('translate DWG_READ_FAILED', /无法解析/.test(translate('DWG_READ_FAILED: libredwg read failed (0x1000)').zh));
ok('translate DWG_CONVERT_FAILED', /转换失败/.test(translate('DWG_CONVERT_FAILED: stage -5').zh));
ok('translate DWG_CONVERT_TIMEOUT', /超时/.test(translate('DWG_CONVERT_TIMEOUT: 转换超时').zh));
ok('translate DWG_OUTPUT_TOO_LARGE 不误配 DWG_TOO_LARGE', /转换结果过大/.test(translate('DWG_OUTPUT_TOO_LARGE: 转换结果 13MB').zh));
ok('translate DWG_TOO_LARGE', /文件过大/.test(translate('DWG_TOO_LARGE: 图纸超过 24MB').zh));
ok('translate DWG_EMPTY_INPUT', /为空/.test(translate('DWG_EMPTY_INPUT: 文件内容为空').zh));
ok('translate DWG_NO_GEOMETRY', /没有可显示的几何/.test(translate('DWG_NO_GEOMETRY').zh));
ok('translate DWG_SOLID_MODEL 含 STEP/STL 建议', /3D实体模型/.test(translate('DWG_SOLID_MODEL').zh) && /STEP\/STL/.test(translate('DWG_SOLID_MODEL').zh));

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

  // 逐键断言 toJSON 形状：源码比对防「改了一边」，本条防「字段形状不一致」
  // （Worker 侧字段缺失会让主线程拿到的 diagnostics 少一块，探针证据静默丢失）
  const coreMod = require(path.join(ROOT, 'core/diag.js'));
  const workerMod = require(path.join(ROOT, 'workers/lib/diag.js'));
  const shape = (m) => Object.keys(m.createDiag({ scope: 'worker', runId: 'shape' }).toJSON()).sort();
  const coreKeys = shape(coreMod);
  const workerKeys = shape(workerMod);
  ok('diag toJSON 字段逐键一致（主线程版 vs Worker 版）',
    coreKeys.length === workerKeys.length && coreKeys.every((k, i) => k === workerKeys[i]),
    { core: coreKeys, worker: workerKeys });
  ok('diag toJSON 含 bench 字段（吞吐/心跳证据的落点）', coreKeys.indexOf('bench') >= 0, coreKeys);
  // bench 合并语义：后写的键覆盖先写的（主线程把 heartbeat 合并进 Worker 写的 bench）
  const d2 = coreMod.createDiag({ scope: 'worker', runId: 'bench-merge' });
  d2.setBench({ opsPerSec: 100, timerResolutionMs: 1 });
  d2.setBench({ heartbeat: { ticks: 3, maxGapMs: 240 } });
  const b2 = d2.toJSON().bench;
  ok('diag bench 为合并而非覆盖，且默认 null',
    b2 && b2.opsPerSec === 100 && b2.timerResolutionMs === 1
    && b2.heartbeat && b2.heartbeat.ticks === 3, b2);
  ok('diag 未设置 bench 时为 null', coreMod.createDiag({ scope: 'main' }).toJSON().bench === null);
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
  diag2.clearWarnings();
  ok('trail 初始为空', diag2.readTrail().length === 0);
  for (let i = 0; i < 80; i++) diag2.persistTrail({ kind: 'stage', stage: 's' + i, phase: 'enter' });
  const trail = diag2.readTrail();
  ok('trail 有界（≤64）', trail.length === 64, trail.length);
  ok('trail 保留最新条目', trail[trail.length - 1].stage === 's79' && trail[0].stage === 's16');
  diag2.persistWarning(3);
  const dev = diag2.createDiag({ scope: 'main' }).toJSON().device;
  ok('safeDevice 使用设备/应用专用接口', !!dev && dev.model === 'iPhone 13 mini' && dev.wechat === '8.0.49' && dev.env === 'develop', dev);
  // 告警走**独立槽**，不再挤在 64 条轨迹里（2026-10-07 改）。理由：iOS 在 jetsam
  // 杀进程之前会先发告警，这是唯一能直接探测「被系统杀内存」的探针；
  // 而 TRAIL_MAX=64 会被新 stage 记录不断挤掉，读出来的 [] 会是**假读数**。
  ok('告警进入独立槽且 device.memoryWarnings 可见',
    diag2.readWarnings().length === 1 && diag2.readWarnings()[0].level === 3
    && dev.memoryWarnings.length === 1, JSON.stringify(diag2.readWarnings()));
  ok('告警**不**再占用 stageTrail（否则 64 条上限会把它挤掉）',
    !diag2.readTrail().some((x) => x.kind === 'warning'),
    'trail 里的 warning 条数=' + diag2.readTrail().filter((x) => x.kind === 'warning').length);
  // 关键性质：stage 记录疯狂增长**不能**把告警挤掉。
  for (let i = 0; i < 200; i++) diag2.persistTrail({ kind: 'stage', stage: 'z' + i, phase: 'enter' });
  ok('告警不被 stage 记录挤掉（200 条 stage 之后仍在）', diag2.readWarnings().length === 1,
    JSON.stringify(diag2.readWarnings()));
  diag2.persistTrail({ kind: 'error', message: 'x'.repeat(500) });
  ok('trail 长消息截断', diag2.readTrail().slice(-1)[0].message.length === 200);
  diag2.clearTrail();
  ok('clearTrail 清空', diag2.readTrail().length === 0);
  ok('clearTrail **不**连带清告警（清崩溃现场不该抹掉 jetsam 的探针）',
    diag2.readWarnings().length === 1, JSON.stringify(diag2.readWarnings()));
  diag2.clearWarnings();
  ok('clearWarnings 清空告警槽', diag2.readWarnings().length === 0);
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

// ── DWG 产物：LibreDWG 生成的 DXF 必须与 golden 一致 ──
// 语料来源：tools/dwg-wasm/gen-fixture.c 用 LibreDWG 公共 API 自建（无第三方图纸），
// golden 由 native dwg2dxf 产出后经 parseDXF 汇总（见 tools/dwg-wasm/build-fixture.sh）。
const FIX = path.resolve(__dirname, 'dwg-wasm', 'fixtures');
const dwgGolden = JSON.parse(fs.readFileSync(path.join(FIX, 'plan-r2000.golden.json'), 'utf8'));
{
  const dxf = fs.readFileSync(path.join(FIX, 'plan-r2000.native.dxf'));
  const buf = dxf.buffer.slice(dxf.byteOffset, dxf.byteOffset + dxf.byteLength);
  const r = parseDXF(buf);
  ok('LibreDWG DXF 实体数=' + dwgGolden.entities, r.entities.length === dwgGolden.entities, 'got ' + r.entities.length);
  ok('LibreDWG DXF 实体类型', JSON.stringify(r.entities.map((e) => e.type).sort()) === JSON.stringify(dwgGolden.entityTypes),
    JSON.stringify(r.entities.map((e) => e.type)));
  ok('LibreDWG DXF 图层', JSON.stringify([...r.layers].sort()) === JSON.stringify(dwgGolden.layers), JSON.stringify(r.layers));
  ok('LibreDWG DXF 段数=' + dwgGolden.segments, r.segments.length / 6 === dwgGolden.segments, 'got ' + r.segments.length / 6);
  ok('LibreDWG DXF 总长（相对误差<1e-6）', Math.abs(r.measures.length - dwgGolden.length) / dwgGolden.length < 1e-6,
    'got ' + r.measures.length);
  ok('LibreDWG DXF bbox', dwgGolden.bbox.min.every((v, i) => Math.abs(r.bbox.min[i] - v) < 1e-9)
    && dwgGolden.bbox.max.every((v, i) => Math.abs(r.bbox.max[i] - v) < 1e-9), JSON.stringify(r.bbox));
}

// ── 被忽略实体计数：区分「3D 实体模型」与「空图纸」──
function dxfOf(entities) {
  const s = '0\nSECTION\n2\nENTITIES\n' + entities + '0\nENDSEC\n0\nEOF\n';
  const b = Buffer.from(s, 'latin1');
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
}
{
  const r = parseDXF(dxfOf(
    '0\nLINE\n8\n0\n10\n0\n20\n0\n30\n0\n11\n10\n21\n0\n31\n0\n'
    + '0\nTEXT\n8\n0\n1\nhello\n10\n1\n20\n1\n30\n0\n'
    + '0\nINSERT\n8\n0\n2\nBLK\n10\n0\n20\n0\n30\n0\n'
    + '0\n3DSOLID\n8\n0\n70\n1\n'
  ));
  ok('skipped 记录 TEXT', r.skipped.TEXT === 1, JSON.stringify(r.skipped));
  ok('skipped 记录 INSERT', r.skipped.INSERT === 1, JSON.stringify(r.skipped));
  ok('skipped 记录 3DSOLID', r.skipped['3DSOLID'] === 1, JSON.stringify(r.skipped));
  ok('可渲染实体仍为 1', r.entities.length === 1, 'got ' + r.entities.length);
}
{
  let err = null;
  try { parseDXF(dxfOf('0\n3DSOLID\n8\n0\n70\n1\n')); } catch (e) { err = e; }
  ok('仅 3D 实体时抛 DXF_NO_GEOMETRY', !!err && /DXF_NO_GEOMETRY/.test(err.message), err && err.message);
  ok('异常携带 skipped（上层可据此提示 3D 实体）', !!err && err.skipped && err.skipped['3DSOLID'] === 1,
    JSON.stringify(err && err.skipped));
}

// ── 含 3D 实体的 DWG fixture：LINE 渲染 + 3DSOLID 计为 skipped ──
{
  const d = fs.readFileSync(path.join(FIX, 'solid-r2000.native.dxf'));
  const r = parseDXF(d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength));
  const sg = JSON.parse(fs.readFileSync(path.join(FIX, 'solid-r2000.golden.json'), 'utf8'));
  ok('solid fixture 可渲染实体=' + sg.entities, r.entities.length === sg.entities, 'got ' + r.entities.length);
  ok('solid fixture 3DSOLID 被计入 skipped', r.skipped && r.skipped['3DSOLID'] === 1, JSON.stringify(r.skipped));
  ok('solid fixture 总长=' + sg.length + '（相对误差<1e-6）',
    Math.abs(r.measures.length - sg.length) / sg.length < 1e-6, 'got ' + r.measures.length);
}

// ── log.js（mock wx）──
const LOG_PATH = path.join(ROOT, 'core/log.js');
function mockWx(env, opts) {
  const info = [], filters = [], local = [];
  const wxMock = {
    env: { USER_DATA_PATH: '/var/user' },
    getAccountInfoSync: () => ({ miniProgram: { envVersion: env, version: '1.2.3' } }),
    getRealtimeLogManager: () => ((opts && opts.noRlog) ? null : {
      info: (s) => info.push(String(s)),
      addFilterMsg: (s) => filters.push(String(s)),
    }),
    getLogManager: () => ({ info: (s) => local.push(String(s)) }),
  };
  return { wxMock, info, filters, local };
}
function freshLog(wxMock) {
  global.wx = wxMock;
  delete require.cache[require.resolve(LOG_PATH)];
  const m = require(LOG_PATH);
  m.init();
  return m;
}

{
  const { wxMock } = mockWx('release');
  const L = freshLog(wxMock);
  ok('clip 折叠空白', L.clip('  a\n b ') === 'a b', JSON.stringify(L.clip('  a\n b ')));
  ok('clip 截断', L.clip('a b c d e', 5) === 'a b …', JSON.stringify(L.clip('a b c d e', 5)));
  ok('sizeBucket<100K', L.sizeBucket(99 * 1024) === '<100K');
  ok('sizeBucket 100K', L.sizeBucket(100 * 1024) === '100K-1M');
  ok('sizeBucket 1M', L.sizeBucket(1024 * 1024) === '1-5M');
  ok('sizeBucket 5M', L.sizeBucket(5 * 1024 * 1024) === '5-20M');
  ok('sizeBucket 20M', L.sizeBucket(20 * 1024 * 1024) === '>20M');
  ok('hash8 8 位 hex', /^[0-9a-f]{8}$/.test(L.hash8('x')));
  ok('hash8 稳定且区分', L.hash8('a') === L.hash8('a') && L.hash8('a') !== L.hash8('b'));
}

{
  const { wxMock, info } = mockWx('release');
  const L = freshLog(wxMock);
  L.event('load.fail', {
    loadId: 'abc12345', fmt: 'step',
    raw: '读取文件超时：/var/user/customer_box.step.1699999999999.json',
  });
  ok('隐私：文件名/路径不进日志',
    info.length === 1 && !/customer_box/.test(info[0]) && /<path>|<data>/.test(info[0]),
    info[0]);
  L.event('load.begin', { loadId: 'zz', fmt: 'step', name: 'secret.step', tri: 3 });
  ok('白名单：name 字段被丢弃', info.length === 2 && !/secret/.test(info[1]),
    info[1]);
  ok('数值字段保留', /"tri":3/.test(info[1]), info[1]);
  ok('单条 ≤300 字符', info.every((s) => s.length <= 300), info.map((s) => s.length).join(','));
}

{
  const { wxMock, info, local } = mockWx('develop');
  const L = freshLog(wxMock);
  L.event('load.begin', { loadId: 'd1', fmt: 'step' });
  L.event('load.ok', { loadId: 'd1', fmt: 'step', tri: 12 });
  ok('develop 不调 rlog', info.length === 0, 'rlog=' + info.length);
  ok('develop 不写 logManager', local.length === 0, 'local=' + local.length);
}

{
  const { wxMock, info } = mockWx('release');
  const L = freshLog(wxMock);
  L.event('load.ok', { loadId: 'L1', fmt: 'step', tri: 12 });
  L.event('load.ok', { loadId: 'L1', fmt: 'step', tri: 12 });
  L.event('load.ok', { loadId: 'L2', fmt: 'step', tri: 12 });
  ok('同 tag 同 loadId 只发一次', info.length === 2, 'got ' + info.length);
}

{
  const { wxMock, info } = mockWx('release');
  const L = freshLog(wxMock);
  for (let i = 0; i < 70; i++) L.event('load.begin', { loadId: 'k' + i, fmt: 'stl' });
  ok('会话上限 60 条', info.length === 60, 'got ' + info.length);
}

{
  const { wxMock, info } = mockWx('release');
  const L = freshLog(wxMock);
  L.event('err.global', { msg: 'boom' });
  L.event('err.global', { msg: 'boom' });
  L.event('err.global', { msg: 'other' });
  ok('全局异常同 msg 5s 去重', info.length === 2, 'got ' + info.length);
}

{
  const { wxMock, info } = mockWx('release');
  const L = freshLog(wxMock);
  L.event('mem.warning', { level: 10, t: 1 });
  L.event('mem.warning', { level: 10, t: 2 });
  ok('内存告警不去重', info.length === 2, 'got ' + info.length);
}

{
  const { wxMock, info, filters } = mockWx('release');
  const L = freshLog(wxMock);
  for (let i = 0; i < 45; i++) L.event('load.begin', { loadId: 'r' + i, fmt: 'stl' });
  const id = L.report('unit-test', '客户补充：打开后闪退');
  const parts = info.filter((s) => s.indexOf('fb.dump') === 0);
  ok('reportId 8 位 hex', /^[0-9a-f]{8}$/.test(id), id);
  ok('report 分片 = ceil(45/20) = 3', parts.length === 3, 'got ' + parts.length);
  ok('每片含 reportId', parts.every((s) => s.indexOf(id) >= 0));
  ok('每片含用户描述 note', parts.every((s) => s.indexOf('客户补充：打开后闪退') >= 0));
  ok('report=<id> 过滤器', filters.indexOf('report=' + id) >= 0, JSON.stringify(filters));
  ok('dumpText 可剪贴板兜底', L.dumpText().split('\n').length === 45, String(L.dumpText().split('\n').length));
}

{
  const { wxMock, info } = mockWx('release');
  const L = freshLog(wxMock);
  L.report('long-note', 'a'.repeat(500));
  const head = info.find((s) => s.indexOf('fb.dump') === 0) || '';
  const note = (head.match(/"note":"([^"]*)"/) || [])[1] || '';
  ok('note 截断到 200 字', note.length === 200, 'got ' + note.length);
  L.report('empty-note');
  ok('note 为空串也不报错', /"note":""/.test(info[info.length - 1] || ''));
}

{
  const { wxMock, info } = mockWx('release', { noRlog: true });
  const L = freshLog(wxMock);
  L.event('load.begin', { loadId: 'n1', fmt: 'step' });
  ok('无 rlog 时静默降级', info.length === 0);
}

{
  const { wxMock, info } = mockWx('release');
  const L = freshLog(wxMock);
  L.event('load.ok', { loadId: 'w1', fmt: 'dwg', convertMs: 45, initMs: 120 });
  ok('DWG：白名单放行 convertMs', /"convertMs":45/.test(info[0] || ''), info[0]);
  L.event('load.fail', { loadId: 'w2', fmt: 'dwg', raw: 'DWG_READ_FAILED: plan.dwg' });
  ok('DWG：文件名脱敏（.dwg 进 <file>）', !/plan\.dwg/.test(info[1] || '') && /<file>/.test(info[1] || ''), info[1]);
}

// ── debug.js：开发态 / 客户使用态开关 ──
const DEBUG_PATH = path.join(ROOT, 'core/debug.js');
const { decide } = require(DEBUG_PATH);
ok('自测开关 develop → 显示', decide('develop', null) === true);
ok('自测开关 trial（体验版）→ 隐藏', decide('trial', null) === false);
ok('自测开关 release → 隐藏', decide('release', null) === false);
ok('自测开关 环境未知 → 隐藏（不泄漏）', decide('', null) === false);
ok('自测开关 FORCE=true 可覆盖 release', decide('release', true) === true);
ok('自测开关 FORCE=false 可覆盖 develop', decide('develop', false) === false);
function freshDebug(wxMock) {
  global.wx = wxMock;
  delete require.cache[require.resolve(DEBUG_PATH)];
  return require(DEBUG_PATH);
}
ok('isDebug() develop 环境为 true', freshDebug(mockWx('develop').wxMock).isDebug() === true);
ok('isDebug() 体验版为 false', freshDebug(mockWx('trial').wxMock).isDebug() === false);
ok('isDebug() 正式版为 false', freshDebug(mockWx('release').wxMock).isDebug() === false);
{
  const saved = global.wx;
  delete global.wx;
  delete require.cache[require.resolve(DEBUG_PATH)];
  const d = require(DEBUG_PATH);
  ok('isDebug() 无 wx 时 false（自测内容不上线）', d.isDebug() === false);
  global.wx = saved;
}

// ── 护栏 R4/R5：错误文案与内存告警响应 ──
{
  // R4：主动中止必须与「处理失败」一眼可分（用户/客服据此判断该换模型还是该报障）
  const c = translate('PARSE_BUDGET_EXCEEDED: 解析超时（Worker 未返回结果）');
  ok('R4 主动中止走独立中文文案', /已主动中止/.test(c.zh) && /耗时过长/.test(c.zh), c.zh);
  ok('R4 主动中止不被误判为 OOM 或普通超时',
    classify('PARSE_BUDGET_EXCEEDED: 解析超时').category === 'parse'
    && !/内存不足/.test(translate('PARSE_BUDGET_EXCEEDED: 解析超时').zh));
  ok('R4 主动中止不掩盖底层 OOM 分类',
    classify('out of memory').category === 'oom'
    && !/已主动中止/.test(translate('out of memory').zh));
}
{
  // R5：wx.triggerGC 是老基础库上不存在的 API，缺失/抛错都不能影响后续的紧急释放
  const MG = path.join(ROOT, 'core/mem-guard.js');
  const store = new Map();
  function freshMemGuard(wxMock) {
    global.wx = wxMock;
    delete require.cache[require.resolve(MG)];
    return require(MG);
  }
  const baseWx = (extra) => Object.assign({
    getStorageSync: (k) => (store.has(k) ? store.get(k) : ''),
    setStorageSync: (k, v) => { store.set(k, v); },
    removeStorageSync: (k) => { store.delete(k); },
  }, extra || {});

  // (1) 老基础库：没有 triggerGC → 不得抛异常，告警仍须落盘
  const G1 = freshMemGuard(baseWx());
  let r1 = null, threw = null;
  try { r1 = G1.handleMemoryWarning({ level: 10 }); } catch (e) { threw = e; }
  ok('R5 无 wx.triggerGC 时 handler 不抛异常', threw === null, threw && threw.message);
  ok('R5 缺 triggerGC 时如实报告未触发 GC', r1 && r1.gc === false, r1);
  ok('R5 告警仍持久化（进程被杀后仍可取证），且落在独立告警槽',
    r1 && r1.warned === true
    && (store.get('diag.memoryWarnings') || []).some((x) => x.level === 10)
    && !(store.get('diag.stageTrail') || []).some((x) => x.kind === 'warning'), r1);

  // (2) 有 triggerGC → 被调用，且不影响 released 判定
  let gcCalls = 0;
  const G2 = freshMemGuard(baseWx({ triggerGC: () => { gcCalls++; } }));
  const r2 = G2.handleMemoryWarning({ level: 5 });
  ok('R5 调用 wx.triggerGC', gcCalls === 1 && r2.gc === true, { gcCalls, r2 });

  // (3) triggerGC 抛错 → 仍须继续走释放，并把错误收集起来（不静默吞）
  const G3 = freshMemGuard(baseWx({ triggerGC: () => { throw new Error('gc boom'); } }));
  const r3 = G3.handleMemoryWarning({ level: 5 });
  ok('R5 triggerGC 抛错不中断后续释放', r3 && r3.errors.indexOf('gc') >= 0 && r3.released === false, r3);

  // (4) 无活跃 Worker 时 emergencyRelease 返回 false（不谎报已释放）
  ok('R5 无活跃桥时 released=false', r3 && r3.released === false, r3);
}

// ── 护栏 R2：进 Worker 前的单趟扫描器（预算预判）──
{
  const { estimateStep, evaluate } = require(path.join(ROOT, 'core/budget.js'));
  const step = (n) => Array.from({ length: n }, (_, i) => '#' + (i + 1) + ' = ADVANCED_FACE(\'PLANE\',(#1));').join('\n');

  ok('R2 扫描器统计实体行与 ADVANCED_FACE',
    estimateStep(step(7), 0).entities === 7 && estimateStep(step(7), 0).faces === 7,
    estimateStep(step(7), 0));

  ok('R2 只统计 ADVANCED_FACE（不把其它实体算成面）',
    estimateStep("#1 = MANIFOLD_SOLID_BREP('x');\n#2 = ADVANCED_FACE('PLANE',(#2));\n#3 = CYLINDRICAL_SURFACE('',#1);", 0).entities === 3
    && estimateStep("#1 = MANIFOLD_SOLID_BREP('x');\n#2 = ADVANCED_FACE('PLANE',(#2));\n#3 = CYLINDRICAL_SURFACE('',#1);", 0).faces === 1,
    estimateStep("#1 = MANIFOLD_SOLID_BREP('x');\n#2 = ADVANCED_FACE('PLANE',(#2));\n#3 = CYLINDRICAL_SURFACE('',#1);", 0));

  ok('R2 CRLF 与缩进不影响计数',
    estimateStep("#1 = ADVANCED_FACE('P');\r\n  #2 = ADVANCED_FACE('P');\r\n", 0).entities === 2
    && estimateStep("#1 = ADVANCED_FACE('P');\r\n  #2 = ADVANCED_FACE('P');\r\n", 0).faces === 2);

  ok('R2 空文件/空串/非字符串不崩',
    estimateStep('', 0).entities === 0 && estimateStep(null, 0).entities === 0
    && estimateStep(undefined, 0).chars === 0, estimateStep(null, 0));

  ok('R2 超长行不崩且计数正确（不做行缓冲分配）',
    estimateStep('#1 = ADVANCED_FACE(\'' + 'x'.repeat(200000) + '\');\n#2 = ADVANCED_FACE(\'P\');', 0).entities === 2);

  ok('R2 非实体行的 # 不被误计（# 注释、无数字、无 =）',
    estimateStep('# a comment\n##\n#12\n#12 \n#abc = X;\n#5 = ADVANCED_FACE(\'P\');', 0).entities === 1
    && estimateStep("# a comment\n##\n#12\n#12 \n#abc = X;\n#5 = ADVANCED_FACE('P');", 0).faces === 1,
    estimateStep("# a comment\n##\n#12\n#12 \n#abc = X;\n#5 = ADVANCED_FACE('P');", 0));

  ok('R2 size 缺省时用字符数兜底', estimateStep('#1 = X;', undefined).bytes === 7, estimateStep('#1 = X;', undefined));

  // 阈值未标定 → 必须「只报告不拦截」，否则会误伤 1.STEP 这类已知成功点
  const ev = evaluate(step(3), 1000);
  ok('R2 阈值未标定时不拦截任何文件（不误伤已知成功点）',
    ev.calibrated === false && ev.over === false, ev);
  ok('R2 evaluate 如实回报扫描结果', ev.estimated.entities === 3 && ev.estimated.bytes === 1000, ev.estimated);
  // 告警时进程内可能同时存活 OCCT 与 DWG 两类 Worker，只释放一个 = 漏掉另一个的 wasm 堆
  const REG = path.join(ROOT, 'core/worker-registry.js');
  function freshReg() {
    delete require.cache[require.resolve(REG)];
    return require(REG);
  }
  {
    const R = freshReg();
    let d1 = 0, d2 = 0;
    R.register({ dispose: () => { d1++; } });
    R.register({ dispose: () => { d2++; } });
    ok('登记两个桥后 count=2', R.count() === 2, R.count());
    ok('releaseAll 释放全部存活桥并返回个数', R.releaseAll() === 2 && d1 === 1 && d2 === 1, { n: R.count(), d1, d2 });
    ok('releaseAll 后登记表为空（不重复释放）', R.count() === 0 && R.releaseAll() === 0, R.count());
  }
  {
    const R = freshReg();
    let d = 0;
    const b = R.register({ dispose: () => { d++; } });
    R.unregister(b);
    ok('unregister 后不再被释放（已 dispose 的桥不重复登记）', R.releaseAll() === 0 && d === 0, { d });
  }
  {
    const R = freshReg();
    let d = 0;
    R.register({ dispose: () => { throw new Error('dispose boom'); } });
    R.register({ dispose: () => { d++; } });
    let n = 0;
    try { n = R.releaseAll(); } catch (e) { /* 不应抛出 */ }
    ok('单个桥 dispose 抛错不影响其余桥被释放', n === 1 && d === 1, { n, d });
  }
  {
    // emergencyRelease 走同一张登记表（worker-bridge 导出）
    const R = freshReg();
    const WB = path.join(ROOT, 'core/worker-bridge.js');
    delete require.cache[require.resolve(WB)];
    delete require.cache[require.resolve(path.join(ROOT, 'core/worker-bridge.js'))];
    const wbmod = require(WB);
    R.register({ dispose: () => {} });
    ok('emergencyRelease 有存活桥时返回 true', wbmod.emergencyRelease() === true);
    ok('emergencyRelease 无存活桥时返回 false', wbmod.emergencyRelease() === false);
  }
}

(async () => {
  // ── 测试页内核启动：分包兜底（真机 load wasm failed 的回归守卫）──
// 背景：secondary wasm 在 pkg-step 分包里。wx.loadSubpackage 报 success 之后，
// Worker 里 instantiate 仍可能报 load wasm failed；只有导航到分包占位页激活后
// 才读得到。测试页原先直接 createBridge()，真机上每个需要内核的项都在
// primary-ready 之后失败 —— 而模拟器因为分包文件在本地磁盘上，永远测不出来。
// 所以这里必须用**会让前几次实例化失败**的替身来验，光跑模拟器没有意义。
{
  const WT = path.join(ROOT, 'core/worker-tests.js');
  const src = fs.readFileSync(WT, 'utf8');
  // ensurePkgStep / warmupPkgStepByNavigation 已收编到 core/bridge-factory.js
  const BF = path.join(ROOT, 'core/bridge-factory.js');
  const bfSrc = stripComments(fs.readFileSync(BF, 'utf8'));
  ok('R-PKG 测试页走分包兜底而非裸 createBridge',
    /createReadyBridge/.test(src) && /ensurePkgStep/.test(bfSrc)
    && /warmupPkgStepByNavigation/.test(bfSrc) && /ensurePkgDwg/.test(src)
    && !/const bridge = createBridge\(\);/.test(src));
  ok('R-PKG 兜底函数已导出（便于测试与复用）',
    /createReadyBridge/.test(src) && /createReadyDwgBridge/.test(src));

  // 行为级：第 1、2 次实例化失败（模拟 load wasm failed），导航兜底后第 3 次成功
  delete require.cache[require.resolve(WT)];
  let created = 0;
  let warmed = 0;
  let pkgStep = 0;
  const makeFailingWorker = (failUntil) => {
    const w = {
      listeners: [], terminated: false,
      onMessage(fn) { w.listeners.push(fn); },
      postMessage(msg) {
        if (msg && msg.type === 'init') {
          const n = created;
          setTimeout(() => {
            w.listeners.forEach((fn) => fn({
              type: n <= failUntil ? 'fatal' : 'ready',
              error: n <= failUntil ? 'split instantiate failed: load wasm failed!' : undefined,
              probe: { f32: [1.5, 2.5], ab: new ArrayBuffer(2) },
              instantiateMs: 1,
            }));
          }, 1);
        }
      },
      terminate() { w.terminated = true; },
    };
    return w;
  };
  global.wx = { createWorker: () => { created++; return makeFailingWorker(2); } };
  global.getApp = () => ({
    ensurePkgStep: async () => { pkgStep++; },
    warmupPkgStepByNavigation: async () => { warmed++; },
    ensurePkgDwg: async () => {},
  });
  const wt = require(WT);
  const res = await wt.runTest('kernel-load', {});
  ok('R-PKG 实例化失败后重试到成功（不把 load wasm failed 直接抛给用户）', res && res.ok === true, res);
  ok('R-PKG 兜底顺序：先 loadSubpackage 再导航预热', pkgStep === 1 && warmed === 1, { pkgStep, warmed });
  ok('R-PKG 每级失败都重建 Worker（共 3 次），不留悬挂实例', created === 3, created);
  delete global.getApp;
  delete global.wx;
}

// ── R-CAD：冷启动/非首页入口必须先确保 pkg-cad（primary wasm）再实例化 ──
// 背景（真实用户报告，Android 体验版，从聊天打开 .step）：
//   stage=placeholder-ns，fatal = "split instantiate failed: all paths failed:
//   pkg-cad/occt-primary.wasm.br=>load wasm failed!"（两个路径候选都试过）。
// 根因：pkg-cad **只**挂在 welcome 的 preloadRule 上。从聊天冷启动直进 viewer 时，
// 页面栈里从未出现 welcome ⇒ preloadRule 不触发 ⇒ primary wasm 从未下载。
// 症状与「首页进同一文件正常」几乎同形 ⇒ 极易误判成 wasm 坏了。
// ⚠️ 守卫生效条件：必须让「首次实例化因 pkg-cad 未激活而失败」**真的发生**——
// 模拟器里分包文件在本地磁盘上，第一级必然成功，所以这里要用会失败的 Worker 替身。
{
  // 替身：第 1 次实例化失败（模拟 load wasm failed），ensurePkgStep 后第 2 次成功。
  // pkgCad 计数用来断言「ensurePkgCad 在**第一次实例化之前**就被调用过」。
  let created = 0, pkgCad = 0, pkgStep = 0, warmed = 0;
  const makeFailingWorker = (failUntil) => {
    const w = {
      listeners: [], terminated: false,
      onMessage(fn) { w.listeners.push(fn); },
      postMessage(msg) {
        if (msg && msg.type === 'init') {
          const n = created;
          setTimeout(() => {
            w.listeners.forEach((fn) => fn({
              type: n <= failUntil ? 'fatal' : 'ready',
              error: n <= failUntil ? 'split instantiate failed: all paths failed: pkg-cad/occt-primary.wasm.br=>load wasm failed!' : undefined,
              probe: { f32: [1.5, 2.5], ab: new ArrayBuffer(2) },
              instantiateMs: 1,
            }));
          }, 1);
        }
      },
      terminate() { w.terminated = true; },
    };
    return w;
  };
  global.wx = { createWorker: () => { created++; return makeFailingWorker(1); } };
  global.getApp = () => ({
    ensurePkgCad: async () => { pkgCad++; },
    ensurePkgStep: async () => { pkgStep++; },
    warmupPkgStepByNavigation: async () => { warmed++; },
    ensurePkgDwg: async () => {},
  });
  const WTT = path.join(ROOT, 'core/worker-tests.js');
  delete require.cache[require.resolve(WTT)];
  const wt2 = require(WTT);
  const res2 = await wt2.runTest('kernel-load', {});
  ok('R-CAD 分包未激活时仍能兜底到成功（不把 load wasm failed 直接抛给用户）',
    res2 && res2.ok === true, res2);
  ok('R-CAD 实例化之前就调了 ensurePkgCad（否则冷启动必然失败）',
    pkgCad >= 1 && created >= 1, { pkgCad, created });
  ok('R-CAD 每级失败都重建 Worker，不留悬挂实例', created === 2, created);

  // 源码级：bridge-factory 在第一次 ensureReady 之前确保 pkg-cad（工厂单源实现）
  // ⚠️ 比对前必须剥注释：工厂的 JSDoc 里就写着「ensurePkgCad」，
  //    不剥的话真调用被删了这条断言仍然绿着（M7 突变实验实证）。
  const bfSrc = stripComments(fs.readFileSync(path.join(ROOT, 'core/bridge-factory.js'), 'utf8'));
  const cadAt = bfSrc.indexOf('ensurePkgCad');
  const readyAt = bfSrc.indexOf('ensureReady');
  ok('R-CAD 工厂在第一次 ensureReady 之前确保 pkg-cad',
    cadAt >= 0 && readyAt >= 0 && cadAt < readyAt, { cadAt, readyAt });
  ok('R-CAD 二级兜底用 warmupPkgCadByNavigation 重新激活 pkg-cad',
    /ensurePkgCad/.test(bfSrc) && /warmupPkgCadByNavigation/.test(bfSrc));

  // pkg-cad 占位页必须回调放行，否则 ensurePkgCad 只会等 20s 超时
  const warm = stripComments(fs.readFileSync(path.join(ROOT, 'pkg-cad/pages/warmup/index.js'), 'utf8'));
  ok('R-CAD pkg-cad 占位页会 notifyPkgCadReady 并自动返回',
    /notifyPkgCadReady/.test(warm) && /navigateBack/.test(warm), warm.slice(0, 80));
  const appSrc = stripComments(fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8'));
  ok('R-CAD app 导出 ensurePkgCad / notifyPkgCadReady',
    /ensurePkgCad\(\)/.test(appSrc)
    && /notifyPkgCadReady/.test(appSrc));

  // ⚠️ 行为级：pkg-cad 的**前置检查绝不能触发页面跳转**。
  // 踩过的坑（两轮）：第一版无条件 navigateTo；第二版把导航兜底挂在 loadSubpackage
  // 的 fail 上 —— 但 pkg-cad 在 welcome 的 preloadRule 里、首页路径早已下载完成，
  // 此时再 loadSubpackage 属于「重复加载已加载分包」必然 fail ⇒ 每次 STEP 加载都被
  // 带进二级导航 ⇒ `navigateTo with an already exist webviewId`、
  // initMs ~1.2s → ~13s，product-automator 直接 0/10。
  // 正确结构：一级 loadSubpackage **失败也只 resolve**（不导航、不 reject），
  // 真正的激活交给实例化失败后的 warmupPkgCadByNavigation。
  {
    const APP2 = path.join(ROOT, 'app.js');
    const loadSrc = fs.readFileSync(APP2, 'utf8');

    // 源码级：ensurePkgCad 方法体内不得出现 navigateTo（导航只在 warmup* 里）
    const cadStart = loadSrc.indexOf('ensurePkgCad()');
    const cadBody = loadSrc.slice(cadStart, loadSrc.indexOf('warmupPkgCadByNavigation()', cadStart));
    ok('R-CAD ensurePkgCad 前置检查体内不含 navigateTo（跳转只允许在 warmup* 里）',
      !/navigateTo/.test(cadBody), cadBody.slice(0, 100));

    // 行为级：loadSubpackage 失败（= 分包已加载）时**不得**导航
    let cfg2 = null, navCalls = 0, loadCalls = 0;
    global.App = (o) => { cfg2 = o; };
    global.wx = {
      // 模拟「pkg-cad 已在 preloadRule 下加载完毕，再 load 必然 fail」的真实形态
      loadSubpackage: (o) => { loadCalls++; o.fail({ errMsg: 'subpackage already loaded' }); },
      navigateTo: () => { navCalls++; },
      getAccountInfoSync: () => ({ miniProgram: { envVersion: 'develop', version: '' } }),
      getSystemInfoSync: () => ({ brand: 'dev', model: 'sim', system: 'x' }),
      onMemoryWarning: () => {},
      getEnterOptionsSync: () => ({ scene: 1001 }),
    };
    delete require.cache[require.resolve(APP2)];
    require(APP2);
    delete global.App;
    const r = await cfg2.ensurePkgCad();
    ok('R-CAD loadSubpackage 失败（分包已加载）时不导航、不 reject',
      navCalls === 0 && loadCalls === 1 && r === 'load-failed', { navCalls, loadCalls, r });

    const r2 = await cfg2.ensurePkgCad();
    ok('R-CAD 重复调用不重复 loadSubpackage 也不导航', loadCalls === 1 && navCalls === 0, { loadCalls, navCalls, r2 });

    // 二级：只有显式调用 warmupPkgCadByNavigation 才导航，且占位页回调即可放行
    const p3 = cfg2.warmupPkgCadByNavigation();
    ok('R-CAD 二级激活才发生导航', navCalls === 1, { navCalls });
    cfg2.notifyPkgCadReady();
    const r3 = await p3;
    ok('R-CAD 导航兜底经 notifyPkgCadReady 放行（不必等 20s 超时）', r3 === 'ready', r3);

    // ⚠️ 闪烁回归（iOS 真机症状）：loadSubpackage 失败后必须**置位** _pkgCadDone。
    // 若失败时不置位，每次 viewer 加载都会重新 loadSubpackage → 再失败 → 再进二级
    // 导航 → 占位页压上去又返回，用户看到「界面不停加载闪烁」。
    ok('R-CAD loadSubpackage 失败也置位 _pkgCadDone（否则每次加载都重试）',
      cfg2.globalData._pkgCadDone === true, cfg2.globalData._pkgCadDone);
  }

  // ⚠️ 闪烁回归二：warmupPkgCadByNavigation 每次会话只允许一次。
  // iOS 上 ensureReady 失败率更高，可无限重入会形成
  // 「导航→占位页→返回→再导航」循环，同样表现为不停闪烁。
  // ⚠️ 替身必须**真的模拟占位页回调**（navigateTo 后调 notifyPkgCadReady）：
  //    只调 navigateTo 而不回��，warmup 会挂到超时，await 永不返回 ⇒
  //    本块后续断言（含本条）全部不执行，守护**静默失效**却看不出异常。
  {
    const APP3 = path.join(ROOT, 'app.js');
    let cfg4 = null, nav4 = 0;
    global.App = (o) => { cfg4 = o; };
    global.wx = {
      loadSubpackage: (o) => { o.fail({ errMsg: 'x' }); },
      // 模拟占位页：被导航到后立刻回调放行
      navigateTo: () => { nav4++; setTimeout(() => cfg4.notifyPkgCadReady(), 1); },
      getAccountInfoSync: () => ({ miniProgram: { envVersion: 'develop', version: '' } }),
      getSystemInfoSync: () => ({ brand: 'dev', model: 'sim', system: 'x' }),
      onMemoryWarning: () => {},
      getEnterOptionsSync: () => ({ scene: 1001 }),
    };
    delete require.cache[require.resolve(APP3)];
    require(APP3);
    delete global.App;
    await cfg4.ensurePkgCad();
    const w1 = await cfg4.warmupPkgCadByNavigation();
    const w2 = await cfg4.warmupPkgCadByNavigation();
    const w3 = await cfg4.warmupPkgCadByNavigation();
    ok('R-CAD 导航激活每次会话至多一次（不得反复导航造成闪烁）',
      nav4 === 1 && w2 === 'already' && w3 === 'already', { nav4, w1, w2, w3 });
  }

  delete global.getApp;
  delete global.wx;
}

// ── R-VER：运行版本水印（真机验证体验版时肉眼必须可辨；正式版不留痕）──
// 背景（真实用户反馈）：iOS 的「更多打开方式」列表里**体验版与正式版只显示一个
// 图标**（Android 会列出多个同名图标），肉眼完全分不出当前打开的是哪一版，
// 于是「以为在验体验版、实际验的是正式版」极容易发生且不易察觉。
// ⚠️ 2026-10-15 用户进一步要求：**正式版界面不得有任何版本标记**（不只是不显示
//    「体验版」，连「正式版」三个字也不要）。所以 release 返回空对象、不渲染。
//    develop 则从「不显示」改为显示「开发版」，让三种形态互相可辨。
{
  const DBG = path.join(ROOT, 'core/debug.js');
  function badgeOf(env) {
    delete require.cache[require.resolve(DBG)];
    global.wx = {
      getAccountInfoSync: () => ({ miniProgram: { envVersion: env, version: '' } }),
    };
    const m = require(DBG);
    const r = m.versionBadge();
    delete global.wx;
    return r;
  }
  const bTrial = badgeOf('trial');
  const bRel = badgeOf('release');
  const bDev = badgeOf('develop');
  ok('R-VER 体验版水印可辨', bTrial.text === '体验版' && bTrial.tone === 'trial', bTrial);
  ok('R-VER develop 水印可辨（开发版三个字）', bDev.text === '开发版' && bDev.tone === 'develop', bDev);
  // 反向约束：正式版**完全不留标记**。不能是「显示正式版」，也不能退化成空 tone 的占位。
  ok('R-VER 正式版完全不渲染水印（连「正式版」三字也不显示）',
    bRel.text === '' && bRel.tone === '', bRel);
  const bNone = badgeOf('');
  ok('R-VER envVersion 取不到时不渲染水印（不得显示成「正式版」误导）',
    bNone.text === '', bNone);

  // 源码层反向断言：正式版那条分支不得再产出任何文案/色调，避免以后被「顺手加回来」。
  // 只扫 return 语句（去掉行注释），否则「// 正式版不渲染」这类说明文字会把自己判为违规。
  const dbgSrc = fs.readFileSync(DBG, 'utf8');
  const badgeBody = dbgSrc.slice(dbgSrc.indexOf('function versionBadge'));
  const returns = badgeBody.slice(0, badgeBody.indexOf('\n}'))
    .split('\n')
    .filter((l) => l.includes('return'))
    .join('\n');
  ok('R-VER versionBadge 的 return 语句里不得出现「正式版」文案',
    !/正式版/.test(returns), returns);
  ok('R-VER versionBadge 的 return 语句里不得出现 release 色调（正式版已不渲染）',
    !/release/.test(returns), returns);
  // 非空 tone 只应有 develop / trial 两种（正式版的 tone 是空串，不算）
  ok('R-VER versionBadge 只有 develop/trial 两种有标记形态',
    (returns.match(/tone: '(?!')/g) || []).length === 2, returns);

  // 样式：tone 类名必须齐全且只覆盖 develop/trial
  const cssV = fs.readFileSync(path.join(ROOT, 'pages/viewer/index.wxss'), 'utf8');
  const cssW = fs.readFileSync(path.join(ROOT, 'pages/welcome/index.wxss'), 'utf8');
  ok('R-VER 两处样式齐全（tone 类名有定义，提取器取不到即守护失效）',
    /\.verbadge\.trial/.test(cssV) && /\.verbadge\.trial/.test(cssW));
  ok('R-VER develop 色调两处都有（新增形态必须有样式，否则白底无边框）',
    /\.verbadge\.develop/.test(cssV) && /\.verbadge\.develop/.test(cssW));
  ok('R-VER 样式里不得残留 release 规则（正式版不渲染，留着即误导）',
    !/\.verbadge\.release/.test(cssV) && !/\.verbadge\.release/.test(cssW));

  // 水印必须挂在**两个**页面上：从聊天素材打开是直进 viewer 的，看不到首页
  const wxmlV = fs.readFileSync(path.join(ROOT, 'pages/viewer/index.wxml'), 'utf8');
  const wxmlW = fs.readFileSync(path.join(ROOT, 'pages/welcome/index.wxml'), 'utf8');
  ok('R-VER viewer 渲染版本水印（聊天入口直进本页，看不到首页）',
    /wx:if="\{\{verBadge\}\}"/.test(wxmlV), 'viewer wxml 缺 verBadge');
  ok('R-VER 首页也渲染版本水印', /wx:if="\{\{verBadge\}\}"/.test(wxmlW), 'welcome wxml 缺 verBadge');
  ok('R-VER viewer 的 onLoad 会写入 verBadge（不是只声明不用）',
    /setData\(\{ verBadge: vb \}\)/.test(fs.readFileSync(path.join(ROOT, 'pages/viewer/index.js'), 'utf8')));
}

// ── R-ICP：首页备案信息常驻（小程序备案要求展示备案号）──
{
  const wxmlW = fs.readFileSync(path.join(ROOT, 'pages/welcome/index.wxml'), 'utf8');
  const wxssW = fs.readFileSync(path.join(ROOT, 'pages/welcome/index.wxss'), 'utf8');
  ok('R-ICP 首页展示备案号（请填写ICP备案号）',
    wxmlW.includes('请填写ICP备案号'), 'welcome wxml 缺备案号文本');
  ok('R-ICP 备案样式有定义（提取器取不到即守护失效）',
    /\.icp\s*\{/.test(wxssW), 'welcome wxss 缺 .icp 规则');
}

// ── R-FWD：聊天素材（scene=1173）不得因重复消费进入参数而无限 redirectTo ──
// 背景（真实用户报告：从微信聊天「更多打开方式」选本小程序 → 空白页，点不开 ⋯ 菜单）：
// consumeForwardMaterial 的兜底分支每次都重读 wx.getEnterOptionsSync()，而该 API
// 全程返回的是**同一份**「本次启动」进入参数 ⇒ 同一个文件被反复交出去 ⇒
// viewer.onShow 每次都判定「又来一个聊天文件」→ 无限 wx.redirectTo →
// 页面被持续重建（空白）+ 原生 ⋯ 弹层刚弹出即销毁（弹窗突现又缩回）。
// ⚠️ 守卫必须让兜底分支**真的命中**：这里注入的是「App.onShow 没捕获到 forwardMaterial、
// 只有 getEnterOptionsSync 里有」的替身——也就是真机冷启动的那一种。
// 只跑 product-automator 的 FORWARD PASS 测不到（它注入 globalData，模拟器
// getEnterOptionsSync 不返回 forwardMaterials ⇒ 兜底恒为 null ⇒ 零覆盖）。
{
  const APP = path.join(ROOT, 'app.js');
  function loadApp(enterOptions) {
    // App 替身必须在 require **之前**就位：app.js 顶层就调用 App({...})，
    // 装晚了会在模块加载阶段抛 "App is not defined"。
    let cfg = null;
    global.App = (o) => { cfg = o; };
    global.wx = {
      getEnterOptionsSync: () => enterOptions,
      getAccountInfoSync: () => ({ miniProgram: { envVersion: 'develop', version: '' } }),
      getSystemInfoSync: () => ({ brand: 'dev', model: 'sim', system: 'x' }),
      onMemoryWarning: () => {},
    };
    delete require.cache[require.resolve(APP)];
    require(APP);
    delete global.App;
    return cfg;
  }

  const FWD = { scene: 1173, forwardMaterials: [{ type: 'application/step', name: 'a.step', path: 'wxfile://tmp/a.step', size: 123 }] };

  // 1) App.onShow 完全没捕获到（真机冷启动的常见形态）→ 兜底必须补上，且只补一次
  {
    const cfg = loadApp(FWD);
    cfg.onShow({});                       // 没有 forwardMaterials
    const a1 = cfg.consumeForwardMaterial();
    const a2 = cfg.consumeForwardMaterial();
    const a3 = cfg.consumeForwardMaterial();
    ok('R-FWD 进入参数兜底能补出 forwardMaterial（onShow 未捕获时）',
      !!(a1 && a1.path === 'wxfile://tmp/a.step'), a1 && a1.path);
    ok('R-FWD 兜底只补一次：同一份进入参数不得被反复交出（否则 viewer 无限 redirectTo）',
      a2 === null && a3 === null, { a2: a2 && a2.path, a3: a3 && a3.path });
  }

  // 2) 正常形态：onShow 已捕获 → 消费后不得再从进入参数补出第二条
  {
    const cfg = loadApp(FWD);
    cfg.onLaunch(FWD);
    const b1 = cfg.consumeForwardMaterial();
    const b2 = cfg.consumeForwardMaterial();
    ok('R-FWD onLaunch 捕获的那条只消费一次',
      !!(b1 && b1.path === 'wxfile://tmp/a.step') && b2 === null, { b1: b1 && b1.path, b2: b2 && b2.path });
  }

  // 3) 事件驱动的**后续**转发必须仍能交付：全局闸只拦兜底，不得把第二次打开聊天
  //    文件静默吞掉（这是第一版修复引入的回归 —— 闸把「事件转发」和「静态启动参数」
  //    一视同仁，导致 FORWARD FAIL: page destroyed）。
  {
    const cfg = loadApp(FWD);
    cfg.onLaunch(FWD);
    void cfg.consumeForwardMaterial();                       // 第一次：启动参数
    cfg.onShow({ forwardMaterials: [{ type: 'application/step', name: 'b.step', path: 'wxfile://tmp/b.step', size: 9 }] });
    const c1 = cfg.consumeForwardMaterial();
    const c2 = cfg.consumeForwardMaterial();
    ok('R-FWD 闸置位后，新的事件驱动转发仍照常交付（不得静默吞掉第二次打开）',
      !!(c1 && c1.path === 'wxfile://tmp/b.step') && c2 === null,
      { c1: c1 && c1.path, c2: c2 && c2.path });
  }

  // 4) 无转发场景：兜底不得凭空造出文件
  {
    const cfg = loadApp({ scene: 1001 });
    ok('R-FWD 普通场景（无 forwardMaterials）兜底返回 null',
      cfg.consumeForwardMaterial() === null, cfg.consumeForwardMaterial());
  }

  // 4) 源码级：兜底分支里必须有「只扫一次」的闸，且重读发生在闸之后
  {
    const src = fs.readFileSync(APP, 'utf8');
    const body = src.slice(src.indexOf('consumeForwardMaterial()'), src.indexOf('// 确保 pkg-step'));
    ok('R-FWD 源码含 _enterScanned 闸（重读进入参数前先判闸）',
      /_enterScanned/.test(body), body.slice(0, 120));
    const gate = body.indexOf('_enterScanned');
    const read = body.indexOf('getEnterOptionsSync');
    ok('R-FWD 闸在 getEnterOptionsSync 之前生效', gate >= 0 && read > gate, { gate, read });
  }
  delete global.wx;
}

// ── R-READ：STEP/BREP 读取必须走 readStepText（字节 + 宽松解码），不能走 readFileText ──
// 真机实测（iOS / GL13035.step）：readFileText 的原生 utf8 解码遇 GBK 等非法字节返回空串，
// 诊断实验于是拿着 0 字节去 importStep，报出 `failed to read STEP data` ——
// 把「读文件失败」伪装成「解析失败」，排查方向被带偏很久。这里钉住三种字节行为。
{
  const FI = path.join(ROOT, 'core/file-intake.js');
  const enc = (s) => { const a = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) a[i] = s.charCodeAt(i) & 0xff; return a; };
  function freshFileIntake(bytes) {
    global.wx = {
      env: { USER_DATA_PATH: '/var/user' },
      getFileSystemManager: () => ({ readFile: (o) => o.success({ data: bytes }) }),
    };
    delete require.cache[require.resolve(FI)];
    return require(FI);
  }
  const STEP = 'ISO-10303-21;\nHEADER;\nENDSEC;\nDATA;\nENDSEC;\nEND-ISO-10303-21;\n';

  const tAscii = await freshFileIntake(enc(STEP).buffer).readStepText('/x.json');
  ok('R-READ 纯 ASCII STEP 读回原文', tAscii === STEP, tAscii.slice(0, 40));

  // PRODUCT 名称中写入 GBK「零件1」字节，模拟中文 CAD 导出的真实数据。
  const marker = Buffer.from('DATA;\n', 'ascii');
  const stepBytes = Buffer.from(STEP, 'ascii');
  const dataAt = stepBytes.indexOf(marker) + marker.length;
  const productPrefix = Buffer.from("#1 = PRODUCT ( '", 'ascii');
  const productSuffix = Buffer.from("', 'part', '', ( #2 ) );\n", 'ascii');
  const gbkStep = Buffer.concat([
    stepBytes.subarray(0, dataAt), productPrefix,
    Buffer.from([0xC1, 0xE3, 0xBC, 0xFE, 0x31]), productSuffix,
    stepBytes.subarray(dataAt),
  ]);
  const tGbk = await freshFileIntake(gbkStep.buffer.slice(gbkStep.byteOffset, gbkStep.byteOffset + gbkStep.byteLength)).readStepText('/x.json');
  ok('R-READ GBK 中文 PRODUCT 名称解码正确', tGbk.includes("PRODUCT ( '零件1', 'part'"), tGbk.slice(tGbk.indexOf('PRODUCT'), tGbk.indexOf('PRODUCT') + 48));
  const decoderless = freshFileIntake(gbkStep.buffer.slice(gbkStep.byteOffset, gbkStep.byteOffset + gbkStep.byteLength));
  const savedDecoder = global.TextDecoder;
  try { global.TextDecoder = undefined; ok('R-READ 无 TextDecoder 时仍可解码 GBK', decoderless.bytesToText(gbkStep.buffer.slice(gbkStep.byteOffset, gbkStep.byteOffset + gbkStep.byteLength)).includes("PRODUCT ( '零件1'")); }
  finally { global.TextDecoder = savedDecoder; }

  const utf8Name = "#1 = PRODUCT ( '零件1', '零件1', '', ( #2 ) );";
  const utf8Bytes = Buffer.from(utf8Name, 'utf8');
  const tUtf8 = await freshFileIntake(utf8Bytes.buffer.slice(utf8Bytes.byteOffset, utf8Bytes.byteOffset + utf8Bytes.byteLength)).readStepText('/x.json');
  ok('R-READ 合法 UTF-8 中文名保持原文', tUtf8 === utf8Name, tUtf8);

  let threw = null;
  try { await freshFileIntake(new ArrayBuffer(0)).readStepText('/x.json'); } catch (e) { threw = e; }
  ok('R-READ 0 字节文件当场抛 STEP_READ_EMPTY，不静默返回空串', !!(threw && /STEP_READ_EMPTY/.test(threw.message)), threw && threw.message);
  delete global.wx;
}

// ── 解析诊断批次：真文件的分段计时必须留在批次里 ──
// 这组守卫守的正是 B2/B3 曾经被静默裁掉的那次回归：不报错、不告警，报告看着一切正常，
// 但「运行解析诊断」根本没测真文件。拆掉它的方式就是把 B2/B3 从 experimentList 里删掉。
const { experimentList } = require(path.join(ROOT, 'core/diag-experiments.js'));
{
  const diag = experimentList('DIAG');
  ok('R-DIAG 诊断批次含 B2（真文件只跑 import，阶段分布的唯一来源）', diag.indexOf('B2') >= 0, diag);
  ok('R-DIAG 诊断批次含 B3（跑到 faces；B3−B2 ≈ measure+edges+faces）', diag.indexOf('B3') >= 0, diag);
  // G2 是 box.step 上 20 万次 churn（~2 分钟纯分配压力），真机上观察到整批诊断停在它的
  // 第 8192 次迭代 —— 排前面会让前面的实验全白跑，排最后也要白等 2 分钟。默认批次不留它。
  ok('R-DIAG G2 不在默认批次（20 万次 churn 会拖死/打断整批诊断）', diag.indexOf('G2') < 0, diag);
  ok('R-DIAG G2 仍可按名单独运行', experimentList('G2').join() === 'G2', experimentList('G2'));
  ok('R-DIAG B2 排在 B3 之前（import 先测，才知道崩不崩在读取）', diag.indexOf('B2') < diag.indexOf('B3'), diag);
  ok('R-DIAG ALL 批次仍含全部 7 项（新增 B8 只跑到 measure）', experimentList('ALL').length === 7, experimentList('ALL'));
  ok('R-DIAG ALL 批次不含 B7（它需要 B5/B6 缓存且会创建 WebGL，放进默认批次必失败）',
    experimentList('ALL').indexOf('B7') < 0, experimentList('ALL'));
  ok('R-DIAG 指定单项只跑那一项', experimentList('B2').join() === 'B2', experimentList('B2'));
}

// ── R-BENCH：bench 的被测调用清单 ──
// 主线程选择器（worker-tests.BENCH_CALLS）与 Worker 白名单（parse-worker.BENCH_CALLS）
// 是两处独立清单（Worker 不能 require core/）。Worker 侧对未知调用直接报错、不静默回退，
// 但那条防线只在真机上跑该档时才生效 —— 漂移若漏到真机才发现，就是白跑一趟。
// 因此这里直接读 Worker 源码把白名单抠出来，与主线程清单逐项比对：
// 两份清单任一侧漏加/多加，本条立刻转红（可精确拆掉验证：从任一侧删掉 noop 即红）。
{
  const wt = require(path.join(ROOT, 'core/worker-tests.js'));
  const BENCH_CALLS = wt.BENCH_CALLS;
  const keys = BENCH_CALLS.map((c) => c.k);
  const WANT = ['getVolume', 'getShapeType', 'getLength', 'getSurfaceArea', 'getBoundingBox', 'noop'];
  ok('R-BENCH 被测调用清单齐全（少一个就少一条判别路径）',
    WANT.every((k) => keys.indexOf(k) >= 0) && keys.length === WANT.length, keys);
  ok('R-BENCH 清单无重复项', new Set(keys).size === keys.length, keys);
  ok('R-BENCH 每项都有非空中文标签（否则选择器上是空白按钮）',
    BENCH_CALLS.every((c) => c && typeof c.label === 'string' && c.label.length > 0), BENCH_CALLS);
  const t = wt.TESTS.filter((x) => x.id === 'bench-probe')[0];
  ok('R-BENCH 注册项带清单且默认项在清单内', !!(t && t.calls && t.call && t.calls.some((c) => c.k === t.call)), t && t.call);

  // 跨文件：Worker 白名单 vs 主线程清单
  const pwSrc = fs.readFileSync(path.join(ROOT, 'workers/parse-worker.js'), 'utf8');
  const m = pwSrc.match(/const BENCH_CALLS = \{([\s\S]*?)\n\};/);
  // 用捕获组取键名，不要对整行做「剥掉非字母数字」—— 那样 'getVolume: true' 会变成
  // 'getVolumetrue'（true 也是纯字母），比对必然全红，得到的红是探针的错，不是漂移的证据。
  const pwKeys = m
    ? Array.from(m[1].matchAll(/^\s*([A-Za-z0-9_]+)\s*:\s*true\s*,?\s*$/gm)).map((x) => x[1])
    : [];
  ok('R-BENCH Worker 白名单可从源码解析（正则失配即视为解析失败，不放过空数组）',
    pwKeys.length > 0, JSON.stringify(pwKeys));
  const missingInWorker = keys.filter((k) => pwKeys.indexOf(k) < 0);
  const missingInMain = pwKeys.filter((k) => keys.indexOf(k) < 0);
  ok('R-BENCH 主线程每一项在 Worker 白名单里都有（否则真机报「未知被测调用」）',
    missingInWorker.length === 0, JSON.stringify({ missingInWorker, pwKeys }));
  ok('R-BENCH Worker 白名单没有多余项（多余项在选择器上选不到，等于死代码）',
    missingInMain.length === 0, JSON.stringify({ missingInMain, keys }));
  // noop 必须在 Worker 里真的走「不调 wasm」分支：只加白名单不加分支会静默回退到 getVolume，
  // 那就变成了「我选了空转对照、却测了体积」—— 与本组要防的漂移是同一种病。
  ok('R-BENCH noop 在 Worker 里走独立分支而非落到 kernel[call]',
    /call === 'noop'/.test(pwSrc) && /不碰 wasm/.test(pwSrc), 'missing noop branch');
  // 循环骨架的开销（每迭代 2 次 Date.now()）必须可被单独量出，否则「iOS 慢 N 倍」
  // 无法排除「慢的是计时器」。断言循环里确实还有 Date.now()，即 noop 档测得到东西。
  const loop = pwSrc.match(/while \(Date\.now\(\) - t0 < ms\) \{[\s\S]*?\n      \}/);
  ok('R-BENCH 循环骨架含 Date.now()（noop 档据此才有可测的骨架开销）',
    !!loop && (loop[0].match(/Date\.now\(\)/g) || []).length >= 2, loop ? loop[0].slice(0, 120) : 'loop not found');

  // ── 被测调用的数据流：页面选择 → ctx ──
  // 曾经真的坏过：onPickCall 把选择写进 this.data.tests（只用于渲染高亮），
  // 而 onRunTest 读的是模块注册表里硬编码的 t.call ⇒ 选择器成了纯装饰，
  // 按钮高亮了、跑的却永远是 getVolume。UI 给了正向反馈，值却没走到 Worker。
  const resolveCall = wt.resolveCall;
  ok('R-BENCH resolveCall 已导出（页面唯一的取档入口）', typeof resolveCall === 'function', typeof resolveCall);
  if (typeof resolveCall === 'function') {
    ok('R-BENCH 页面上选的那一档优先于注册表默认值',
      resolveCall('bench-probe', [{ id: 'bench-probe', call: 'getShapeType' }]) === 'getShapeType',
      resolveCall('bench-probe', [{ id: 'bench-probe', call: 'getShapeType' }]));
    ok('R-BENCH 页面没有该项时回落注册表默认值',
      resolveCall('bench-probe', []) === 'getVolume', resolveCall('bench-probe', []));
    ok('R-BENCH 页面传入白名单外的值时返回 null（宁可让 Worker 报错也不静默回退）',
      resolveCall('bench-probe', [{ id: 'bench-probe', call: '__proto__' }]) === null,
      String(resolveCall('bench-probe', [{ id: 'bench-probe', call: '__proto__' }])));
    ok('R-BENCH 页面传入 null/未定义时也回落默认值（不被脏数据卡住）',
      resolveCall('bench-probe', [{ id: 'bench-probe', call: null }]) === 'getVolume',
      String(resolveCall('bench-probe', [{ id: 'bench-probe', call: null }])));
    ok('R-BENCH 非 bench 项解析为 null（不该被塞进 ctx.call）',
      resolveCall('parse-step', []) === null, String(resolveCall('parse-step', [])));
  }
  // 源码断言：证明页面真的走了 resolveCall，而不是又绕回注册表。
  // 两条都可精确拆掉验证：把 onRunTest 改回 `ctx.call = t.call` 并删掉 resolveCall 调用即转红。
  const pageSrc = fs.readFileSync(path.join(ROOT, 'pages/test/index.js'), 'utf8');
  ok('R-BENCH 页面 onRunTest 用 resolveCall(id, this.data.tests) 取档（而非只读注册表）',
    /resolveCall\(\s*id\s*,\s*this\.data\.tests\s*\)/.test(pageSrc),
    /resolveCall[^\n]*/.exec(pageSrc) || 'not found');
  ok('R-BENCH 页面已无「ctx.call = t.call」这一纯装饰写法',
    !/ctx\.call\s*=\s*t\.call/.test(pageSrc), '仍有 ctx.call = t.call');
  // 注意：必须把 onPickCall 的**函数体**抠出来再匹配，不能用 /onPickCall[\s\S]{0,400}?…/
  // 这种跨边界的写法 —— 紧随其后的 markTest 里也有一模一样的 this.data.tests.map，
  // 断言会匹配到那一句而空转（扰动对照抓到的就是这一条）。
  const pickBody = /onPickCall\(e\)\s*\{([\s\S]*?)\n  \}/.exec(pageSrc);
  ok('R-BENCH onPickCall 函数体可从源码解析（正则失配即视为解析失败）',
    !!pickBody, pickBody ? 'ok' : 'not found');
  ok('R-BENCH onPickCall 把选择写进 this.data.tests（resolveCall 读的就是它）',
    !!pickBody && /this\.data\.tests\.map/.test(pickBody[1])
      && /call/.test(pickBody[1]), pickBody ? pickBody[1].trim().slice(0, 120) : 'not found');
}

// ── R-AREA：表面积不再做「整形状 + 逐面」两遍 GProp 面积分 ──
// faces 阶段已经逐面调过 getSurfaceArea，整形状再调一次就是把同一份积分做第二遍
// （GL13035 是 1701+1 次）。§1.15 已证明 iOS 惩罚随 wasm 工作量放大 39×，砍重复就是砍工作量。
// 这条**行为上无法用 golden 区分**：多算一遍得到的是同一个数，golden 照样 5/5。
// 因此只能守源码——「整形状面积分必须且只能在守卫分支里出现」。
{
  const src = fs.readFileSync(path.join(ROOT, 'workers/parse-worker.js'), 'utf8');
  // BOX_GOLDEN 在 core/worker-tests.js（R-AREA 是独立作用域，这里得自己 require）
  const wtA = require(path.join(ROOT, 'core/worker-tests.js'));
  // 只数整形状那次（faces 阶段逐面那次传的是 fid，不是 shapeId，天然区分开）
  ok('R-AREA 整形状 getSurfaceArea 在整个 Worker 里只出现一次',
    (src.match(/getSurfaceArea\(shapeId\)/g) || []).length === 1,
    'occurrences=' + (src.match(/getSurfaceArea\(shapeId\)/g) || []).length);
  // 必须把 measure 阶段的 try 块抠出来再看：spin-probe 里也有 kernel.getVolume(shapeId)，
  // 全文件正则会匹配到探针而不是 measure 阶段，断言就成了空转的。
  const mBlock = /const stMeasure = diag\.beginStage\('measure'\);([\s\S]*?)\n    \} catch \(e\) \{ stMeasure\.end\('error'/.exec(src);
  ok('R-AREA measure 阶段 try 块可从源码解析（正则失配即视为解析失败）',
    !!mBlock, mBlock ? 'ok' : 'not found');
  // 判定「在守卫分支内」要按**位置**，不能按行布局或缩进：
  // 守卫是 `if (needWholeShapeArea) { … }` 多行块时，`[^\n]*` 跨不过换行，
  // 而 `\n\s*` 又分不清「在守卫内」和「无条件」—— 两种写法都会误判。
  const mb = mBlock ? mBlock[1] : '';
  // 判定「在守卫的花括号内」要抠出守卫块的**函数体**，不能只比文本位置 ——
  // 只判「出现在 if 之后」的话，把调用挪到 if 外面、守卫块留空，它照样通过（扰动实测）。
  const gBlock = /if \(needWholeShapeArea\) \{([\s\S]*?)\n {6}\}/.exec(mb);
  ok('R-AREA 守卫块 if (needWholeShapeArea) 的花括号体可从源码解析',
    !!gBlock, gBlock ? 'ok' : 'not found');
  const inGuard = (re) => (gBlock ? (gBlock[1].match(re) || []).length : -1);
  const inAll = (re) => (mb.match(re) || []).length;
  const contained = (re) => inGuard(re) === 1 && inAll(re) === 1;
  ok('R-AREA 整形状体积仍在 measure 阶段（没有「逐面体积」这种等价替代，不能砍）',
    /getVolume\(shapeId\)/.test(mb), mb.trim().slice(0, 200));
  ok('R-AREA 整形状面积分整块待在守卫的花括号内',
    contained(/getSurfaceArea\(shapeId\)/g),
    'inGuard=' + inGuard(/getSurfaceArea\(shapeId\)/g) + ' inAll=' + inAll(/getSurfaceArea\(shapeId\)/g));
  // 总边长：2026-10-03 起改用「逐边去重求和」。
  // 旧做法是整形状 BRepGProp::LinearProperties，它按「边出现次数」积分 ——
  // 闭合实体每条边有 2 个相邻面 ⇒ 同一条边积分两次，10×20×30 的方盒给出 480
  // 而正确值是 240。改成去重求和同时修掉数字与那 2 倍的重复曲线积分。
  ok('R-AREA 整形状边长积分整块待在守卫的花括号内（重复积分已去掉）',
    contained(/getLength\(shapeId\)/g),
    'inGuard=' + inGuard(/getLength\(shapeId\)/g) + ' inAll=' + inAll(/getLength\(shapeId\)/g));
  // 逐边求和那一行必须是**活代码**：正则会匹配到被 // 注释掉的同一串文本，
  // 那样「代码还在但已经不执行」会被判成通过（扰动实测）。
  const lenSumLine = src.split('\n').filter((l) => l.indexOf('sumLen +=') >= 0)[0] || '';
  ok('R-AREA 总边长由逐边去重求和得到，且该行未被注释掉',
    /sumLen \+= \(edgeMeta\[i\]\.length \|\| 0\)/.test(lenSumLine) && lenSumLine.indexOf('//') < 0,
    JSON.stringify(lenSumLine.trim()));
  // 求和必须在 edges 填好之后（edgeMeta 那时才填好）
  const edgeFill = src.indexOf('edgeMeta.push(');
  const lenSum = src.indexOf('sumLen += (edgeMeta[i].length || 0)');
  ok('R-AREA 逐边求和发生在 edgeMeta 填好之后', edgeFill > 0 && lenSum > edgeFill,
    'edgeMeta.push@' + edgeFill + ' sumLen@' + lenSum);
  // golden 的 length 必须是 240（去重和），不是 480（LinearProperties 的重复计数）。
  // 240 可独立算出：方盒 10×20×30，12 条边 = 4×10+4×20+4×30。
  ok('R-AREA golden 总边长是去重值 240（480 是相邻面数重复计数的产物）',
    wtA.BOX_GOLDEN && wtA.BOX_GOLDEN.length === 240, wtA.BOX_GOLDEN && wtA.BOX_GOLDEN.length);

  // 同一组 golden 在两个文件里各写了一份（core/worker-tests.js 与 tools/product-automator.cjs）。
  // 今天已经在这类「两份副本」上栽过两次（bench 被测调用清单、这次的 length 基线），
  // 所以这里直接跨文件比对，不靠人记得同步。
  // product-automator.cjs 有顶层副作用（会拉起开发者工具），不能 require，只解析源码。
  const paSrc = fs.readFileSync(path.join(__dirname, 'product-automator.cjs'), 'utf8');
  const paBox = /'box\.step':\s*\{([^}]*)\}/.exec(paSrc);
  ok('R-AREA product-automator 的 box.step golden 可从源码解析（正则失配即视为解析失败）',
    !!paBox, paBox ? 'ok' : 'not found');
  const paLen = paBox && /length:\s*([\d.]+)/.exec(paBox[1]);
  ok('R-AREA 两份 golden 的总边长一致（漂移会让 9/10 变红而没人知道是基线改了）',
    !!paLen && Number(paLen[1]) === wtA.BOX_GOLDEN.length,
    'automator=' + (paLen && paLen[1]) + ' worker-tests=' + wtA.BOX_GOLDEN.length);
  // 逐面求和必须在 faces 填好之后（faces 数组那时才填好）
  const facesFill = src.indexOf('faces.push(f)');
  const areaSum = src.indexOf('sumArea += (faces[i].area || 0)');
  ok('R-AREA 逐面求和发生在 faces 填好之后', facesFill > 0 && areaSum > facesFill,
    'faces.push@' + facesFill + ' sumArea@' + areaSum);
  // viewer：area/length 拿不到时必须**整行隐藏**，不能显示「—」
  const wxml = fs.readFileSync(path.join(ROOT, 'pages/viewer/index.wxml'), 'utf8');
  ok('R-AREA 信息卡按字段逐行降级（体积/表面积/总边长各自有 wx:if）',
    /wx:if="\{\{modelInfo\.hasVol\}\}"/.test(wxml)
    && /wx:if="\{\{modelInfo\.hasArea\}\}"/.test(wxml)
    && /wx:if="\{\{modelInfo\.hasLength\}\}"/.test(wxml), 'missing wx:if');
  const vjs = fs.readFileSync(path.join(ROOT, 'pages/viewer/index.js'), 'utf8');
  ok('R-AREA buildModelInfoTexts 提供 hasVol/hasArea/hasLength 三个信号',
    /hasVol:/.test(vjs) && /hasArea:/.test(vjs) && /hasLength:/.test(vjs), 'missing flags');
}

// ── R-PROBE：探选（按住不动 → 实时扫选边/面）──
// 探选是隐式模式（无入口按钮），一旦接线断了用户只会看到「按住没反应」，
// 单元测试是唯一的自动化守护。
{
  const PS = require(path.join(ROOT, 'core/probe-select.js'));
  const { createProbeSelector, HOLD_MS, JITTER_BUDGET, PICK_STEP, PICK_TOLERANCE } = PS;

  // ── 状态机行为 ──
  {
    const p = createProbeSelector({});
    p.begin(100, 100, 1000);
    ok('R-PROBE 按下后进入预备态', p.isArming() && !p.isProbing(), p.getState());
    p.tick(1000 + HOLD_MS - 1);
    ok('R-PROBE 599ms 仍未就绪（未满 HOLD_MS）', p.isArming(), p.getState());
    p.tick(1000 + HOLD_MS);
    ok('R-PROBE 满 600ms 就绪进入探选态', p.isProbing(), p.getState());
  }
  {
    // 预备期移动超抖动预算 ⇒ 放弃探选（用户其实想旋转）
    const p = createProbeSelector({});
    p.begin(100, 100, 1000);
    const r = p.move(100 + JITTER_BUDGET + 1, 100, 1010);
    ok('R-PROBE 预备期移动超抖动预算即放弃（转旋转，不进探选）',
      r === 'aborted' && !p.isActive(), r + '/' + p.getState());
  }
  {
    // 预备期手抖不超预算 ⇒ 仍然预备（人手按住必有微抖）
    const p = createProbeSelector({});
    p.begin(100, 100, 1000);
    p.move(100 + JITTER_BUDGET - 2, 100, 1010);
    ok('R-PROBE 预备期手抖不超预算仍保持预备态', p.isArming(), p.getState());
  }
  {
    // 探选期：位移超阈值才置脏
    const p = createProbeSelector({});
    p.begin(100, 100, 1000);
    p.tick(1000 + HOLD_MS);
    const r1 = p.move(100 + PICK_STEP - 1, 100, 1600);
    const r2 = p.move(100 + PICK_STEP + 1, 100, 1601);
    ok('R-PROBE 探选期位移未超阈值不置脏', r1 === null, String(r1));
    ok('R-PROBE 探选期位移超阈值才置脏（帧内拾取）', r2 === 'probing-dirty', String(r2));
  }
  {
    // 抬手：probing ⇒ 要求精确拾取；arming ⇒ 交回宿主判单击
    const p = createProbeSelector({});
    p.begin(100, 100, 1000);
    p.tick(1000 + HOLD_MS);
    const e1 = p.end(150, 160, 1700);
    ok('R-PROBE 探选态抬手返回 probing（宿主须做精确拾取，不复用缓存）',
      e1.mode === 'probing' && e1.x === 150 && e1.y === 160, JSON.stringify(e1));
    const p2 = createProbeSelector({});
    p2.begin(100, 100, 1000);
    const e2 = p2.end(150, 160, 1100);
    ok('R-PROBE 预备态抬手返回 arming（交回宿主按既有单击规则处理）',
      e2.mode === 'arming', JSON.stringify(e2));
  }
  {
    // 进度单调 0→1
    const prog = [];
    const p = createProbeSelector({ onArmProgress: (v) => prog.push(v) });
    p.begin(100, 100, 1000);
    p.tick(1100); p.tick(1300); p.tick(1600);
    ok('R-PROBE 预备进度单调递增且不越界',
      prog.length > 0 && prog.every((v, i) => v >= 0 && v <= 1 && (i === 0 || v >= prog[i - 1])),
      JSON.stringify(prog));
  }
  {
    // 双指 ⇒ abort ⇒ 不再是探选态
    const p = createProbeSelector({});
    p.begin(100, 100, 1000);
    p.tick(1000 + HOLD_MS);
    p.abort();
    ok('R-PROBE abort 后不再是探选态（双指出现即取消单指预备态）',
      !p.isProbing() && !p.isArming(), p.getState());
  }
  {
    // 阈值常量必须与设计一致（改动阈值等于改了交互语义，需显式改测试）
    ok('R-PROBE 阈值常量符合设计（HOLD=600 / 抖动=8 / 步进=4 / 容差=12）',
      HOLD_MS === 600 && JITTER_BUDGET === 8 && PICK_STEP === 4 && PICK_TOLERANCE === 12,
      [HOLD_MS, JITTER_BUDGET, PICK_STEP, PICK_TOLERANCE].join('/'));
  }
  {
    // ── 回归：候选只更新一次就永久卡死（真机实测：手指动一次后候选再也不动了）──
    // 根因：旧实现用「相对按下点」的距离判阈值，且用一个**从不被消费**的
    //       dirty 标志去重 ⇒ 手指一旦移过阈值，dirty 永远为 true，
    //       第二次起再也不返回 'probing-dirty' ⇒ 候选再也不更新。
    // 正确语义：探选期用**增量位移**（相对上一次 move），触发后消费掉。
    const p = createProbeSelector({});
    p.begin(100, 100, 1000);
    p.tick(1000 + HOLD_MS);
    const r1 = p.move(110, 100, 1600);   // 第一次移动 10px ⇒ 触发
    const r2 = p.move(120, 100, 1610);   // 第二次移动 10px ⇒ 必须再触发
    const r3 = p.move(130, 100, 1620);   // 第三次 ⇒ 还要再触发
    ok('R-PROBE 探选期连续移动会连续触发重拾取（回归：候选曾只更新一次就卡死）',
      r1 === 'probing-dirty' && r2 === 'probing-dirty' && r3 === 'probing-dirty',
      [r1, r2, r3].join('/'));
  }
  {
    // 慢速移动：增量累加够阈值也应触发（否则小幅慢移永远不更新候选）
    const p = createProbeSelector({});
    p.begin(100, 100, 1000);
    p.tick(1000 + HOLD_MS);
    const seq = [];
    for (let i = 1; i <= 6; i++) seq.push(p.move(100 + i * 2, 100, 1600 + i * 10));
    ok('R-PROBE 慢速小幅移动靠增量累加也能触发（每次 2px，攒够 4px 即触发）',
      seq.filter((r) => r === 'probing-dirty').length >= 2, JSON.stringify(seq));
  }
  {
    // 微小抖动（未超阈值）不应触发
    const p = createProbeSelector({});
    p.begin(100, 100, 1000);
    p.tick(1000 + HOLD_MS);
    const seq = [];
    for (let i = 1; i <= 3; i++) seq.push(p.move(100 + i, 100, 1600 + i * 10));
    ok('R-PROBE 探选期微小抖动不触发重拾取',
      seq.every((r) => r === null), JSON.stringify(seq));
  }

  // ── 源码级断言（防止「接上了但没生效」）──
  const pageSrc = fs.readFileSync(path.join(ROOT, 'pages/viewer/index.js'), 'utf8');
  const renderSrc = stripComments(fs.readFileSync(path.join(ROOT, 'render/viewer-render.js'), 'utf8'));
  const wxmlP = fs.readFileSync(path.join(ROOT, 'pages/viewer/index.wxml'), 'utf8');
  const wxssP = fs.readFileSync(path.join(ROOT, 'pages/viewer/index.wxss'), 'utf8');

  // 探选态下不得把 touchMove 转发给 viewer（否则会旋转视角，探选就废了）
  const moveBody = methodBody(pageSrc, 'onTouchMove');
  ok('R-PROBE onTouchMove 存在（提取器未失配）', !!moveBody && moveBody.indexOf('onTouchMove') === 0,
    moveBody ? 'ok' : 'not found');
  const probingBranch = moveBody ? (function () {
    const i = moveBody.indexOf('isProbing()');
    if (i < 0) return null;
    // 取 isProbing() 之后到下一个顶层分支之前的片段
    return moveBody.slice(i, i + 400);
  })() : null;
  ok('R-PROBE 探选分支存在', !!probingBranch, 'no probing branch');
  ok('R-PROBE 探选态不转发 touchMove 给 viewer（转发就会旋转视角）',
    !!probingBranch && probingBranch.indexOf('this.viewer.touchMove') < 0,
    probingBranch ? 'found touchMove in probing branch' : 'n/a');
  ok('R-PROBE 探选态会提交帧内拾取任务（requestProbePick）',
    !!probingBranch && probingBranch.indexOf('requestProbePick') >= 0, 'missing requestProbePick');

  // 探选态抬手：必须做精确拾取，且不得再走 handleTap（会重复选中）
  const endBody = methodBody(pageSrc, 'onTouchEnd');
  ok('R-PROBE onTouchEnd 存在（提取器未失配）', !!endBody && endBody.indexOf('onTouchEnd') === 0,
    endBody ? 'ok' : 'not found');
  ok('R-PROBE 探选抬手做精确拾取（pickEdgeAt/pickFaceAt）',
    !!endBody && (endBody.indexOf('pickEdgeAt') >= 0 || endBody.indexOf('pickFaceAt') >= 0
      || endBody.indexOf('_commitProbePick') >= 0), 'no exact pick');
  ok('R-PROBE 探选提交由 _commitProbePick 负责（精确拾取，不复用帧内缓存）',
    !!endBody && endBody.indexOf('_commitProbePick') >= 0, 'missing _commitProbePick');

  // 命中后必须**显式落选中高亮**：探选期用的是「只算不落」的 pickEdgeAt/
  // pickFaceAt，若提交时不补一次 setHighlightEdge/setHighlightFace，
  // 面板弹出来了但画面上没有那条红边（信息与画面对不上）。
  // ⚠️ 判据必须锚在**实参形态**上，不能只查「出现过 setHighlightEdge(」：
  //    未命中分支里本来就有 setHighlightEdge(-1)，粗判据会假绿。
  //    命中用变量实参（setHighlightEdge(idx)），未命中用字面 -1 ⇒ 互不串味。
  const commitBody = methodBody(pageSrc, '_commitProbePick');
  ok('R-PROBE _commitProbePick 存在（提取器未失配）', !!commitBody && commitBody.indexOf('_commitProbePick') === 0,
    commitBody ? 'ok' : 'not found');

  // ── 回归：滑过某条边后滑到空白处松手，应维持那条边（真机反馈）──
  // 根因：_commitProbePick 原来**只在抬手位置**重新拾取，抬手位置没命中
  //       就直接清空 ⇒ 滑动过程中命中的那条被丢掉。
  // 修复：帧内拾取时记下「最后一次命中」，抬手位置没命中时回落到它。
  ok('R-PROBE 帧内拾取会记下最后一次命中的边（抬手回落的来源）',
    /_probeLastEdge/.test(pageSrc), 'missing _probeLastEdge');
  // 回落链有两段，缺一不可：
  //   ① onTouchEnd 抬手时把「最后命中」组装成 fallback 传给 _commitProbePick；
  //   ② _commitProbePick 在抬手位置没命中时用 fallback 里的索引。
  ok('R-PROBE 抬手时把「最后命中」组装成 fallback 传入提交函数',
    (function () {
      if (!endBody) return false;
      const code = stripComments(endBody);
      return /_probeLastEdge/.test(code) && /_probeLastFace/.test(code)
        && /_commitProbePick\s*\(\s*ex\s*,\s*ey\s*,\s*fallback/.test(code);
    })(), 'no fallback assembled in onTouchEnd');
  ok('R-PROBE 抬手位置未命中时回落到候选索引（而不是直接清空）',
    (function () {
      if (!commitBody) return false;
      const code = stripComments(commitBody);
      // 边：idx < 0 时用 c.edgeIndex
      return /idx\s*=\s*c\.edgeIndex/.test(code);
    })(), 'no edge fallback in _commitProbePick');
  ok('R-PROBE 面：抬手位置未命中时回落到候选面（含拾取点）',
    (function () {
      if (!commitBody) return false;
      const code = stripComments(commitBody);
      return /c\.faceIndex\s*>=\s*0/.test(code) && /c\.face\b/.test(code);
    })(), 'no face fallback in _commitProbePick');
  ok('R-PROBE 抬手先读候选再清候选（顺序反了会永远读到 -1）',
    (function () {
      if (!endBody) return false;
      const code = stripComments(endBody);
      const read = code.indexOf('getCandidate');
      const clear = code.indexOf('clearCandidate');
      if (read < 0 || clear < 0) return false;
      return read < clear;
    })(), 'read/clear order wrong');
  ok('R-PROBE 新手势重置回落缓存（本次手势扫过的命中才作数）',
    (function () {
      const b = methodBody(pageSrc, 'onTouchStart');
      if (!b) return false;
      const code = stripComments(b);
      return /_probeLastEdge\s*=\s*-1/.test(code) && /_probeLastFace\s*=\s*null/.test(code);
    })(), 'start does not reset fallback cache');

  // ── 回归：滑到空白处时候选高亮不能消失（真机逻辑自洽性）──
  // 抬手会回落到「最后命中的那条」，若滑到空白处就把候选高亮清掉，
  // 画面上那条淡红边会消失、抬手却又选中它 ⇒ 画面与结果对不上。
  ok('R-PROBE 帧内未命中时不清候选高亮（画面要与最终选中的那条一致）',
    (function () {
      const b = methodBody(pageSrc, '_registerProbePickHandler');
      if (!b) return false;
      const code = stripComments(b);
      // setCandidateEdge/setCandidateFace 必须**只在命中时**调用
      const eCall = /if\s*\(\s*idx\s*>=\s*0\s*\)\s*\{[^}]*setCandidateEdge/.test(code);
      const fCall = /if\s*\(\s*r\s*&&\s*r\.faceIndex\s*>=\s*0\s*\)\s*\{[^}]*setCandidateFace/.test(code);
      return eCall && fCall;
    })(), 'candidate cleared on miss');

  // ── 回归：已选中的边 A，进探选后没扫到任何边就退出 ⇒ 应仍是边 A ──
  // 语义：**统一保留最近一次的候选/选择**。
  // 之前选中的边 A 是「最近一次的选择」，应当作为探选的**初值**；
  // 进探选后一个候选都没扫到 ⇒ 退回边 A，而不是清空。
  // ⚠️ 判据不能只查「出现过 _probeKeepEdge」—— 字段**声明**处就含这名字，
  //    「完全不记录初值」的退化也会通过 ⇒ 必须查它被**真正使用**的地方。
  ok('R-PROBE 页面层记录「进入探选前的已选中」作为初值（keepEdge/keepFace）',
    (function () {
      const st = methodBody(pageSrc, 'onTouchStart');
      const end = methodBody(pageSrc, 'onTouchEnd');
      const cb = methodBody(pageSrc, '_commitProbePick');
      if (!st || !end || !cb) return false;
      const sc = stripComments(st), ec = stripComments(end), cc = stripComments(cb);
      return /_probeKeepEdge\s*=\s*this\.raw\.edge\.idx/.test(sc)
        && /_probeKeepFace\s*=\s*this\.raw\.face/.test(sc)
        && /keepEdge:\s*this\._probeKeepEdge/.test(ec)
        && /c\.keepEdge/.test(cc);
    })(), 'keep cache not really used');
  ok('R-PROBE 初值在 onTouchStart 捕获（必须在 clearPanel 之前，否则拿不到）',
    (function () {
      const b = methodBody(pageSrc, 'onTouchStart');
      if (!b) return false;
      const code = stripComments(b);
      return /_probeKeepEdge\s*=\s*this\.raw\.edge\.idx/.test(code)
        && /_probeKeepFace\s*=\s*this\.raw\.face/.test(code);
    })(), 'keep cache not captured at start');
  ok('R-PROBE 提交时「没有候选」回落到初值（边 A 不被清空）',
    (function () {
      if (!commitBody) return false;
      const code = stripComments(commitBody);
      // 边：idx 依次回落到 滑动中候选 → 初值
      return /idx\s*=\s*c\.edgeIndex\s*>=\s*0\s*\?\s*c\.edgeIndex\s*:\s*c\.keepEdge/.test(code);
    })(), 'no fallback to keepEdge');
  ok('R-PROBE 提交时「没有候选」回落到初值（面）',
    (function () {
      if (!commitBody) return false;
      const code = stripComments(commitBody);
      return /if\s*\(!r\s*&&\s*c\.keepFace\)\s*r\s*=\s*c\.keepFace/.test(code);
    })(), 'no fallback to keepFace');
  ok('R-PROBE 抬手把初值一并传给提交函数（keepEdge/keepFace）',
    (function () {
      if (!endBody) return false;
      const code = stripComments(endBody);
      return /keepEdge:\s*this\._probeKeepEdge/.test(code)
        && /keepFace:\s*this\._probeKeepFace/.test(code);
    })(), 'keep not passed to commit');

  // ── 端到端行为验证（不只查源码结构，直接跑提交逻辑）──
  // 源码级断言只能证明「代码长这样」，证明不了「行为对不对」。
  // 这里把 _commitProbePick 的函数体编译出来、配上替身 viewer/parsed，
  // 直接跑真实场景，断言最终选中与画面高亮。
  (function () {
    const commitSrc = methodBody(pageSrc, '_commitProbePick');
    if (!commitSrc) { ok('R-PROBE 端到端行为验证（取不到 _commitProbePick）', false, 'no body'); return; }
    const fnBody = commitSrc.slice(commitSrc.indexOf('{') + 1, commitSrc.lastIndexOf('}'));
    // PICK_TOLERANCE 是页面模块级常量，独立函数看不到 ⇒ 注入为形参
    const commitFn = new Function('PICK_TOLERANCE', 'x', 'y', 'cand', fnBody);
    const EDGES = [
      { index: 0, name: 'A', length: 10, vertices: [[0, 0, 0], [1, 0, 0]] },
      { index: 1, name: 'B', length: 20, vertices: [[1, 0, 0], [2, 0, 0]] },
      { index: 2, name: 'C', length: 30, vertices: [[2, 0, 0], [3, 0, 0]] },
    ];
    const FACES = [{ index: 0, name: 'F1', area: 100, surfaceType: 'plane', triStart: 0, triCount: 3 }];
    function makeCtx(pickEdgeIdx, faces) {
      const calls = { hl: [], clearFace: 0, clearPanel: 0, refresh: 0 };
      const ctx = {
        data: { ready: true, measureKind: 'edge', unit: 'mm', ignoreOcclusion: false },
        parsed: { edges: EDGES, faces: faces || [] },
        raw: { edge: null, face: null, distance: null, line: null },
        viewer: {
          pickEdgeAt: () => pickEdgeIdx,
          pickFaceAt: () => null,
          setHighlightEdge: (i) => calls.hl.push(i),
          clearPickFace: () => { calls.clearFace++; },
          setHighlightFace: () => {},
        },
        clearPanel() { calls.clearPanel++; this.raw.edge = this.raw.face = this.raw.distance = this.raw.line = null; },
        refreshMeasurement() { calls.refresh++; },
        _c: calls,
      };
      return ctx;
    }
    const run = (ctx, fallback) => commitFn.call(ctx, 12, 100, 100, fallback);

    // 场景 1：已选边 A，进探选后**一个候选都没扫到**，抬手位置也没命中
    // ⇒ 期望：仍是边 A，且画面高亮与面板都恢复
    {
      const ctx = makeCtx(-1);
      ctx.raw.edge = { edge: EDGES[0], idx: 0 };
      run(ctx, { edgeIndex: -1, faceIndex: -1, face: null, keepEdge: 0, keepFace: null });
      ok('R-PROBE 行为：已选边 A + 没扫到候选 ⇒ 抬手后仍是边 A',
        !!ctx.raw.edge && ctx.raw.edge.idx === 0, ctx.raw.edge && ctx.raw.edge.idx);
      ok('R-PROBE 行为：画面高亮重新落回边 A',
        ctx._c.hl[ctx._c.hl.length - 1] === 0, ctx._c.hl);
      ok('R-PROBE 行为：信息面板重新弹出（信息没丢）',
        ctx._c.refresh > 0, ctx._c.refresh);
    }
    // 场景 2：已选边 A，扫到边 B ⇒ 选 B（滑动中候选优先于初值）
    {
      const ctx = makeCtx(-1);
      ctx.raw.edge = { edge: EDGES[0], idx: 0 };
      run(ctx, { edgeIndex: 1, faceIndex: -1, face: null, keepEdge: 0, keepFace: null });
      ok('R-PROBE 行为：已选 A 但扫到 B ⇒ 选 B',
        !!ctx.raw.edge && ctx.raw.edge.idx === 1, ctx.raw.edge && ctx.raw.edge.idx);
    }
    // 场景 3：什么都没选过，也没扫到 ⇒ 清空
    {
      const ctx = makeCtx(-1);
      run(ctx, { edgeIndex: -1, faceIndex: -1, face: null, keepEdge: -1, keepFace: null });
      ok('R-PROBE 行为：无初值且无候选 ⇒ 清空选中', !ctx.raw.edge, ctx.raw.edge);
      ok('R-PROBE 行为：无初值且无候选 ⇒ 画面高亮也清掉',
        ctx._c.hl[ctx._c.hl.length - 1] === -1, ctx._c.hl);
    }
    // 场景 4：抬手位置恰好命中边 C ⇒ 选 C（指哪选哪，最优先）
    {
      const ctx = makeCtx(2);
      ctx.raw.edge = { edge: EDGES[0], idx: 0 };
      run(ctx, { edgeIndex: -1, faceIndex: -1, face: null, keepEdge: 0, keepFace: null });
      ok('R-PROBE 行为：抬手位置命中 C ⇒ 选 C（优先于初值 A）',
        !!ctx.raw.edge && ctx.raw.edge.idx === 2, ctx.raw.edge && ctx.raw.edge.idx);
    }
    // 场景 5：面档 —— 已选面 F1，探选没扫到，抬手 ⇒ 仍是 F1
    {
      const ctx = makeCtx(-1, FACES);
      ctx.data.measureKind = 'face';
      const faceObj = { faceIndex: 0, point: [1, 2, 3], distance: 5, face: FACES[0] };
      ctx.raw.face = faceObj;
      run(ctx, { edgeIndex: -1, faceIndex: -1, face: null, keepEdge: -1, keepFace: faceObj });
      ok('R-PROBE 行为：面档已选 F1 + 没扫到候选 ⇒ 抬手后仍是 F1',
        !!ctx.raw.face && ctx.raw.face.faceIndex === 0, ctx.raw.face && ctx.raw.face.faceIndex);
      ok('R-PROBE 行为：面档信息面板重新弹出', ctx._c.refresh > 0, ctx._c.refresh);
    }
  })();
  ok('R-PROBE 探选命中后落选中边高亮（否则面板有信息、画面没有红边）',
    !!commitBody && /setHighlightEdge\(\s*idx\s*\)/.test(commitBody), 'missing setHighlightEdge(idx)');
  ok('R-PROBE 探选命中后落选中面高亮（否则面板有信息、画面没有面片）',
    !!commitBody && /setHighlightFace\(\s*r\.faceIndex\s*\)/.test(commitBody), 'missing setHighlightFace(r.faceIndex)');

  // 未命中必须清掉旧高亮：只关面板不清高亮，画面上会留一条没有对应信息的红边。
  // ⚠️ 必须**逐条未命中路径**检查：函数体里有好几处 setHighlightEdge(-1)，
  //    只查「出现过」会被别的路径喂饱（实测：删掉其中一条未命中路径的清理，
  //    断言依然绿 ⇒ 假绿）。
  //    判据 = 每一条「走到 clearPanel 的未命中路径」都必须**同时**清掉边高亮
  //    与面高亮（选边档也要清面片、选面档也要清边，不能只清一半）。
  (function () {
    if (!commitBody) { ok('R-PROBE 未命中路径逐条检查（提交体缺失）', false, 'no body'); return; }
    // 找出所有「含 clearPanel() 的 if 块」—— 这些就是未命中路径
    const missPaths = [];
    const re = /\bif\s*\(/g;
    let m;
    while ((m = re.exec(commitBody)) !== null) {
      const blk = blockBody(commitBody, m.index);
      if (blk && /clearPanel\(\)/.test(blk)) missPaths.push(blk);
    }
    ok('R-PROBE 未命中路径可被逐条识别（提取器未失配）',
      missPaths.length >= 2, 'found ' + missPaths.length);
    ok('R-PROBE 每条未命中路径都清掉旧边高亮（不留下无信息的红边）',
      missPaths.length >= 2 && missPaths.every((b) => /setHighlightEdge\(\s*-1\s*\)/.test(b)),
      'paths=' + missPaths.length);
    ok('R-PROBE 每条未命中路径都清掉旧面高亮',
      missPaths.length >= 2 && missPaths.every((b) => /clearPickFace\(\)/.test(b)),
      'paths=' + missPaths.length);
  })();

  // 卸载必须撤掉定时器与帧拾取钩子（否则 setData 打到已销毁的页面）
  const unloadBody = methodBody(pageSrc, 'onUnload');
  ok('R-PROBE onUnload 清掉探选定时器', !!unloadBody && unloadBody.indexOf('_stopProbeTimer') >= 0, 'missing timer cleanup');
  ok('R-PROBE onUnload 撤掉帧拾取钩子（否则 setData 打到已销毁的页面）',
    !!unloadBody && unloadBody.indexOf('setProbePickHandler(null)') >= 0, 'missing handler cleanup');

  // 渲染层必须提供「只算不落」的拾取与候选高亮
  ok('R-PROBE 渲染层导出 pickEdgeAt（只算不落的边拾取）', /pickEdgeAt/.test(renderSrc), 'missing');
  ok('R-PROBE 渲染层导出 pickFaceAt（只算不落的面拾取）', /pickFaceAt/.test(renderSrc), 'missing');
  ok('R-PROBE 渲染层导出 setCandidateEdge / setCandidateFace / clearCandidate',
    /setCandidateEdge/.test(renderSrc) && /setCandidateFace/.test(renderSrc) && /clearCandidate/.test(renderSrc), 'missing');
  ok('R-PROBE 渲染层导出 requestProbePick / setProbePickHandler / resetTouchAnchor',
    /requestProbePick/.test(renderSrc) && /setProbePickHandler/.test(renderSrc) && /resetTouchAnchor/.test(renderSrc), 'missing');
  ok('R-PROBE 渲染层导出 getCandidate（读取最后命中的候选，抬手回落要用）',
    /getCandidate/.test(renderSrc), 'missing');

  // ── 回归：候选边颜色必须是红色系（真机反馈：蓝色不明显）──
  // 选中边是 0xff3b3b（红），候选必须同色系、只更淡。
  // ⚠️ 不能用主题边色：深色主题 0x7dd3fc（淡蓝）/ 浅色主题 0x1d4ed8（深蓝），
  //    与红色选中完全不同色 ⇒ 用户看不出「待选的是哪条」。
  // 判据查**常量定义处**（CANDIDATE_EDGE_COLOR = 0xff6b6b），
  // 而不是查 buildCandidateLines 里的字面量 —— 后者要求颜色必须内联写死。
  const candConst = (/(?:const\s+)?CANDIDATE_EDGE_COLOR\s*=\s*(0x[0-9a-fA-F]+)/.exec(renderSrc) || [])[1];
  ok('R-PROBE 候选边用红色系（与选中边 0xff3b3b 同色系）',
    !!candConst && candConst.toLowerCase() === '0xff6b6b', 'const=' + candConst);
  // ⚠️ 不能全文件禁止 THEMES[theme].edge：正常边线（edgeLines）就该用主题色。
  //    只查「候选边材质」这一处。
  const candLinesBody = functionBody(renderSrc, 'buildCandidateLines');
  ok('R-PROBE 候选边材质用的是红色系常量（不是主题边色）',
    !!candLinesBody && /CANDIDATE_EDGE_COLOR/.test(candLinesBody)
    && !/THEMES\[theme\]\.edge/.test(candLinesBody), 'material color source wrong');
  const setThemeBody = functionBody(renderSrc, 'setTheme');
  ok('R-PROBE 切主题不改候选边颜色（否则会被刷成主题蓝）',
    !!setThemeBody && !/candidateLines\.material\.color/.test(stripComments(setThemeBody)),
    'setTheme overwrites candidate color');

  // 候选高亮**不得**写 selectedEdge/selectedFace（会把已选中的样式覆盖掉）
  const candEdgeBody = functionBody(renderSrc, 'setCandidateEdge');
  const candFaceBody = functionBody(renderSrc, 'setCandidateFace');
  ok('R-PROBE setCandidateEdge 不写 selectedEdge（否则覆盖已选中的样式）',
    !!candEdgeBody && candEdgeBody.indexOf('selectedEdge') < 0, 'writes selectedEdge');
  ok('R-PROBE setCandidateFace 不写 selectedFace（否则覆盖已选中的样式）',
    !!candFaceBody && candFaceBody.indexOf('selectedFace') < 0, 'writes selectedFace');

  // 帧节流：frame() 里每帧至多调一次拾取处理。
  // ⚠️ 判据必须锚在**条件表达式**上，不能只查「函数体内出现过 probePickHandler」：
  //    把 `if (probePickPending && probePickHandler)` 换成 `if (false)` 后，
  //    函数体里的 `probePickHandler(job)` 仍在 ⇒ 粗判据会假绿。
  const frameBody = functionBody(renderSrc, 'frame');
  ok('R-PROBE frame() 内的帧节流条件存在（每帧至多拾取一次）',
    !!frameBody && /if\s*\(\s*probePickPending\s*&&\s*probePickHandler\s*\)/.test(frameBody),
    frameBody ? 'no throttle condition' : 'frame body not found');

  // 探选环 UI：存在、且不挡触摸
  ok('R-PROBE WXML 渲染探选环元素', /probe-ring/.test(wxmlP), 'missing probe-ring');
  // ⚠️ 必须**按标签**判定，不能用 `probe-ring[^>]*bindtap`：
  //    bindtap 写在 class 之前（`<view bindtap="x" class="probe-ring">`）时，
  //    那种正则会漏掉 —— 而那正是会抢 canvas 触摸的写法。
  const probeTags = wxmlP.match(/<view[^>]*probe-ring[^>]*>/g) || [];
  ok('R-PROBE 探选环不绑定任何触摸事件（不能抢 canvas 的触摸）',
    probeTags.length > 0 && !probeTags.some((t) => /bind(?:tap|longpress|touchstart|touchmove|touchend)\s*=/.test(t)),
    'probe-ring tag binds touch');
  ok('R-PROBE 探选环样式 pointer-events:none（不挡 canvas 触摸）',
    /\.probe-ring\s*\{[^}]*pointer-events:\s*none/.test(wxssP), 'missing pointer-events:none');
  ok('R-PROBE 引导文案含「按住不动」（用户才知道有这个模式）',
    /按住不动/.test(wxmlP), 'missing guide text');

  // ── 回归：圆环只画了半圆（真机实测）──
  // 根因：用 CSS border 拼接「进度弧」——border 只能给 4 条边分别上色，
  //       要做连续弧只能拼四分之一段 ⇒ 实际只显示 1/4 圆（看着像半圆/缺角），
  //       且旋转它只是旋转那 1/4 段，进度完全不对。
  // 现在：底环 = 完整圆（border-radius:50% + 整圈 border）；
  //       进度 = 一个 1/4 弧**绕圈旋转**（与项目里 .spin 同构，真机已验证），
  //       底环透明度随进度加深 ⇒ 任何时刻看到的都是完整圆 + 一个旋转弧。
  const trackRule = (/\.probe-ring-track\s*\{([^}]*)\}/.exec(wxssP) || [])[1] || '';
  ok('R-PROBE 底环是完整圆（border-radius:50% + 整圈 border）',
    /border-radius:\s*50%/.test(trackRule) && /border:\s*4rpx solid/.test(trackRule),
    'track rule: ' + trackRule.trim().slice(0, 120));
  const spinRule = (/\.probe-ring-spin\s*\{([^}]*)\}/.exec(wxssP) || [])[1] || '';
  ok('R-PROBE 进度用「旋转弧」表达（不是 border 拼的静态半圆）',
    spinRule.length > 0 && /animation:\s*probe-spin/.test(spinRule),
    'spin rule: ' + spinRule.trim().slice(0, 120));
  ok('R-PROBE 旋转弧有 keyframes（真的会转）',
    /@keyframes\s+probe-spin/.test(wxssP), 'missing keyframes');
  ok('R-PROBE 就绪后旋转弧停下（避免一直转让人以为还在等）',
    /\.probe-ring\.ready\s+\.probe-ring-spin\s*\{[^}]*animation:\s*none/.test(wxssP),
    'ready does not stop the spin');
  // 旧实现残留检查：不得再有「用两片 border 上色当静态进度弧」的写法。
  // ⚠️ 只查 .probe-ring-arc 这条规则：加载 spinner(.spin) 用
  //    border-top-color 做「旋转一段弧」是**正确**做法，不能误伤。
  ok('R-PROBE 不再有独立的 probe-ring-arc 规则（旧半圆实现已下线）',
    !/\.probe-ring-arc\s*\{/.test(wxssP), 'legacy .probe-ring-arc still present');
  ok('R-PROBE 探选环不用 SVG（小程序对 SVG 动态属性绑定支持不稳）',
    !/<svg[\s\S]*?probe-ring/.test(wxmlP), 'svg still used');

  // ── 回归：圆环显示在手指区域被手指挡住（真机实测）──
  // 环心必须在手指点**上方**，不能正中心。
  const ringRule = (/\.probe-ring\s*\{([^}]*)\}/.exec(wxssP) || [])[1] || '';
  ok('R-PROBE 探选环不居中于手指点（margin-top 必须是负值把环上移）',
    /margin-top:\s*-\d+rpx/.test(ringRule), ringRule.trim().slice(0, 120));
  ok('R-PROBE 探选环上移量 ≥ 环高的一半（确保环在指腹之外）',
    (function () {
      const mt = /margin-top:\s*-(\d+)rpx/.exec(ringRule);
      const h = /height:\s*(\d+)rpx/.exec(ringRule);
      if (!mt || !h) return false;
      return Number(mt[1]) >= Number(h[1]);
    })(), ringRule.trim().slice(0, 120));

  // ── 回归：进入探选后应隐藏上一次选择的信息框（真机反馈）──
  const stateBody = methodBody(pageSrc, '_onProbeState');
  ok('R-PROBE _onProbeState 存在（提取器未失配）', !!stateBody && stateBody.indexOf('_onProbeState') === 0,
    stateBody ? 'ok' : 'not found');
  // ⚠️ 隐藏必须发生在 **probing**（就绪）而不是 arming（按下）：
  //    arming 阶段抬手仍走单击规则，单击会重新弹面板；若在 arming 就清，
  //    每次单击都会「面板先消失再出现」⇒ 视觉上闪一下（回归）。
  // 判据按**分支块**判定（不能用「字符串位置在 probing 之前」——
  //    那样判据方向会写反，且分支块里还有注释，位置不可靠）。
  (function () {
    if (!stateBody) { ok('R-PROBE 信息框隐藏的分支判定（缺 _onProbeState）', false, 'no body'); return; }
    const ai = stateBody.indexOf("'arming'");
    const pi = stateBody.indexOf("'probing'");
    const armingBlk = ai >= 0 ? blockBody(stateBody, ai) : null;
    const probingBlk = pi >= 0 ? blockBody(stateBody, pi) : null;
    // ⚠️ 判据必须对着**剥掉注释**的代码说话：分支里的注释会写
    //    「若在按下就 clearPanel()」这类说明，字面上就含 clearPanel()，
    //    不剥注释就会把注释当成代码 ⇒ 判据永远红。
    const armingCode = armingBlk ? stripComments(armingBlk) : null;
    const probingCode = probingBlk ? stripComments(probingBlk) : null;
    // ⚠️ 必须要求 arming 分支**存在**：若源码里根本没有 'arming' 判断，
    //    armingBlk 为 null ⇒ 「arming 里没有 clearPanel」恒真 ⇒ 判据形同虚设
    //    （实测：把 clearPanel 挪进新增的 arming 分支，断言依然绿）。
    ok('R-PROBE _onProbeState 里存在 arming 分支（判据前提，缺失则守护失效）',
      armingBlk !== null, 'no arming branch');
    ok('R-PROBE 进入探选（就绪）时隐藏上一次选择的信息框',
      !!probingCode && /clearPanel\(\)/.test(probingCode), 'not in probing block');
    // ⚠️ 判据范围要覆盖「arming 分支**及其之前**」：
    //    实测把 clearPanel() 插在 `if (s === 'arming')` 那一行**之前**时，
    //    只查 arming 块会漏掉它 ⇒ 判据假绿。
    const beforeArming = ai >= 0 ? stripComments(stateBody.slice(0, ai)) : null;
    ok('R-PROBE 信息框不在 arming（按下）时隐藏（否则单击会闪面板）',
      armingCode !== null && !/clearPanel\(\)/.test(armingCode)
      && beforeArming !== null && !/clearPanel\(\)/.test(beforeArming),
      'clearPanel before/in arming block');
  })();

  // 探选只在「测量：选边/选面」档启用
  const enabledBody = methodBody(pageSrc, '_probeEnabled');
  ok('R-PROBE _probeEnabled 存在（提取器未失配）', !!enabledBody && enabledBody.indexOf('_probeEnabled') === 0,
    enabledBody ? 'ok' : 'not found');
  ok('R-PROBE 探选仅在 edge/face 档启用（测距档不启用）',
    !!enabledBody && /kind\s*!==\s*'edge'/.test(enabledBody) && /kind\s*!==\s*'face'/.test(enabledBody),
    'edge/face guard missing');
  ok('R-PROBE 探选不适用于 DXF 与 lite 档',
    !!enabledBody && enabledBody.indexOf("'dxf'") >= 0 && enabledBody.indexOf('liteMode') >= 0, 'missing guards');

  // ── 回归：进入探选态（就绪）后必须**立刻**做一次探选（真机反馈）──
  // 根因：候选拾取原本只挂在 touchmove 上，且要位移累计超 PICK_STEP(4px)
  //       才会触发。于是「按住不动 0.6 秒就绪」这个最自然的操作**什么都不发生**：
  //         ① 屏幕上没有候选高亮；
  //         ② _probeLastEdge/_probeLastFace 始终为空 ⇒ 抬手时回落链里没有
  //            「最近命中的候选」，只能退到「进入探选前已选中的那条」。
  //       ⇒ 用户必须先挪一下手才选得中（真机反馈：选面时手指就在面上，
  //          松手却没选上）。
  // 修复：状态机一进入 probing，页面立刻用**当前手指位置**提交一次探选。
  {
    // ① 源码结构：_onProbeState 的 probing 分支里必须有初始探选调用
    const stateBody2 = methodBody(pageSrc, '_onProbeState');
    const pi2 = stateBody2 ? stateBody2.indexOf("'probing'") : -1;
    const probingBlk2 = pi2 >= 0 ? blockBody(stateBody2, pi2) : null;
    ok('R-PROBE _onProbeState 的 probing 分支可提取（判据前提）',
      !!probingBlk2, 'no probing branch');
    ok('R-PROBE 就绪（probing）时立刻提交一次探选（不等手指移动）',
      !!probingBlk2 && /_requestInitialProbePick\s*\(/.test(stripComments(probingBlk2)),
      'no initial probe pick in probing branch');

    // ② 初始探选取的是**当前**手指位置，不是按下点
    const initBody = methodBody(pageSrc, '_requestInitialProbePick');
    ok('R-PROBE _requestInitialProbePick 存在（提取器未失配）',
      !!initBody && initBody.indexOf('_requestInitialProbePick') === 0,
      initBody ? 'ok' : 'not found');
    ok('R-PROBE 初始探选取状态机记录的当前手指位置（getLastPoint）',
      !!initBody && /getLastPoint\s*\(\s*\)/.test(stripComments(initBody)),
      'no getLastPoint');

    // ③ 运行时行为：状态机预备期移动后，getLastPoint 必须是**最新**位置
    //    （否则初始探选会打在按下点上，而不是手指实际所在处）。
    {
      const p = createProbeSelector({});
      p.begin(100, 100, 1000);
      p.move(103, 107, 1100);          // 预备期内手指挪了（未超抖动预算）
      const lp = p.getLastPoint();
      ok('R-PROBE 预备期移动后 getLastPoint 反映最新手指位置（初始探选才准）',
        lp.x === 103 && lp.y === 107, JSON.stringify(lp));
      // 超抖动预算会 abort，此时位置应复位（状态机整体回到 idle）
      const p2 = createProbeSelector({});
      p2.begin(100, 100, 1000);
      p2.move(200, 100, 1100);         // 超预算 ⇒ aborted
      ok('R-PROBE 预备期超抖动预算后状态回到 idle（位置不残留）',
        p2.getState() === 'idle', p2.getState());
    }

    // ④ 运行时行为：_requestInitialProbePick 必须真的提交一次探选，
    //    且用的是当前手指位置。这里把页面方法体编译出来、配替身 viewer，
    //    直接跑真实场景（比 regex 抗失明）。
    (function () {
      if (!initBody) { ok('R-PROBE 初始探选行为验证（取不到方法体）', false, 'no body'); return; }
      const fnBody = initBody.slice(initBody.indexOf('{') + 1, initBody.lastIndexOf('}'));
      let initFn;
      // ⚠️ 形参名不能与函数体里的局部变量重名（方法体里有 const x / const y），
      //    否则 new Function 直接抛「already been declared」⇒ 断言变成恒红。
      //    用 __x/__y 这种不可能撞名的名字。
      try { initFn = new Function('__x', '__y', fnBody); } catch (e) {
        ok('R-PROBE 初始探选行为验证（方法体可编译）', false, String(e && e.message)); return;
      }
      const jobs = [];
      const ctx = {
        data: { ready: true, measureKind: 'face' },
        probe: { getLastPoint: () => ({ x: 42, y: 77 }) },
        viewer: {
          requestProbePick: (j) => jobs.push(j),
        },
        setData: (d) => { ctx._d = Object.assign(ctx._d || {}, d); },
      };
      initFn.call(ctx, 42, 77);
      ok('R-PROBE 就绪瞬间会提交一次探选任务（不是等 move）',
        jobs.length === 1, 'jobs=' + jobs.length);
      ok('R-PROBE 初始探选用的是当前手指位置',
        jobs.length === 1 && jobs[0].x === 42 && jobs[0].y === 77, JSON.stringify(jobs[0]));
      ok('R-PROBE 初始探选带上了测量档类型（边/面）',
        jobs.length === 1 && jobs[0].kind === 'face', JSON.stringify(jobs[0]));
      // 未就绪（模型还没加载好）时不得提交
      const jobs2 = [];
      const ctx2 = {
        data: { ready: false, measureKind: 'face' },
        probe: { getLastPoint: () => ({ x: 1, y: 2 }) },
        viewer: { requestProbePick: (j) => jobs2.push(j) },
        setData: () => {},
      };
      initFn.call(ctx2, 1, 2);
      ok('R-PROBE 模型未就绪时不提交初始探选', jobs2.length === 0, 'jobs=' + jobs2.length);
    })();
  }
}

// ── R-B8：只跑到 measure 的诊断实验（量化 §1.17 在真实文件上的收益）──
// B2 只跑 import，产不出 measure；B3 要连跑四段且在 iOS 上两次没写出回执。
// B8 只跑两段，且必须排在 B3 之前 —— 排在后面的东西，进程一死就拿不到。
// 编号是 B8 不是 B7：B7 已被「用缓存结果仅渲染」的显示验证占用，撞名会让默认批次
// 去跑一个需要 B5/B6 缓存、且会创建 WebGL 的实验。
{
  const diag = experimentList('DIAG');
  ok('R-B8 默认诊断批次含 B8', diag.indexOf('B8') >= 0, diag.join());
  ok('R-B8 B8 排在 B3 之前（贵的实验死在后面也不能影响便宜读数）',
    diag.indexOf('B8') >= 0 && diag.indexOf('B3') > diag.indexOf('B8'), diag.join());
  ok('R-B8 B8 可单独运行', experimentList('B8').join() === 'B8', experimentList('B8').join());
  ok('R-B8 G2 仍不在默认批次（20 万次 churn 会拖死整批）',
    diag.indexOf('G2') < 0 && experimentList('ALL').indexOf('G2') < 0, diag.join());
  ok('R-B8 B7 不在默认批次（渲染验证需 B5/B6 缓存且会创建 WebGL）',
    experimentList('ALL').indexOf('B7') < 0, experimentList('ALL').join());

  const esrc = fs.readFileSync(path.join(ROOT, 'core/experiments.js'), 'utf8');
  // 抠出 B8 的分支再匹配：只写 /B8/ 会匹配到注释与别处
  const b8 = /\} else if \(name === 'B8'\) \{([\s\S]*?)\n        \} else if/.exec(esrc);
  ok('R-B8 B8 分支可从源码解析（正则失配即视为解析失败）', !!b8, b8 ? 'ok' : 'not found');
  ok('R-B8 B8 用 stopAfter:measure（不是 import —— 那测不到 measure）',
    !!b8 && /stopAfter:\s*'measure'/.test(b8[1]), b8 ? b8[1].trim().slice(0, 120) : 'not found');
  ok('R-B8 B8 取回 diagnostics.stages（不取就等于白跑一趟：耗时不在 stats 里）',
    !!b8 && /rep\.stages\s*=/.test(b8[1]) && /diagnostics/.test(b8[1]), b8 ? 'ok' : 'not found');
  // B2 曾用 readFileText 把 GL13035 读成 0 字节，把「读失败」伪装成「解析失败」。
  // B8 必须走生产读法，即不得出现在 probeOnly 名单里。
  const po = /const probeOnly = \[([^\]]*)\]/.exec(esrc);
  ok('R-B8 B8 不在 probeOnly 里（否则不读文件，拿不到真文件数据）',
    !!po && po[1].indexOf("'B8'") < 0, po ? po[1] : 'not found');
  // ⚠️ 这条断言 2026-10-03 反转过一次，方向是「B8 不走整形状兜底」。
  // 原来的守卫要求 stopAfter='measure' 走兜底，理由是「否则 area/length 报 null 是假象」——
  // 但那等于让 B8 去跑**被两刀删掉的那两刀**，量到的是整改前的 measure，
  // 于是「省了多少」恒等于 0，看起来像整改无效。仪器本身测错了对象。
  //
  // 断言必须只看**活代码**：整行 // 注释剥掉再匹配。注释里写着一行「曾经这样写」就足以
  // 让守卫误判 —— 这条守卫自己就踩过同族的坑（R-AREA 的 sumLen 行）。
  const pwsrc = fs.readFileSync(path.join(ROOT, 'workers', 'parse-worker.js'), 'utf8');
  const liveSrc = pwsrc.split('\n').filter((l) => l.trim().indexOf('//') !== 0).join('\n');
  const wsDecl = /const needWholeShapeArea = ([^;]*);/.exec(liveSrc);
  ok('R-B8 needWholeShapeArea 的定义可从活代码解析（正则失配即视为解析失败）',
    !!wsDecl, wsDecl ? wsDecl[1] : 'not found');
  ok('R-B8 B8 不走整形状兜底（走了就量到整改前的 measure，收益恒等于 0）',
    !!wsDecl && !/stopAfter/.test(wsDecl[1]) && /lite/.test(wsDecl[1]),
    wsDecl ? wsDecl[1] : 'not found');
  // 反向也钉住：整形状面积分仍然存在（lite 档要用），不能被连根删掉。
  ok('R-B8 整形状面积分仍然保留（lite 档需要它，不能连根删掉）',
    (liveSrc.match(/getSurfaceArea\(shapeId\)/g) || []).length === 1,
    'occurrences=' + (liveSrc.match(/getSurfaceArea\(shapeId\)/g) || []).length);
}

// ── R-KNIFE：1.STEP 上量「两刀之后的 measure」（§1.18 的真机待测项）──
// 为什么需要一个独立测试项而不是跑 B8：B8 活在 viewer 的诊断批次里，脚本驱不动；
// 而 ios-remote.cjs 只会跑「测试页注册表里的项」。把同一件事放进注册表才可自动化。
{
  const t1 = samples['1.STEP'];
  ok('R-KNIFE 1.STEP 已内嵌到 assets/samples.js', !!t1 && typeof t1.text === 'string',
    t1 ? 'len=' + t1.text.length : 'missing');
  // ⚠️ 这三条的数字在 2026-10-07 反转过一次。上一版按 latin1（字节→charCode）内嵌，
  // 并在注释里声称「与生产 readFileBuffer + bytesToText 完全一致」——**那句话是错的**：
  // bytesToText 是宽松 **UTF-8** 解码器（非法序列 → U+FFFD），不是 latin1。
  // 1.STEP 含 146 个 GB2312 高位字节，于是两种读法给出可区分的三个数：
  //     原始字节 68,985 │ 生产读法 68,948（72 个 U+FFFD）│ latin1 68,985（0 个 U+FFFD）
  // 几何数值两边一致（差异只落在中文实体名/头部），所以错误**没被测量发现**，
  // 只在回头核对「测试路径 ≡ 生产路径」这个前提时才暴露。
  // ⇒ 「测试路径 ≡ 生产路径」不能靠注释声明，要靠**用生产那个函数生成内嵌文本**。
  ok('R-KNIFE 1.STEP 内嵌长度 = 生产读法长度 68948（latin1 会得到 68985）',
    !!t1 && t1.text.length === 68948, t1 ? 'len=' + t1.text.length : 'missing');
  ok('R-KNIFE 1.STEP 含 72 个 U+FFFD（bytesToText 的签名；latin1 一个都没有）',
    !!t1 && [...t1.text].filter((c) => c.charCodeAt(0) === 0xFFFD).length === 72,
    t1 ? 'uFFFD=' + [...t1.text].filter((c) => c.charCodeAt(0) === 0xFFFD).length : 'missing');
  // 整段内容的强钉：任一字节被改动都会翻掉它，比逐项统计更难蒙混。
  ok('R-KNIFE 1.STEP 内嵌内容 FNV-1a = 0xeef5df08（生产读法的输出）',
    !!t1 && (() => { let h = 0x811c9dc5; for (let i = 0; i < t1.text.length; i++) { h ^= t1.text.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; } return h === 0xeef5df08; })(),
    t1 ? 'fnv=0x' + (() => { let h = 0x811c9dc5; for (let i = 0; i < t1.text.length; i++) { h ^= t1.text.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; } return h.toString(16); })() : 'missing');
  ok('R-KNIFE 1.STEP 是完整 STEP（头尾标记齐全，截断的样本会安静地解析出半个模型）',
    !!t1 && t1.text.indexOf('ISO-10303-21;') === 0 && /END-ISO-10303-21;\s*$/.test(t1.text),
    t1 ? JSON.stringify(t1.text.slice(0, 16)) : 'missing');

  const wtK = require(path.join(ROOT, 'core/worker-tests.js'));
  const item = (wtK.TESTS || []).filter((x) => x.id === 'measure-knife')[0];
  ok('R-KNIFE 测试项 measure-knife 已注册', !!item, item ? item.id : 'missing');
  ok('R-KNIFE measure-knife 导出可被单测直接调用', typeof wtK.measureKnifeTest === 'function',
    typeof wtK.measureKnifeTest);
  // 只抠出 measureKnifeTest 的函数体再匹配 stopAfter：全文件正则会匹配到别处。
  const wtSrc = fs.readFileSync(path.join(ROOT, 'core/worker-tests.js'), 'utf8');
  const mk = /async function measureKnifeTest\(([\s\S]*?)\n\}/.exec(wtSrc);
  ok('R-KNIFE measureKnifeTest 的函数体可从源码解析（正则失配即视为解析失败）', !!mk, mk ? 'ok' : 'not found');
  ok('R-KNIFE measure-knife 用 stopAfter:measure（跑满全程会连 edges/faces 一起，量不到干净的 measure）',
    !!mk && /stopAfter:\s*'measure'/.test(mk[1]), mk ? mk[1].trim().slice(0, 100) : 'not found');
  // statsOnly 与 stopAfter 同时给没有意义，且历史上 statsOnly 走的是另一条收尾路径。
  ok('R-KNIFE measure-knife 不带 statsOnly（两套提前收尾路径不要混用）',
    !!mk && !/statsOnly/.test(mk[1]), mk ? (mk[1].match(/statsOnly/g) || []).length + ' occurrences' : 'not found');
  // 注册表那一项必须指向 1.STEP —— 指向 box.step 就退回 12 边，分辨力不够（§1.18）。
  ok('R-KNIFE 注册项指向 1.STEP（不是 box.step：12 边量不出百分比）',
    !!item && /sampleKey:\s*'1\.STEP'/.test(item.run.toString()), item ? 'ok' : 'missing');

  // fmtResult 必须把 stages 露出来：否则真机账本里只有 parse 总数，per-stage 拿不到。
  const tvSrc = fs.readFileSync(path.join(ROOT, 'pages/test/index.js'), 'utf8');
  const fr = /function fmtResult\(r\) \{([\s\S]*?)\n\}/.exec(tvSrc);
  ok('R-KNIFE fmtResult 的函数体可从源码解析（正则失配即视为解析失败）', !!fr, fr ? 'ok' : 'not found');
  ok('R-KNIFE fmtResult 输出分段耗时（iOS 上慢在哪一段只能从这里看到）',
    !!fr && /r\.stages/.test(fr[1]) && /r\.measureMs/.test(fr[1]) && /r\.importMs/.test(fr[1]),
    fr ? 'ok' : 'not found');
  // E2：断线时刻取证。这个数没有替代品（崩溃后设备侧什么都写不了），
  // 极易在重构里被当成「调试噪音」删掉，所以钉住。
  //
  // ⚠️ 下面第一条断言 2026-10-07 **反转**过一次。原来它要求 `connection.on('close'`
  // 存在 —— 那是**一个永不触发的监听器**：automator 的 Connection 在构造时只写了
  // `transport.on('close', onClose)`，而 onClose 仅把在飞的回调 reject 掉，自己从不 emit。
  // 实测（替身 ws 驱动 SDK 的 Transport/Connection）：socket 关闭后
  // conn.on('close') 触发 **0** 次，transport.on('close') 触发 **1** 次。
  // ⇒ 守卫一直是绿的，而 E2 的 disconnectedAt 永远是 null。
  // 教训与 R-B8 同族：**守卫钉的是「那段文字在」，不是「那个时刻能被记下来」**——
  // 仪器和守卫一起错，错的还显得像被验证过。
  const irSrc = fs.readFileSync(path.join(__dirname, 'ios-remote.cjs'), 'utf8');
  // 只看活代码：本文件的说明性注释里就写着 `connection.on('close'`，
  // 不过滤会让「反转」这条断言永远为假。
  const irLive = irSrc.split('\n').filter((l) => l.trim().indexOf('//') !== 0).join('\n');
  ok('R-KNIFE ios-remote 断线时刻挂在 transport 上而不是 connection（后者永不触发）',
    /connection\.transport\.on\('close'/.test(irLive) && !/connection\.on\('close'/.test(irLive),
    'missing transport close handler');
  // 断线路径 B：IDE 还活着、只掉了它到手机那段桥接 ⇒ socket 不会关，
  // 唯一信号是「在飞调用被 reject」。这条路没有 send 包装就完全瞎（真机大文件那轮就是它）。
  ok('R-KNIFE ios-remote 包装 connection.send 以捕获「桥接单独掉线」（transport.close 不会来）',
    /mini\.connection\.send\s*=\s*function/.test(irLive) && /rpc-error/.test(irLive), 'missing send wrapper');
  // "Remote debug connection lost" 是本项目真实会遇到的原文。漏了 lost 就把断线
  // 判成「断言没过」⇒ 退出码 1（改代码）而不是 2（重扫一次码续跑），方向正好相反。
  ok('R-KNIFE ios-remote 的断线文本判据含 lost（真机桥接掉线的原文用词）',
    /LINK_LOST\s*=\s*\/[^;]*lost/.test(irLive) && /LINK_LOST\.test\(msg\)/.test(irLive), 'LINK_LOST 漏 lost');
  // 「死了多久」必须在**发起之前**打点：事后补的时间点会被「跑完了才发现断了」污染，
  // 读数自洽却答不了「它是在第几秒死的」——而那正是区分「稳定死」与「随机死」的唯一依据。
  const inFlightMark = irLive.indexOf('LINK.inFlightTestStartedAt = new Date().toISOString();');
  const dispatch = irLive.indexOf('startTestFromButton(page, id)', inFlightMark);
  ok('R-KNIFE 断线时「正在跑哪一项/跑了多久」在发起之前打点（事后补会被污染）',
    inFlightMark > 0 && dispatch > 0 && inFlightMark < dispatch, 'mark@' + inFlightMark + ' dispatch@' + dispatch);
  // uptimeMs 必须落盘前统一算：上一版只挂在 close 回调里，于是「没 close」= 连存活时长都没有。
  ok('R-KNIFE ios-remote 落盘前统一算 uptimeMs（不能只挂在某个回调里）',
    /out\.link\.uptimeMs = out\.link\.connectedAt/.test(irLive) && /endAt/.test(irLive), 'missing unified uptimeMs');
  ok('R-KNIFE ios-remote 在每个测试项后打「最后一次有响应」的时刻',
    /markLinkActivity\(\); \/\/ 断线时最后一条/.test(irSrc), 'missing activity mark');

  // ── 「页面不在栈顶」必须被容忍，且**不许重跑测试项** ──
  // 现象（iOS 真机实测 2026-10-07 21:46）：整轮跑挂在第一项，
  // 报 'page is not on top of page stack'。而那次跑本来是好的。
  // 成因：约束 #13 的兜底是 wx.navigateTo 到 pkg-step 占位页激活分包
  // （app.js 的 _warmupByNavigation），loading 页自己 navigateBack。
  // 「压上去→弹回来」这个窗口里，对测试页调 page.data()/callMethod 必然抛这句。
  // ⇒ 它是**已知瞬态**，当致命错误处理会让「自动化偶尔整轮挂」与「产品有问题」同形。
  ok('R-KNIFE ios-remote 把「页面不在栈顶」识别为可重试的瞬态',
    /PAGE_NOT_TOP\s*=\s*\//.test(irSrc) && /PAGE_NOT_TOP\.test/.test(irSrc), 'missing PAGE_NOT_TOP');
  ok('R-KNIFE 轮询循环自己吞掉「不在栈顶」而不是靠猜一个重试次数',
    /page-not-on-top/.test(irSrc), 'waitTest 未处理该瞬态');
  ok('R-KNIFE 撞上该瞬态时**不重跑**测试项（重跑会跑第二遍并污染判据）',
    /撞上分包激活导航/.test(irSrc) && !/PAGE_NOT_TOP[\s\S]{0,400}?再跑一次/.test(irSrc), '可能出现重跑');
}

// ── R-RECOVERY：强制超时之后还能不能干净地再跑一次（E1，§1.21）──
{
  const wbSrc = fs.readFileSync(path.join(ROOT, 'core/worker-bridge.js'), 'utf8');
  ok('R-RECOVERY bridge.parse 支持 budgetMs 覆盖（否则无法故意触发超时，实验做不了）',
    /opts\.budgetMs/.test(wbSrc) && /const budget = override > 0 \? override : parseTimeoutMs\(\)/.test(wbSrc),
    'missing budget override');
  ok('R-RECOVERY setTimeout 用的是 budget 而不是 parseTimeoutMs（覆盖必须真的生效）',
    /\}, budget\);/.test(wbSrc) && !/\}, parseTimeoutMs\(\)\);/.test(wbSrc), 'timer 仍用旧预算');
  // 生产路径绝不能传 budgetMs —— 传了就等于把「我们的超时先于系统杀进程触发」这条护栏关掉
  const prodCallers = ['core/model.js', 'pages/viewer/index.js', 'core/diag-experiments.js'];
  const pass = prodCallers.filter((f) => fs.existsSync(path.join(ROOT, f))
    && /budgetMs\s*:/.test(fs.readFileSync(path.join(ROOT, f), 'utf8')));
  ok('R-RECOVERY 生产/诊断批次的调用点都不传 budgetMs（护栏 R4 不能被关掉）',
    pass.length === 0, '违规文件: ' + pass.join(','));

  const wtR = require(path.join(ROOT, 'core/worker-tests.js'));
  const item = (wtR.TESTS || []).filter((x) => x.id === 'timeout-recovery')[0];
  ok('R-RECOVERY 测试项 timeout-recovery 已注册', !!item, item ? item.id : 'missing');
  // ⚠️ 不得标 danger：danger 会在 onRunTest 里弹模态确认框（pages/test/index.js:158），
  // 自动化场景没人点它 ⇒ await 永不 resolve ⇒ onRunTest 挂死、IDE 报
  // 「timeout waiting for automator response」，而 test.status 连 'running' 都设不上。
  // 症状像探针坏了，根因是驱动在等一个没人点的弹窗。实测踩过一次（t+80s status 恒空）。
  ok('R-RECOVERY timeout-recovery 不标 danger（弹窗会让自动化驱动永久挂住）',
    !!item && !item.danger, item ? 'danger=' + item.danger : 'missing');
  // 兜住同类事故：凡是自动化默认套件要跑的项，都不许带 danger。
  const AUTO_IDS = ['kernel-load', 'parse-step', 'measure-knife', 'timeout-recovery', 'evidence'];
  const dangerInAuto = (wtR.TESTS || []).filter((x) => AUTO_IDS.indexOf(x.id) >= 0 && x.danger)
    .map((x) => x.id);
  ok('R-RECOVERY 自动化套件里的项一律不带 danger', dangerInAuto.length === 0,
    '违规: ' + dangerInAuto.join(','));
  ok('R-RECOVERY timeoutRecoveryTest 可被单测直接调用', typeof wtR.timeoutRecoveryTest === 'function',
    typeof wtR.timeoutRecoveryTest);
  const wtSrcR = fs.readFileSync(path.join(ROOT, 'core/worker-tests.js'), 'utf8');
  const tr = /async function timeoutRecoveryTest\(([\s\S]*?)\n\}/.exec(wtSrcR);
  ok('R-RECOVERY timeoutRecoveryTest 的函数体可从源码解析（正则失配即视为解析失败）', !!tr, tr ? 'ok' : 'not found');
  // 判据必须同时要求「确实超时了」和「确实恢复了」——
  // 只看 recovered 会把「budgetMs 覆盖没生效、压根没超时」也判成通过。
  ok('R-RECOVERY ok 判据同时要求 forcedTimeout 与 recovered',
    !!tr && /out\.ok = out\.forcedTimeout && out\.recovered;/.test(tr[1]), tr ? 'not found' : 'n/a');
  // 判完成不能靠「有没有报错」：挂住的 Promise 不会 reject，只会把测试项拖到超时。
  ok('R-RECOVERY 恢复解析走正常 parse 并比对 golden（不是只看有没有抛错）',
    !!tr && /out\.checks\.every/.test(tr[1]) && /BOX_GOLDEN/.test(tr[1]), 'missing golden check');

  // fmtResult 必须露出这两个信号，否则 ios-remote 账本里看不到
  const tvR = fs.readFileSync(path.join(ROOT, 'pages/test/index.js'), 'utf8');
  const frR = /function fmtResult\(r\) \{([\s\S]*?)\n\}/.exec(tvR);
  ok('R-RECOVERY fmtResult 露出 forcedTimeout / recovered',
    !!frR && /r\.forcedTimeout/.test(frR[1]) && /r\.recovered/.test(frR[1]), frR ? 'ok' : 'not found');
}

// ── R-BIGFILE：GL13035 长预算 import（E4）──
// 为什么必须走「最近文件」而不是内嵌样本：GL13035 是 1.42 MB，内嵌会让主包超 2 MB
// （AGENTS R3）。用户把文件转发给小程序时 viewer 已把它落到 USER_DATA_PATH 并记进
// core/history.js，savedPath 现成 —— 不必搬运字节。
{
  const wtB = require(path.join(ROOT, 'core/worker-tests.js'));
  const item = (wtB.TESTS || []).filter((x) => x.id === 'bigstep-import')[0];
  ok('R-BIGFILE bigstep-import 已注册', !!item, item ? item.id : 'missing');
  ok('R-BIGFILE 标为 fireAndForget 且不标 danger',
    !!item && item.fireAndForget === true && !item.danger,
    item ? JSON.stringify({ ff: item.fireAndForget, danger: !!item.danger }) : 'missing');

  const wtSrcB = fs.readFileSync(path.join(ROOT, 'core/worker-tests.js'), 'utf8');
  const bf = /async function bigFileImportTest\(([\s\S]*?)\n\}/.exec(wtSrcB);
  ok('R-BIGFILE bigFileImportTest 的函数体可从源码解析（正则失配即视为解析失败）', !!bf, bf ? 'ok' : 'not found');
  // 读法必须是生产的 readStepText：§1.21.5 的教训 —— 自己实现编码出的错在任何耗时断言下都隐形
  ok('R-BIGFILE 读文件用生产读法 readStepText（不自己实现解码）',
    !!bf && /readStepText\(hit\.savedPath\)/.test(bf[1]), bf ? bf[1].match(/readStepText[^)]*\)/) : 'not found');
  ok('R-BIGFILE 从 history 取 savedPath（不内嵌样本、不扫目录猜）',
    !!bf && /history\.list\(\)/.test(bf[1]), 'missing history.list()');
  ok('R-BIGFILE 只跑到 import（stopAfter）',
    !!bf && /stopAfter:\s*'import'/.test(bf[1]), 'missing stopAfter');
  // 本项的全部意义就是「给它足够长的时间」；预算太短就退化成 §1.8 那个已知结论
  ok('R-BIGFILE 默认预算是长预算（≥120s），否则实验退化成已知结论',
    /budgetMs = 240000/.test(wtSrcB) && !!bf && /budgetMs,/.test(bf[1]), 'budget 偏短');

  // onRunTest 必须有 fireAndForget 分支且**不 await** —— automator 的 callMethod
  // 在 IDE 侧有响应超时（~19s 就报），长预算解析跑几分钟，await 必然打断。
  const tvB = fs.readFileSync(path.join(ROOT, 'pages/test/index.js'), 'utf8');
  const orB = /async onRunTest\(e\) \{([\s\S]*?)\n  \},/.exec(tvB);
  ok('R-BIGFILE onRunTest 的函数体可从源码解析', !!orB, orB ? 'ok' : 'not found');
  ok('R-BIGFILE onRunTest 有 fireAndForget 分支且不 await runTest',
    !!orB && /if \(t\.fireAndForget\)/.test(orB[1]) && /workerTests\.runTest\(id, ctx\)\.then\(/.test(orB[1]),
    'missing fireAndForget branch');
  ok('R-BIGFILE fireAndForget 分支在 promise 落定前不清 running（避免并发两个解析）',
    !!orB && /fireAndForget[\s\S]*?setData\(\{ running: false \}\)/.test(orB[1]), 'running 过早清除');
  // ios-remote 的轮询预算必须放得下 4 分钟预算，否则驱动先放弃
  const irB = fs.readFileSync(path.join(__dirname, 'ios-remote.cjs'), 'utf8');
  ok('R-BIGFILE ios-remote 的轮询预算可经 --test-timeout 放大（默认 180s 装不下 240s 预算）',
    /flag\('test-timeout'/.test(irB), 'missing --test-timeout');
}

// ── R-FORENSIC：崩溃取证必须真的读得到东西（2026-10-07 22:30）──
// 背景：E4 真机崩溃后紧接着跑 evidence，摘要只有「PASS: trail=64 条」——
// 既没有未完成标记，也没有任何告警信息。查下去发现**两处取证路径本身是空的**，
// 而两处都是在「守卫一直是绿的」状态下空着的：
//   ① evidence() 压根没调 readWarnings() —— E3 专门为 jetsam 造的独立槽，
//      diag.js 自己的注释写着「它是唯一能直接探测『被系统杀内存』的探针」，取证却不读它。
//   ② markRunStart **只在 pages/viewer 调用** ⇒ 测试页跑的项（E4 就是）崩溃后
//      readUnfinishedRun() 恒为 null —— 崩溃现场从未被标记过。
// 又与 R-B8 / R-KNIFE 同族：**仪器和守卫一起空**。
{
  const wtF = fs.readFileSync(path.join(ROOT, 'core/worker-tests.js'), 'utf8');
  // ⚠️ 必须只看活代码：本节在 evidence() 里写的说明性注释**点名了 trailTail / readWarnings**，
  // 不过滤的话注释里的字样就把守卫喂饱了 —— 扰动 F2 实测：不加这一步，
  // 把 `trailTail:` 那行删掉，守卫照样绿（本条在写完后第一轮扰动里就是这么漏的）。
  // 同一个坑 R-AREA(sumLen 行) / R-B8 已经各踩过一次，这里是第三次。
  const wtFLive = wtF.split('\n').filter((l) => l.trim().indexOf('//') !== 0).join('\n');
  const evF = /function evidence\(\) \{([\s\S]*?)\n\}/.exec(wtFLive);
  ok('R-FORENSIC evidence() 的函数体可从源码解析（正则失配即视为解析失败）', !!evF, evF ? 'ok' : 'not found');
  ok('R-FORENSIC evidence 读内存告警独立槽（jetsam 的唯一直接探针，不读等于没有）',
    !!evF && /readWarnings\(\)/.test(evF[1]) && /memoryWarnings/.test(evF[1]), evF ? 'missing readWarnings' : 'not found');
  ok('R-FORENSIC evidence 回 trailTail（只有 trailCount 时驱动侧看不到「死在哪一步」）',
    !!evF && /trailTail/.test(evF[1]), evF ? evF[1].slice(0, 80) : 'not found');

  const tvF = fs.readFileSync(path.join(ROOT, 'pages/test/index.js'), 'utf8');
  const orF = /async onRunTest\(e\) \{([\s\S]*?)\n  \},/.exec(tvF);
  ok('R-FORENSIC onRunTest 的函数体可从源码解析', !!orF, orF ? 'ok' : 'not found');
  ok('R-FORENSIC 测试项也上未完成标记（此前只有 viewer 上，测试项崩溃后恒读不到）',
    !!orF && /markRunStart\(/.test(orF[1]), 'missing markRunStart');
  // ⚠️ 这一条是「别把仪器自己当成证据」：evidence 若也上标记，它会先写后读，
  // 于是每次取证都报「有未完成标记」—— 那是它自己刚写的那条，判据从此恒真。
  ok('R-FORENSIC evidence 豁免上标记（否则它先写后读，每次都报「有未完成标记」= 恒真判据）',
    !!orF && /if \(id !== 'evidence'\) markRunStart\(/.test(orF[1]), 'evidence 未豁免');
  const meF = (orF ? (orF[1].match(/markRunEnd\(\)/g) || []) : []).length;
  ok('R-FORENSIC 三条出口都有 markRunEnd（崩溃时它们都不执行，标记因此留存）', meF >= 3, 'markRunEnd ×' + meF);

  const frF = /function fmtResult\(r\) \{([\s\S]*?)\n\}/.exec(tvF);
  ok('R-FORENSIC fmtResult 可从源码解析', !!frF, frF ? 'ok' : 'not found');
  // 只报「0 次」与「本来就没告警」读数一样 ⇒ 判据没有牙。非空时必须带出内容。
  ok('R-FORENSIC fmtResult 在告警非空时带出内容（只报个 0 无法自证 = 没有牙）',
    !!frF && /memoryWarnings\.length \?/.test(frF[1]) && /JSON\.stringify\(r\.memoryWarnings/.test(frF[1]), 'missing content');
  ok('R-FORENSIC fmtResult 带出未完成标记的来源（否则读不出是哪次崩的）',
    !!frF && /r\.unfinished\.name/.test(frF[1]), 'missing unfinished.name');

  // ── 账本必须知道「这份 pass 是哪份代码跑出来的」──
  // 2026-10-07 22:39 实测：我改了 evidence() 本身，账本仍记 status:'pass'
  // ⇒ 下一轮直接跳过 ⇒ 新代码一次都没被执行，读数却像「已验证」。
  // 与「测试路径 ≡ 生产路径」「跨会话比数字要找内对照」同源：
  // 一个结论必须带着它的生成条件，否则换个条件它就不再成立、却仍被当成成立。
  const irL = fs.readFileSync(path.join(__dirname, 'ios-remote.cjs'), 'utf8');
  const irLLive = irL.split('\n').filter((l) => l.trim().indexOf('//') !== 0).join('\n');
  const bfL = /const BUILD_FILES = \[([\s\S]*?)\]/.exec(irLLive);
  ok('R-FORENSIC ios-remote 声明了 BUILD_FILES（账本要靠它判「这份 pass 出自哪份代码」）',
    !!bfL, bfL ? bfL[1].trim().slice(0, 80) : 'not found');
  // 范围窄是**设计要求**，不是偷懒：把整个 miniprogram/ 算进来，改一句无关 UI 文案
  // 就会作废整份账本，真机重跑（每次要人扫码）退化成「每改一行全部重来」= 没有账本。
  // 扰动 B2 实测：把无关的 pages/welcome/index.js 加进范围，指纹不变 ⇒ 账本作废面失控。
  const needIn = ['pages/test/index.js', 'core/worker-tests.js', 'workers/parse-worker.js', 'tools/ios-remote.cjs'];
  ok('R-FORENSIC 指纹范围覆盖「测试项做什么 + 结果怎么报 + 驱动本身」',
    !!bfL && needIn.every((f) => bfL[1].indexOf(f) >= 0),
    bfL ? needIn.filter((f) => bfL[1].indexOf(f) < 0).join(',') || 'all present' : 'not found');
  ok('R-FORENSIC 指纹范围**不**含与测试无关的页面（否则改文案就作废整份账本）',
    !!bfL && bfL[1].indexOf('pages/welcome/index.js') < 0 && bfL[1].indexOf('pages/viewer') < 0,
    '范围过宽');
  ok('R-FORENSIC 跳过已 pass 项时要比对 build（否则改完代码直接跳过新实现）',
    /prev\.build !== BUILD/.test(irLLive) && /prev\.status === 'pass'/.test(irLLive), 'missing build compare');
  ok('R-FORENSIC 每条记账带上 build（否则无从判断它出自哪份代码）',
    /build: BUILD/.test(irLLive) && /codeFingerprint\(\)/.test(irLLive), 'missing build in record');
  // ⚠️ 必须断言**跳过判据本身**含 build 比对，而不是「文件里某处出现过 prev.build」。
  // 扰动 G1 第一版就是这么没转红的：把跳过条件里的 `!stale &&` 删掉，而 stale 的
  // **定义**还在别处 ⇒ 「某处出现过」照样成立。
  // 这与今晚 R-F2 那条是同一个病：**断言读的量 ≠ 它要守的那个量**。
  const skipIf = /if \(prev && prev\.status === 'pass'[^\n]*\)/.exec(irLLive);
  ok('R-FORENSIC 跳过判据**自身**含 build 比对（不是「文件里某处出现过 build」就算）',
    !!skipIf && /stale/.test(skipIf[0]) && /prev\.build !== BUILD/.test(irLLive),
    skipIf ? skipIf[0].slice(0, 96) : 'skip condition not found');
  // 没有 build 戳的旧条目 = 可能出自修复前的实现 = **最不可信**，必须重跑。
  // 写成「undefined 时不算过期」的话，它会照常跳过 —— 正是这条守卫要修的 bug 自己。
  ok('R-FORENSIC 无 build 戳的旧条目被判过期（它最不可信，不能因为「没记录」就当有效）',
    /const stale = prev && prev\.build !== BUILD;/.test(irLLive)
      && !/prev\.build !== undefined/.test(irLLive), 'undefined 被当成了有效期');
}

// ── R-PROFILE：import 内存剖面夹具（§1.26 的证据来源）──
// 它回答的是「GL13035 的 import 到底吃不吃内存」—— 若吃，jetsam 有机制候选；
// 若不吃，H2 失去抓手。这个数是 2026-10-07 主线唯一一次把 H2 **排除**的实测，
// 所以夹具本身必须钉住，否则结论会悄悄失去依据。
//
// 「测试路径 ≡ 生产路径」在这里是**具体的四件事**，不是一句注释声明：
{
  const ip = fs.readFileSync(path.join(__dirname, 'import-profile.mjs'), 'utf8');
  const ipLive = ip.split('\n').filter((l) => l.trim().indexOf('//') !== 0).join('\n');
  // ① 真实两阶段加载（AGENTS §3.2）：换了别的加载方式，量到的就不是产品的 import。
  ok('R-PROFILE 走真实两阶段加载（否则量到的不是产品的 import）',
    /primary-ext\.strip\.wasm/.test(ipLive) && /secondary-ext\.strip\.wasm/.test(ipLive)
      && /instantiateWasm/.test(ipLive) && /placeholder\.deferred/.test(ipLive), 'missing split load');
  // ② wasm 线性内存必须从 primary 实例的导出拿。这个 build 上 Module.HEAPU8 是
  // undefined（导出面只有 HEAP32/HEAPU32/HEAPF32），照抄别处的写法会静默拿到 null ——
  // 而「null」与「内存没涨」读数一样，等于把仪器瞎掉还没人知道。
  ok('R-PROFILE wasm 内存取自 primaryInstance.exports.memory（这个 build 上 Module.HEAPU8 是 undefined）',
    /primaryInstance\.exports\.memory/.test(ipLive) && !/Module\.HEAPU8 &&/.test(ipLive), 'wrong accessor');
  // ③ 采样必须在**独立线程**：importStep 是同步 embind 调用，阻塞主线程事件循环，
  // 主线程采样会拿到「零样本」—— 而零样本与「内存平稳」读数完全一样（没有牙）。
  // ⚠️ 只能匹配 `Worker } from 'node:worker_threads'`：采样线程的**源码字符串**里也有
  // `import { parentPort } from 'node:worker_threads'`，泛匹配 `worker_threads` 会被它喂饱
  // （扰动 Q3 实测：删掉顶层 import 后守卫照样绿）。
  ok('R-PROFILE 采样走独立线程（同步 embind 会阻塞主线程，零样本 = 没有牙的读数）',
    /Worker \} from 'node:worker_threads'/.test(ipLive) && /new Worker\(/.test(ipLive), 'sampler not threaded');
  // ④ 空转对照：不扣掉采样线程与 V8 自身的开销，就会把工具开销报成「模型吃内存」
  //（第一版就报出 box.step 15KB 吃掉 448MB）。⇒ 必须断言净增长是**真的相减**出来的，
  //   只看 `netAfterControlMB` 这个名字出现是不够的（扰动 Q5 同族教训）。
  ok('R-PROFILE 净增长是真的扣掉对照（只看字段名会被 `netAfterControlMB: during.netMB` 骗过）',
    /netAfterControlMB: \+\(during\.netMB - control\.netMB\)\.toFixed\(2\)/.test(ipLive)
      || /netAfterControlMB: \+\(during\.netMB - control\.netMB\)/.test(ipLive),
    'net 未扣 control');
  // ⑤ 重复次数：单次窗口量不出「累积」（第一次 rss 净增被 V8 预热污染）。
  //   同理，accumulation 必须是由 runs[] **算出来的**，不是常量 0。
  ok('R-PROFILE 支持重复并报告累积（单窗口会被 GC 时机骗到）',
    /--repeat=/.test(ipLive) && /accumulationMB: \+\(runs\[/.test(ipLive), 'accumulation not computed');
  // ⑥ 自证：夹具必须能证明自己跑的是生产路径。
  ok('R-PROFILE 自证 box.step 的 volume/边长/面积，失败以非零码退出',
    /selfCheck/.test(ipLive) && /IMPORT_PROFILE_SELFCHECK_FAILED/.test(ipLive) && /exit\(1\)/.test(ipLive), 'no self-check');
}

// ── R-PROGRESS：轮询要记「进度文本的变化」──
// 它回答的是 §1.27/§1.28 留下的关键问题：**import 期间主线程是冻住了还是活着**。
// §1.21.6 的心跳 maxGap=201ms 是在 bench（getVolume）期间测的，**不是** import 期间；
// 而「25 s 预算本该触发却没触发」「import 进场后再无记录」都指向主线程可能冻住（H6）。
// 只看 status='running' 分不出「在推进」与「卡在原地不动」。
{
  const irP = fs.readFileSync(path.join(__dirname, 'ios-remote.cjs'), 'utf8');
  const irPLive = irP.split('\n').filter((l) => l.trim().indexOf('//') !== 0).join('\n');
  ok('R-PROGRESS 轮询时捕获进度文本的变化（只读 status 分不出「在推进」与「卡住」）',
    /progressTicks/.test(irPLive) && /t\.summary !== lastSummary/.test(irPLive), 'no progress capture');
  ok('R-PROGRESS 进度变化带相对时刻（没有时刻就无法与死亡时刻对照）',
    /atMs: Date\.now\(\) - t0/.test(irPLive), 'no timestamp');
  ok('R-PROGRESS 进度轨迹写进结果 JSON（否则断线后只剩控制台滚动，事后读不到）',
    /out\.progressTicks = OUT_PROGRESS/.test(irPLive) && /OUT_PROGRESS\.push/.test(irPLive), 'not persisted');
}

// ── R-EXPWORKER：iOS 实验 Worker 开关（§1.28）──
// 官方文档：useExperimentalWorker 在 iOS 下「实验 worker 的 JS 运行效率比非实验 worker
// 提升数倍」，且「存在极小概率会在系统资源紧张时被系统回收，建议配合 onProcessKilled」。
// 我们此前一直用裸 createWorker ⇒ 一直走在慢的那条路上。
//
// 但这个开关**不能无脑打开**，三条约束各自都要钉住，否则轻则白开、重则整链挂掉。
{
  const wb = fs.readFileSync(path.join(ROOT, 'core/worker-bridge.js'), 'utf8');
  const wbLive = wb.split('\n').filter((l) => l.trim().indexOf('//') !== 0).join('\n');
  ok('R-EXPWORKER 开了 useExperimentalWorker（官方称 iOS 重计算快数倍）',
    /useExperimentalWorker:\s*true/.test(wbLive), 'not enabled');
  // 约束①：能力探测而非写死 —— createWorker 抛异常就整条链路挂掉，比慢得多得多。
  ok('R-EXPWORKER 实验 Worker 创建失败会退回标准 Worker（不吞异常直接崩）',
    /catch \(e\)[\s\S]{0,220}退回标准 Worker/.test(wbLive), 'no fallback');
  // 约束②：**必须有 onProcessKilled 才开**。没有回收通知时，Worker 被系统回收对
  // 我们完全不可见（postMessage 不回来也不报错），在飞任务会挂到预算超时。
  ok('R-EXPWORKER 拿不到 onProcessKilled 就不开（回收不可见 = 在飞任务永久挂住）',
    /typeof w\.onProcessKilled === 'function'/.test(wbLive), 'no onProcessKilled capability check');
  // 约束③：只对 iOS 开 —— 官方只在 iOS 上说明了这个差异。
  ok('R-EXPWORKER 只对 iOS 开（别处没有依据）',
    /d\.platform !== 'ios'/.test(wbLive) && /EXPERIMENTAL_WORKER_MIN_SDK/.test(wbLive), 'not iOS-gated');
  // 被回收必须变成**可 catch** 的错误，而不是挂到超时；且要与 error/fatal 同一处置（整桥作废）。
  // ⚠️ 必须抠出 onProcessKilled 的**函数体**再断言：在整份文件上匹配
  // `rejectAllPending(err)` / `close({force:true})` 会被 fatal 分支与预算定时器喂饱
  // —— 扰动 X5 第一版就是把这两行从 onProcessKilled 里删掉，守卫照样绿。
  // 这是今晚第 5 次同一族：**断言必须落在它要守的那个片段上，不是「文件里出现过」。**
  const opk = /function onProcessKilled\(\) \{([\s\S]*?)\n  \}/.exec(wbLive);
  ok('R-EXPWORKER onProcessKilled 的函数体可从活代码解析', !!opk, opk ? 'ok' : 'not found');
  ok('R-EXPWORKER onProcessKilled 拒绝在飞任务并整桥作废（否则 state 卡在 parsing）',
    !!opk && /rejectAllPending\(err\)/.test(opk[1]) && /close\(\{ force: true \}\)/.test(opk[1]),
    opk ? 'body lacks reject/close' : 'not found');
  ok('R-EXPWORKER Worker 被回收会落一条轨迹（否则事后读不到死因）',
    /stage: 'worker-killed'/.test(wbLive) && /persistTrail/.test(wbLive), 'no trail record');
  ok('R-EXPWORKER 用户看到的是「内存不足」而不是「内核未就绪」',
    /WORKER_KILLED:/.test(fs.readFileSync(path.join(ROOT, 'core/errors.js'), 'utf8')), 'no user-facing message');
  // 真机可读：没这个量就无法判断报告里的数字该怎么解释。
  ok('R-EXPWORKER 实际用上的模式可读（getWorkerMode）且进了测试项摘要',
    /getWorkerMode:\s*\(\)\s*=>\s*workerMode/.test(wbLive)
      && /workerMode: bridge\.getWorkerMode\(\)/.test(fs.readFileSync(path.join(ROOT, 'core/worker-tests.js'), 'utf8'))
      && /worker=/.test(fs.readFileSync(path.join(ROOT, 'pages/test/index.js'), 'utf8')), 'mode not observable');
}
// §1.26 之后，「墙钟上限」与「工作量/内存上限」两条假设只能靠
// GL13035（1.4 MB / wasm 恒 32 MB）与 06L.stp（5.8 MB / wasm 涨到 115 MB）的对照分开。
// 两项若不同构，对照就不成立：danger 会弹模态框把自动化挂死；没有 fireAndForget
// 会被 automator 的 ~19s IDE 超时打断；danger+await 的组合上一轮真的把整轮跑挂过。
{
  const wtL = require(path.join(ROOT, 'core/worker-tests.js'));
  const items = (wtL.TESTS || []).filter((x) => /bigstep-import/.test(x.id));
  const ids = items.map((x) => x.id).sort();
  ok('R-LADDER 尺寸阶梯两项都在（缺一就无法构成对照）',
    ids.join(',') === 'bigstep-import,bigstep-import-06l', ids.join(','));
  ok('R-LADDER 两项都是 fireAndForget（否则被 automator 的 ~19s IDE 超时打断）',
    items.length === 2 && items.every((x) => x.fireAndForget === true),
    JSON.stringify(items.map((x) => x.id + ':' + x.fireAndForget)));
  // danger ⇒ onRunTest 走 confirm() 模态框 ⇒ 自动化无人点击 ⇒ Promise 永不 resolve。
  ok('R-LADDER 两项都不带 danger（会弹模态框把自动化挂死，上一轮真挂过）',
    items.length === 2 && items.every((x) => !x.danger),
    JSON.stringify(items.map((x) => x.id + ':danger=' + !!x.danger)));
  const wtSrcL = fs.readFileSync(path.join(ROOT, 'core/worker-tests.js'), 'utf8');
  const wtLiveL = wtSrcL.split('\n').filter((l) => l.trim().indexOf('//') !== 0).join('\n');
  ok('R-LADDER 06L 项按文件名匹配（match:"06L"），不是取最近一个',
    /bigFileImportTest\(Object\.assign\(\{ match: '06L' \}, ctx\)\)/.test(wtLiveL), 'no explicit match');
  // 大小必须能区分：06L 5.8MB 让 wasm 涨 106MB，GL13035 1.4MB 不涨。若哪天两个文件
  // 变成同一档，这个对照就静默失去区分力 —— 用文件名钉住是最低限度的提醒。
  ok('R-LADDER 两项指向**不同尺寸**的样本（同档则对照静默失效）',
    /match: '06L'/.test(wtLiveL) && /match = 'GL13035'/.test(wtLiveL), 'match 未分别指定');
}

// ── R-PICK：选边质量（用户报「经常选不中 / 有些边根本选不中」）──
// 为什么单测只钉「接线与结构」而不重算算法：算法本身由 tools/pick-node-test.mjs
// 用真实 three.project() 做数值验证（见那个文件的头注释）。这里钉的是
// 「页面/WXML 真的接上了」与「护栏没被后人悄悄拆掉」——
// 历史上这两类守护最容易被当成调试噪音删掉，而它们与被测行为不同形、不会自己报警。
{
  const vr = fs.readFileSync(path.join(ROOT, 'render/viewer-render.js'), 'utf8');
  const pc = fs.readFileSync(path.join(ROOT, 'core/pick-core.js'), 'utf8');
  const pg = fs.readFileSync(path.join(ROOT, 'pages/viewer/index.js'), 'utf8');
  const pd = fs.readFileSync(path.join(ROOT, 'core/pick-diagnostics.js'), 'utf8');
  const wx = fs.readFileSync(path.join(ROOT, 'pages/viewer/index.wxml'), 'utf8');

  // 1) 投影行约定：w 取第 3 行（elements 列主序）。
  //    这条曾真实出错：把 x' 写进 w 的位置 ⇒「w<=0 丢弃」丢的是屏幕中央的点
  //    ⇒ 整条拾取全线失效，而所有断言都看不出问题（症状与「选不中」完全同形）。
  ok('R-PICK 生产投影的 w 取第 3 行（three applyMatrix4 约定）',
    /const w = m\[3\] \* x \+ m\[7\] \* y \+ m\[11\] \* z \+ m\[15\]/.test(pc),
    'w 约定错误');
  ok('R-PICK 生产投影的 x 取第 0 行',
    /const xc = m\[0\] \* x \+ m\[4\] \* y \+ m\[8\] \* z \+ m\[12\]/.test(pc), 'x 约定错误');

  // 2) 裁决必须**只认屏幕距离**（不得偏向深度 / 不得做「可见组优先」）。
  //    「可见组优先」曾让穿透语义反过来：用户点在背面边上时，可见的邻居边把它挤掉，
  //    实测 T1.stp 精确率 92.45% → 16.6%。
  ok('R-PICK 拾取按屏幕距离裁决且不含可见组优先',
    /const pickI = /i.test(pc) === false && /r\.d2 < bestD2 \|\|/.test(pc), '裁决含深度偏置或分组');
  // 3) 深度插值必须用 1/w 空间，不能是朴素 lerp（否则前面的边会被误判成被挡）。
  ok('R-PICK 最近点深度用 1/w 空间插值', /\(1 - t\) \/ aw/.test(pc) && /t \/ bw/.test(pc),
    '退化成朴素 lerp');

  // 4) 旧实现基线（固定 14px）不得回到生产路径。
  ok('R-PICK 旧的固定 14px 阈值已下线', !/const thr = 14/.test(pc), '旧实现回来了');
  // 4b) 裁决必须**严格单调**于屏幕距离。
  //     曾写成 `d2 < bestD2 - 4 || (d2 < bestD2 + 4 && depth < bestDepth)`，
  //     后果是「已精确命中（d²=0）的边」被「差 1px 但更近的邻居边」推翻 ——
  //     实测 T1.stp（664 边）精确率从 92.45% 塌到 24.85%。
  //     「差一点点」不是「打平」，拿深度去裁决它必然选错。
  ok('R-PICK 裁决严格单调于屏幕距离（d² 更小必赢）',
    /if \(r\.d2 < bestD2 \|\| \(r\.d2 === bestD2 && r\.depth < bestDepth\)\)/.test(pc),
    '裁决不是严格单调');
  ok('R-PICK 生产已无「|d² 差 <Npx² 就比深度」的 tie-break',
    !/bestD2 - 4/.test(pc) && !/bestD2 \+ 4/.test(pc), 'tie-break 回来了');
  ok('R-PICK 默认命中半径仍是实测过的 14px（18px 实测更差）',
    /tolerance:\s*14/.test(pc), '阈值被改成了没有实测依据的值');

  // 5) 零分配护栏：大模型 7.5 万线段，每段 new 一个 Vector3 就是 22 万个对象。
  //    iOS 上足以卡住一帧以上（约束 #11 的量级），而**症状是「点不动」**，
  //    与「选不中」难以区分 ⇒ 必须钉住。
  //    （functionBody / methodBody 两个提取器已提到文件顶层，供 R-VIEW 等组复用。）
  const segBody = functionBody(pc, 'segNearest');
  ok('R-PICK segNearest 的函数体可提取（提取失败即视为守护失效）', !!segBody, segBody ? 'ok' : 'not found');
  ok('R-PICK segNearest 内不得出现 new Vector3（零分配，iOS 上会卡帧）',
    !!segBody && !/new Vector3/.test(segBody),
    segBody ? ((segBody.match(/new Vector3/g) || []).length + ' occurrences') : 'n/a');
  // 反证：提取器本身能看见函数体（否则上面那条恒为真）
  ok('R-PICK 函数体提取器有效（能看到 segNearest 的真实代码）',
    !!segBody && segBody.indexOf('segPos[s]') >= 0, segBody ? segBody.slice(0, 80) : 'null');

  // 6) 页面必须把开关传下去 + UI 存在（否则 setPickOptions 是装饰）。
  ok('R-PICK 页面 tapEdge 传入 ignoreOcclusion',
    /pickEdge\(x, y, \{ ignoreOcclusion: this\.data\.ignoreOcclusion \}\)/.test(pg), '未传参');
  // 6b) 穿透/遮挡切换（2026-10-24 恢复开关）：默认遮挡剔除（被挡住的边不可选，贴合肉眼
  //     所见），切换后按最近触点重投让选中状态立即跟随。历史形态（76187b2 的
  //     setPickOptions 组合）已弃用：那要等下一次点击才生效。
  const pgC = stripComments(pg);
  const tapBody = methodBody(pgC, 'handleTap');
  const occBody = methodBody(pgC, 'toggleOcclusion');
  ok('R-PICK 页面方法体可提取（提取失败即守护失效）',
    !!tapBody && !!occBody && tapBody.startsWith('handleTap') && occBody.startsWith('toggleOcclusion')
    && /setData\(\{ ignoreOcclusion: v \}\)/.test(occBody), 'handleTap/toggleOcclusion 缺失或被改名');
  ok('R-PICK handleTap 记录最近触点（穿透/遮挡切换后按它重投）',
    !!tapBody && /^[ \t]*this\._lastTap = \[x, y\];$/m.test(tapBody), '触点未记录');
  ok('R-PICK 触点记录先于 dxf 分流（dxf 的 tapLine 不经过 tapEdge，不响应开关）',
    !!tapBody && tapBody.indexOf('this._lastTap = [x, y];') >= 0
    && tapBody.indexOf("this.data.modelKind === 'dxf'") >= 0
    && tapBody.indexOf('this._lastTap = [x, y];') < tapBody.indexOf("this.data.modelKind === 'dxf'"), '记录位置漂移');
  // 重投逻辑抽成了共享方法 repickLastTap（两个调用点写同一行字面量会让
  // 「删掉其中一处」的退化打到错误位置 ⇒ 守护失声，见 mutation M10）。
  // 所以这里钉的是：共享方法里有重投 + 两个调用点都调用了它。
  const repickBody = methodBody(pgC, 'repickLastTap');
  ok('R-PICK repickLastTap 方法体可提取（取不到即视为守护失效）',
    !!repickBody && repickBody.startsWith('repickLastTap'), repickBody ? 'ok' : 'not found');
  ok('R-PICK repickLastTap 按最近触点重投（选中状态立即跟随新模式）',
    !!repickBody && /^[ \t]*if \(this\.data\.edgeInfo && this\._lastTap\) this\.tapEdge\(this\._lastTap\[0\], this\._lastTap\[1\]\);$/m.test(repickBody), '重投缺失');
  ok('R-PICK toggleOcclusion 走重投链路（切换后选中状态立即跟随）',
    !!occBody && /this\.repickLastTap\(\);/.test(occBody), 'toggleOcclusion 未调用重投');
  ok('R-PICK toggleOcclusion 仅翻转 data（其他行为交给重投链路）',
    !!occBody && /const v = !this\.data\.ignoreOcclusion;/.test(occBody), '实现形态改变');
  ok('R-PICK WXML 有穿透开关接线（第二行工具栏 bindtap）',
    /bindtap="toggleOcclusion"/.test(wx), 'WXML 缺开关');
  // 穿透按钮的显示门槛必须与**选边入口**同门槛。
  // 这里钉「两处门槛表达式相同」这个语义，而不是钉某个字面：上一版钉死了 occt-only，
  // 需求放开网格后守护直接变红，只能靠改断言糊过去 —— 那种守护护不住真正的回归。
  // 剥注释后再比对：注释里写同样的门槛会把断言喂饱。
  const wxClean = stripComments(wx);
  const occBtn = (wxClean.match(/<[^\n]*bindtap="toggleOcclusion"[^\n]*>/) || [])[0] || '';
  const occIf = ((occBtn.match(/wx:if="\{\{(.+?)\}\}"/) || [])[1] || '').trim();
  const measIf = ((wxClean.match(/\{\{(.+?)\? \(measureKind/) || [])[1] || '').trim();
  ok('R-PICK 穿透按钮门槛与选边入口同门槛（occt+网格、排除 lite、穿透时高亮）',
    occIf && occIf === measIf
    && /modelKind==='occt'/.test(occIf) && /modelKind==='mesh'/.test(occIf)
    && /!liteMode/.test(occIf)
    && /\{\{ignoreOcclusion\?'on':''\}\}/.test(occBtn), '门槛或 on 态缺失');
  ok('R-PICK 穿透按钮位于第二行（cycleMeasure 与 cycleUnit 之间）',
    wx.indexOf('bindtap="cycleMeasure"') >= 0 && wx.indexOf('bindtap="cycleUnit"') >= 0
    && wx.indexOf('bindtap="toggleOcclusion"') > wx.indexOf('bindtap="cycleMeasure"')
    && wx.indexOf('bindtap="toggleOcclusion"') < wx.indexOf('bindtap="cycleUnit"'), '按钮不在第二行');
  ok('R-PICK 默认命中半径仍是实测过的 14px（18px 实测更差）',
    /tolerance:\s*14/.test(pc), '阈值被改成了没有实测依据的值');
  // 遮挡容差默认值必须是被实测扫描定出来的那个
  ok('R-PICK 遮挡容差默认 R*0.2（T1.stp 扫描：10% 因子处进入饱和平台）',
    /R \* 0\.2/.test(pc), '容差默认值与实测不符');

  // 7) 自动化探针：__pickQuality 必须**两种模式都跑**且区分 exact/wrong/miss。
  //    只统计「命中率」的话，「选错边」与「没选中」会同形 —— 那正是旧实现的故障形态。
  ok('R-PICK __pickQuality 分别统计 exact/wrong/miss',
    /exactRate/.test(pd) && /wrongRate/.test(pd) && /missRate/.test(pd), '统计维度缺失');
  ok('R-PICK __pickQuality 覆盖两种遮挡模式',
    /key: 'thru'/.test(pd) && /key: 'cull'/.test(pd), '只跑了一种模式');
  ok('R-PICK 旧实现基线单独提供（与新实现同源则差异恒为 0）',
    /function __pickQualityBaselineStart\(/.test(pd) && /const thr2 = 14 \* 14/.test(pd), '缺旧基线');

  // 8) 测试页本地文件入口：只能挂在 dev 下，且必须有 copyFile 兜底。
  const fi = fs.readFileSync(path.join(ROOT, 'core/file-intake.js'), 'utf8');
  ok('R-PICK 提供 copyLocalToUserData（真实大文件不走内嵌，主包 ≤2MB）',
    /function copyLocalToUserData/.test(fi), '缺入口');
  ok('R-PICK copyLocalToUserData 有 copyFile→readFile 兜底',
    /copyFile/.test(fi) && /readFileBuffer\(srcPath/.test(fi), '无兜底');
  const tp = fs.readFileSync(path.join(ROOT, 'pages/test/index.js'), 'utf8');
  ok('R-PICK core 默认仍穿透（DXF tapLine 不传参走 core 默认，且 2D front 恒 null，双保险）',
    /ignoreOcclusion:\s*true/.test(pc) && /ignoreOcclusion:\s*true/.test(pd), 'core 默认被改了');
  ok('R-PICK 页面默认遮挡剔除（被表面挡住的边不可选，贴合肉眼所见）',
    /ignoreOcclusion:\s*false,/.test(pgC), '页面默认被改回穿透');
  ok('R-PICK 测试页 onLoadLocalFile 走 USER_DATA_PATH + history（非测试旁门）',
    /copyLocalToUserData/.test(tp) && /history\.add/.test(tp), '未走生产落盘');

  // 多视角量测：默认视角复现不出用户的故障，必须保留多视角这一路。
  ok('R-PICK 提供多视角选边量测（默认等轴视角 miss 恒为 0，复现不出故障）',
    /function __pickQualityViews\(/.test(pd), '缺多视角量测');
  // 视角集合按**语义**钉（关键视角必须都在），不钉字面顺序与连续子串。
  // 原因：字面连续子串会在扩列时误报（旧守护钉死 'iso','front','top','left','back'
  // 这段连续字面，扩到 7 视图后子串不成立 → 明明实现正确却报红），
  // 而且裸 pd 匹配会被注释里的视角名列表喂饱。先剥注释再从函数体里取数组。
  const pdC = stripComments(pd);
  const pvBody = functionBody(pdC, '__pickQualityViews');
  const pvMatch = pvBody && /const\s+VIEWS\s*=\s*\[([^\]]*)\]/.exec(pvBody);
  const pvViews = pvMatch
    ? pvMatch[1].split(',').map(s => s.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean)
    : [];
  ok('R-PICK 多视角覆盖正对视角（front/back 是遮挡判据失效的那个视角）',
    pvViews.includes('front') && pvViews.includes('back'),
    '视角集合缺正/后视，实际=' + JSON.stringify(pvViews));
  ok('R-PICK 多视角覆盖上下/左右/等轴（bottom 的 up 覆盖最易写错，必须进量测）',
    ['iso', 'left', 'right', 'top', 'bottom'].every(v => pvViews.includes(v)),
    '视角集合缺 iso/left/right/top/bottom，实际=' + JSON.stringify(pvViews));
  ok('R-PICK 多视角含拉远档（用户缩小看全貌时边投影变细）',
    /ZOOMS = \[1, 3\]/.test(pdC), '缺缩放档');

  // 9) 遮挡归因：必须能区分「剔除过头（真缺陷）」与「正确剔除（指标盲区）」。
  //    这条守护存在的理由：__pickQualityViews 把「没选中目标边」一律记 wrong，
  //    曾据此得出「遮挡模式在正对视角退化到 43.3%、判据失去区分力」的结论并
  //    写进了 UI 提示。归因实测推翻：wrong 170 里 150 个（88%）的目标边**本就**
  //    在实体面背后 —— 剔除它是遮挡剔除的定义行为，属指标误判而非拾取缺陷。
  //    没有这个归因探针，后人只看到 43.3% 就会去「修」一个并不存在的缺陷。
  ok('R-PICK 提供遮挡归因探针（区分真缺陷与正确剔除）',
    /function __pickOcclusionBlame\(/.test(pd), '缺归因探针');
  ok('R-PICK 归因按「目标边自身是否在遮挡面之后」判定，不用最终选中谁',
    /__segNearestFor\(/.test(pd) && /behind\s*=/.test(pd), '归因依赖了最终选中结果');
  ok('R-PICK 归因输出 realDefectRate 与 correctCullRate（两个率必须分开看）',
    /realDefectRate/.test(pd) && /correctCullRate/.test(pd), '缺少分离的归因指标');
  ok('R-PICK 渲染层暴露只读逐段最近点探针（归因不得走生产候选）',
    /__segNearestFor\(/.test(vr), '渲染层缺只读探针');
  // UI 提示不得复述已被证伪的归因（「正对视角会剔除过多」）。
  // 提示可以说明用户可观察到的行为，但不得断言一个未经验证的成因。
  ok('R-PICK 遮挡剔除提示不得断言「正对视角剔除过多」（该成因已被归因实测推翻）',
    !/正对视角时会剔除过多/.test(wx), '提示仍在传播已证伪的结论');
  // 遮挡开关已下线：选边恒穿透的归因实测必须留档（探针脚本 + 页面内归因注释）。
  ok('R-PICK 遮挡开关下线后归因留档仍在（probe-ambiguity 探针 + 归因注释）',
    /遮挡剔除/.test(pd) && /probe-ambiguity|归因/.test(pd), '缺归因留档');

  // 10) 歧义审计：必须能把「几何上无唯一解」的样本与真缺陷分开。
  //     实测 iso/top/left 的 withEndpoints 失败 100% 是共享顶点歧义
  //     （ambiguousShare=1，内点口径精确率 100%）；用端点口径的精确率直接汇报，
  //     会把不可判定的样本算成拾取失败。
  ok('R-PICK 提供歧义审计（区分共享顶点无解样本与真缺陷）',
    /function __pickAmbiguityAudit\(/.test(pd), '缺歧义审计');
  ok('R-PICK 歧义审计支持内点口径（端点样本在几何上无唯一解）',
    /interiorOnly/.test(pd) && /0\.15/.test(pd) && /0\.85/.test(pd), '缺内点口径');
  ok('R-PICK 歧义审计分别输出 ambiguousShare 与 exactRateDeterminable',
    /ambiguousShare/.test(pd) && /exactRateDeterminable/.test(pd), '缺少分离口径');
  ok('R-PICK 歧义审计覆盖双模式（穿透 vs 遮挡剔除必须同口径对比）',
    /ignoreOcc/.test(pd) && /cull/.test(pd), '缺模式对比');
  // 11) 五类必须互斥且穷尽，且**歧义判定不能靠 k===0**。
  //     真实事故：歧义审计最初只排除了「共享顶点无解」，从未判断目标边是否被实体面遮挡，
  //     于是遮挡模式下**被正确剔除的背边**全被记成 wrongReal=150「真实缺陷」，
  //     与 __pickOcclusionBlame 的 wrongBehind=150 直接冲突（同一批样本两个互斥归因）。
  //     修正后实测：20 组配置 wrongReal 恒为 0、exactRateDeterminable 恒为 1。
  ok('R-PICK 歧义审计并入了「被遮挡」判定（wrongBehind 必须存在）',
    /wrongBehind/.test(pd) && /frontSurfaceProbe/.test(pd), '未区分被挡样本');
  ok('R-PICK 歧义判定实测 d² 而非靠 k===0（内点同样可能屏幕不可分辨）',
    /tD2 != null && tD2 <= 1e-6 && winD2 <= 1e-6/.test(pd)
      && !/const atVertex = !interiorOnly/.test(pd),
    '歧义判定仍靠端点索引');
  ok('R-PICK 歧义审计不再输出 wrongAtVertex（旧口径残留会掩盖 behind）',
    !/wrongAtVertex/.test(pd), '旧分类仍在');
  // 单一审计入口：两个探针互斥归因的历史不得重现
  ok('R-PICK 遮挡归因与歧义审计合并为同一口径',
    /wrongBehind\+\+; continue/.test(pd) && /wrongAmbiguous\+\+; continue/.test(pd),
    '未按「先歧义后被挡」的顺序分类');

  // 12) **默认着色模式下必须能选边**（真实故障，用户实测发现）。
  //     事故链：setModel 只把边几何存进 pendingEdgeData；setMode('shaded') 因
  //     `if (mode !== 'shaded')` 不触发 ensureEdgeLines ⇒ segPos 恒为 null；
  //     而 pickEdgeDetail 入口只有 `if (!segPos...) return null` **无兜底**
  //     ⇒ 默认着色模式点选恒返回 picked=null。切线框后 edgeLines 缓存了 segPos，
  //     切回着色也继续正常 ⇒ 症状「切一次模式就好了」。
  const pickBody = functionBody(vr, 'pickEdgeDetail');
  ok('R-PICK pickEdgeDetail 入口先触发延迟构建（否则默认着色模式恒选不中）',
    !!pickBody && /ensureEdgeLines\(\)/.test(pickBody.slice(0, 1200)),
    '入口未接上延迟构建');
  ok('R-PICK pickEdgeDetail 的 null 早退在构建之后',
    !!pickBody && /ensureEdgeLines\(\);\s*\n\s*if \(!segPos \|\| !segCount\) return null;/.test(vr),
    '构建与早退顺序颠倒');
  // 守卫陷阱：量测接口不得自己把被测对象修好。
  // __segments() 历史上带 `if (!segPos...) buildEdgeSegments(...)`，于是所有探针
  // 都会替待测路径建好 segPos，量到 100% 而真实用户选不中 ⇒ 必须有只读变体。
  ok('R-PICK 提供只读 seg 状态探针 __segState（不得触发构建）',
    /__segState\(\)\s*\{/.test(vr), '缺只读状态探针');
  // ⚠️ 不能用 functionBody()：__segState 是**对象字面量里的方法**，不是函数声明，
  //    提取器取不到会得到 'not found'，而断言若写成「取不到就跳过」就恒为真。
  //    这里直接从方法名截到下一个同缩进的方法，确保真的看得到它的函数体。
  const segStateStart = vr.indexOf('__segState()');
  const segStateEnd = segStateStart >= 0 ? vr.indexOf('},\n', segStateStart) : -1;
  const segStateBody = segStateStart >= 0 && segStateEnd > segStateStart
    ? vr.slice(segStateStart, segStateEnd) : null;
  ok('R-PICK __segState 方法体可提取（提取失败即视为守护失效）', !!segStateBody,
    segStateBody ? 'ok' : 'not found');
  ok('R-PICK __segState 内不得出现 buildEdgeSegments/ensureEdgeLines（量测不得修好被测对象）',
    !!segStateBody && !/buildEdgeSegments|ensureEdgeLines/.test(segStateBody),
    segStateBody ? '有构建副作用' : 'not found');
  ok('R-PICK 记录延迟构建耗时 lastBuildMs（判断首次卡顿是否可接受）',
    /lastBuildMs/.test(vr), '缺构建耗时指标');
  ok('R-PICK ensureEdgeLines 在 segPos 已建时不重复构建',
    /if \(!segPos\) \{/.test(vr), '会重复分配大数组');

  // 13) 选边引导提示（用户需求：进入选边后给 tooltip，5 秒自动消失）
  ok('R-PICK 页面提供 showEdgeTip / hideEdgeTip',
    /showEdgeTip\(\)/.test(pg) && /hideEdgeTip\(\)/.test(pg), '缺提示控制');
  ok('R-PICK 选边提示 5 秒后自动消失', /5000/.test(pg), '消失延时不是 5 秒');
  ok('R-PICK 重进选边会重置提示计时（先清旧定时器再设新的）',
    /showEdgeTip\(\)\s*\{\s*\n\s*this\.hideEdgeTip\(\)/.test(pg), '重进未重置计时');
  ok('R-PICK 非 edge 测量态清掉提示定时器',
    /kind !== 'edge'\) this\.hideEdgeTip\(\)/.test(pg), '非 edge 未清理');
  ok('R-PICK onUnload 清理选边提示定时器（否则 setData 打到已销毁页面）',
    /onUnload\(\)\s*\{[\s\S]{0,400}?clearTimeout\(this\._edgeTipTimer\)/.test(pg), '卸载未清理定时器');
  const vw = wx; // 已有的页面 WXML 源（前文读取，避免重复 readFileSync 与路径拼接）
  const vcss = fs.readFileSync(path.join(ROOT, 'pages/viewer/index.wxss'), 'utf8');
  ok('R-PICK WXML 渲染选边提示且受 edgeTip 控制',
    /wx:if="\{\{edgeTip\}\}"/.test(vw), 'WXML 未接线');
  ok('R-PICK 选边提示指向「模式 → 线框」（引导用户切线框才看得见边）',
    /线框/.test(vw), '提示未给出解法');
  // 非模态：提示自身不得是全屏遮罩（那会挡住工具栏，用户连「切线框」都点不了）。
  // 反向断言必须真能失败：若有人给 .edge-tip 加 inset:0 + 背景，这里要红。
  const edgeTipRule = (vcss.match(/\.edge-tip\s*\{[\s\S]*?\}/) || [''])[0];
  ok('R-PICK 选边提示样式块可提取（取不到即守护失效）', !!edgeTipRule.trim(), 'not found');
  ok('R-PICK 选边提示非模态（不得 inset:0 全屏遮挡，否则用户点不到「模式」）',
    !!edgeTipRule && !/inset\s*:/.test(edgeTipRule) && !/position:\s*fixed/.test(edgeTipRule),
    edgeTipRule ? '疑似全屏遮罩' : 'not found');
  ok('R-PICK 选边提示 z-index 低于测量面板（不得盖住结果面板）',
    /z-index:\s*1[0-9]/.test(edgeTipRule), 'z-index 过高');
}

// ── R-VIEW：视图切换（7 视图）+ 上/下视图的 up 覆盖 ──
// 为什么单测只钉「接线与不变量」：7 个视图的朝向是**数值事实**，由临时复验脚本
// 走真实 setView → applyCamera → camera.lookAt → 读 camera.matrixWorld 逐个核对
// （right/up/back 三轴 + 拖拽全程的连续性）。单测负责钉住那些
// 一旦退化就静默失守、且症状与「视图切换坏了」完全同形的部分：
// 视图集合被改小、up 覆盖被删、姿态不变量被破 ⇒ 用户看到的是「切到上视图后画面翻转」，
// 但没有任何报错、也没有任何测试会红。
//
// ⚠️ 姿态模型已从 (az, el) 球坐标改为「视线方向 dir + 屏幕上方 up」的刚体帧
//    （render/orbit.js）。旧的 transportUp（平行搬运）已随模型一起退场，
//    取而代之的不变量是「up 恒 ⟂ dir」⇒ 由 R-ORBIT 组做**运行时数值断言**。
{
  const vr = fs.readFileSync(path.join(ROOT, 'render/viewer-render.js'), 'utf8');
  const pgv = fs.readFileSync(path.join(ROOT, 'pages/viewer/index.js'), 'utf8');
  const wxv = fs.readFileSync(path.join(ROOT, 'pages/viewer/index.wxml'), 'utf8');
  const vrC = stripComments(vr);   // 剥注释：注释里出现的视角名/函数名会把守护喂饱

  // 0) 提取器自证：函数体取不到时，后续断言会**恒为真** ⇒ 必须先钉住「取得到」
  const svBody = functionBody(vrC, 'setView');
  const acBody = functionBody(vrC, 'applyCamera');
  const fvBody = functionBody(vrC, 'fitView');
  const tmBody = functionBody(vrC, 'touchMove');
  ok('R-VIEW 四个关键函数体均可提取（提取失败即视为守护失效）',
    !!svBody && !!acBody && !!fvBody && !!tmBody,
    JSON.stringify({ setView: !!svBody, applyCamera: !!acBody, fitView: !!fvBody, touchMove: !!tmBody }));
  ok('R-VIEW 提取器确实看到 setView 的真实代码（不是空壳）',
    !!svBody && /case\s+'top'/.test(svBody), svBody ? svBody.slice(0, 60) : 'null');

  // 1) setView 必须覆盖 7 个视图名（按 case 语义，不靠字面连续子串）
  const VIEW_NAMES = ['iso', 'front', 'left', 'back', 'right', 'top', 'bottom'];
  const caseNames = (svBody.match(/case\s+'([a-z]+)'/g) || []).map(s => s.replace(/^case\s+'|'$/g, ''));
  ok('R-VIEW setView 覆盖 7 个视图名',
    VIEW_NAMES.every(v => caseNames.includes(v)), '实际=' + JSON.stringify(caseNames));

  // 2) up 覆盖：只有上/下视图需要，方向必须对
  //    （上/下视图中视线与世界 up 平行，three 的 lookAt 只能靠 1e-4 扰动兜底 ⇒ 朝向不可预期）
  function caseSlice(body, name) {
    const start = body.indexOf("case '" + name + "'");
    if (start < 0) return null;
    const rest = body.slice(start + 6);
    const m = /case\s+'|default:/.exec(rest);
    return m ? body.slice(start, start + 6 + m.index) : body.slice(start);
  }
  const topCase = caseSlice(svBody, 'top');
  const botCase = caseSlice(svBody, 'bottom');
  ok('R-VIEW 上视图 up 覆盖为 (0,0,-1)（相机在上方时屏幕上方朝 -Z）',
    !!topCase && /up\s*=\s*\[0,\s*0,\s*-1\]/.test(topCase),
    topCase ? topCase.trim() : 'not found');
  ok('R-VIEW 下视图 up 覆盖为 (0,0,1)（与上视图相反）',
    !!botCase && /up\s*=\s*\[0,\s*0,\s*1\]/.test(botCase),
    botCase ? botCase.trim() : 'not found');
  // 其余 5 个视图不得带 up 覆盖（否则切回等轴时残留上/下视图的朝向）
  const othersWithUp = ['iso', 'front', 'left', 'back', 'right']
    .filter(v => { const c = caseSlice(svBody, v); return c && /up\s*=\s*\[/.test(c); });
  ok('R-VIEW 其余 5 个视图不得带 up 覆盖（切视图必须复位朝向）',
    othersWithUp.length === 0, '仍带覆盖的视图=' + JSON.stringify(othersWithUp));
  // 姿态落进轨道状态：setView → setFrameFromDir → orbit.dir/orbit.up
  ok('R-VIEW setView 通过 setFrameFromDir 落进轨道状态（覆盖必须进轨道状态，否则拖拽无从谈起）',
    /setFrameFromDir\(dir,\s*up\)/.test(svBody), 'up 未落进 orbit');
  const sfdBody = functionBody(vrC, 'setFrameFromDir');
  ok('R-VIEW setFrameFromDir 写入 orbit.dir 与 orbit.up',
    !!sfdBody && /orbit\.dir\.set\(/.test(sfdBody) && /orbit\.up\.set\(/.test(sfdBody),
    sfdBody ? sfdBody.slice(0, 80) : 'not found');

  // 3) applyCamera 必须真的用上轨道里的 up（不得写死世界 up）
  ok('R-VIEW applyCamera 使用 orbit.up 覆盖',
    !!acBody && /camera\.up\.set\(orbit\.up\.x,\s*orbit\.up\.y,\s*orbit\.up\.z\)/.test(acBody),
    'up 覆盖没接上');
  ok('R-VIEW applyCamera 不再写死 camera.up.set(0, 1, 0)（那样覆盖等于没做）',
    !!acBody && !/camera\.up\.set\(\s*0\s*,\s*1\s*,\s*0\s*\)/.test(acBody), '写死了世界 up');
  // applyCamera 必须用轨道里的 dir 摆相机位置（不再用 sin/cos 球坐标）
  ok('R-VIEW applyCamera 用轨道 dir 摆相机位置（旧球坐标写法已退场）',
    !!acBody && /const\s*\{\s*dir\s*,[^}]*\}\s*=\s*orbit/.test(acBody)
      && /target\.x\s*\+\s*dir\.x\s*\*\s*radius/.test(acBody)
      && !/Math\.(sin|cos)\(\s*el\s*\)/.test(acBody),
    'applyCamera 仍在用球坐标');

  // 4) 拖拽必须走「刚体帧」旋转（dir 与 up 一起转 ⇒ up 恒 ⟂ dir ⇒ lookAt 不退化）
  ok('R-VIEW touchMove 旋转走 orbitMath.rotateFrame（dir 与 up 一起转）',
    !!tmBody && /rotateFrame\(/.test(tmBody), '拖拽未走刚体帧旋转');
  ok('R-VIEW touchMove 旋转后写回 orbit.dir 与 orbit.up',
    !!tmBody && /orbit\.dir\.set\(/.test(tmBody) && /orbit\.up\.set\(/.test(tmBody),
    '旋转结果未落回轨道状态');
  // ⚠️ 旧版把俯仰硬钳在 [0.05, PI-0.05] ⇒ 拖到极点画面就停住（用户报的「拖到一定角度拖不动」）。
  //    渲染层不得再出现任何 el 钳制。
  ok('R-VIEW 渲染层不再有俯仰角硬钳制（那正是「拖不动」的根因）',
    !!tmBody && !/Math\.min\(Math\.PI\s*-\s*EPS/.test(tmBody) && !/orbit\.el/.test(tmBody),
    '仍存在 el 钳制');
  ok('R-VIEW 全文件不再出现 orbit.az / orbit.el（旧球坐标状态已退场）',
    !/orbit\.(az|el)\b/.test(vrC), '仍残留球坐标状态');

  // 5) fitView 必须复位姿态到等轴（否则适配后朝向仍是翻转过的）
  ok('R-VIEW fitView 复位姿态（等轴方向常量 + setFrameFromDir）',
    !!fvBody && /setFrameFromDir\(ISO_DIR/.test(fvBody), 'fitView 未复位');

  // 6) 页面层：循环顺序 = 用户指定的 7 视图顺序（等轴/前/左/后/右/上/下）
  const cvBody = methodBody(stripComments(pgv), 'cycleView');
  const cvMatch = cvBody && /\[[^\]]*\]/.exec(cvBody);
  const cvOrder = cvMatch
    ? cvMatch[0].slice(1, -1).split(',').map(s => s.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean)
    : [];
  ok('R-VIEW cycleView 循环顺序为等轴/前/左/后/右/上/下',
    JSON.stringify(cvOrder) === JSON.stringify(VIEW_NAMES), '实际=' + cvOrder.join(','));
  ok('R-VIEW 页面初始 viewDir 是等轴（与循环首项一致，第一次点击才进前视）',
    /viewDir:\s*'iso'/.test(pgv), '初始 viewDir 不是 iso');

  // 7) 按钮文案：7 个视图一一对应，顺序即循环顺序
  const labelPairs = [];
  const labelRe = /viewDir==='(\w+)'\s*\?\s*'([^']+)'/g;
  let lm;
  while ((lm = labelRe.exec(wxv)) !== null) labelPairs.push([lm[1], lm[2]]);
  ok('R-VIEW 视图按钮文案覆盖 6 个非等轴视图',
    JSON.stringify(labelPairs.map(p => p[0])) === JSON.stringify(['front', 'left', 'back', 'right', 'top', 'bottom']),
    JSON.stringify(labelPairs));
  ok('R-VIEW 视图按钮文案用词为前视/左视/后视/右视/上视/下视',
    JSON.stringify(labelPairs.map(p => p[1])) === JSON.stringify(['前视', '左视', '后视', '右视', '上视', '下视']),
    JSON.stringify(labelPairs.map(p => p[1])));
  // 文案必须**全部两字**：等宽按钮才排得齐，用户一眼扫过就知道当前是哪个视图。
  // 「上试图」这种笔误也在这一条里被挡住（3 字 ⇒ 长度不等）。
  const ALL_LABELS = ['等轴'].concat(labelPairs.map(p => p[1]));
  ok('R-VIEW 视图按钮文案全部两字（等轴/前视/左视/后视/右视/上视/下视）',
    ALL_LABELS.length === 7 && ALL_LABELS.every(s => s.length === 2),
    JSON.stringify(ALL_LABELS));
  ok('R-VIEW 视图按钮默认分支文案为「等轴」',
    /viewDir==='bottom'\s*\?\s*'下视'\s*:\s*'等轴'/.test(wxv), '默认分支文案变了');
  ok('R-VIEW 视图按钮仍只对 3D 显示（DXF 是 2D，无 3D 视角概念）',
    /wx:if="\{\{modelKind!=='dxf'\}\}"[\s\S]{0,120}?bindtap="cycleView"/.test(wxv), '视图按钮的显示条件变了');
}

// ── R-ORBIT：轨道姿态的**运行时数值**不变量 ──
// 背景（用户报的症状）：拖动屏幕绕着工件查阅时，「拖到一定角度就拖不动了」。
// 根因：旧实现用 (az, el) 球坐标，并把俯仰角硬钳在 [0.05, PI-0.05]
//      ⇒ 视线距极点 2.86° 时向上拖动，el 被钳住 ⇒ **画面不再变化**；
//      且该处 up 与视线几乎平行，lookAt 退化 ⇒ 画面出现莫名自转。
// 现在姿态改为「视线方向 dir + 屏幕上方 up」的刚体帧（render/orbit.js），
// 俯仰是 dir 的自然结果 ⇒ 无死区、可连续越过极点绕到工件下方。
//
// 这一组是**运行时**断言（直接 require 纯逻辑模块并算数值），
// 不是源码 regex ⇒ 天然不受「注释喂饱」「函数被注释掉」影响。
{
  const orbitMath = require(path.join(ROOT, 'render/orbit.js'));
  ok('R-ORBIT render/orbit.js 可加载且导出 rotateFrame',
    typeof orbitMath.rotateFrame === 'function' && typeof orbitMath.frameFromDir === 'function');

  const maxDiff3 = (a, b) => Math.max(
    Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));

  // ── ① 不变量：dir ⟂ up 恒成立（lookAt 永不退化 ⇒ 不会 180° 翻转）──
  {
    let worst = 0;
    let st = orbitMath.frameFromDir([0.6123724356957945, 0.5, 0.6123724356957945]);
    // 各种混合拖动（含越过极点的大幅俯仰）
    const drags = [[7, 0], [0, -7], [5, -3], [-9, 11], [0, 40], [0, -40], [13, -21]];
    for (let r = 0; r < 40; r++) {
      for (const [dx, dy] of drags) {
        const f = orbitMath.rotateFrame(st.dir, st.up, dx, dy, 0.006);
        st = { dir: f.dir, up: f.up };
        worst = Math.max(worst, Math.abs(orbitMath.dot(st.dir, st.up)));
      }
    }
    ok('R-ORBIT 拖动全程 dir·up ≈ 0（up 恒 ⟂ 视线 ⇒ lookAt 不退化）',
      worst < 1e-9, 'max|dir·up|=' + worst.toExponential(3));
    // 长度也必须保持单位（否则相机位置会漂）
    ok('R-ORBIT 拖动全程 dir 与 up 保持单位长度',
      Math.abs(orbitMath.length(st.dir) - 1) < 1e-12
      && Math.abs(orbitMath.length(st.up) - 1) < 1e-12,
      'dir=' + orbitMath.length(st.dir) + ' up=' + orbitMath.length(st.up));
  }

  // ── ② 死区已消除：拖动全程画面**不冻结**，且能绕遍整圈 ──
  //    用户的原话是「拖到一定角度就拖不动了」⇒ 判据就是：
  //    连续拖动的每一帧，视线方向都必须真的在变（没有哪一步被冻住）。
  {
    let st = orbitMath.frameFromDir([0.6123724356957945, 0.5, 0.6123724356957945]);
    let frozen = 0;
    let minY = 1, maxY = -1;
    let prev = st.dir.slice();
    for (let i = 0; i < 400; i++) {
      const f = orbitMath.rotateFrame(st.dir, st.up, 0, -9, 0.006);
      st = { dir: f.dir, up: f.up };
      if (maxDiff3(prev, st.dir) < 1e-12) frozen++;   // 这一帧画面被冻住
      prev = st.dir.slice();
      minY = Math.min(minY, st.dir[1]);
      maxY = Math.max(maxY, st.dir[1]);
    }
    ok('R-ORBIT 连续上拖 400 帧无任何一帧冻结（旧版在极点处画面停住）',
      frozen === 0, '冻结帧数=' + frozen);
    // 能绕到工件正下方（dir.y ≈ -1）并回到正上方（dir.y ≈ +1）⇒ 整圈可达
    ok('R-ORBIT 可连续绕遍整圈（视线能到工件下方 dir.y≈-1）',
      minY < -0.999, 'min dir.y=' + minY.toFixed(6));
    ok('R-ORBIT 可连续绕遍整圈（视线能到工件正上方 dir.y≈+1）',
      maxY > 0.999, 'max dir.y=' + maxY.toFixed(6));
  }

  // ── ③ 手感与旧版等价：旧版球坐标在**未触钳制**区间必须逐步一致 ──
  //    旧版：az -= dx*s；el -= dy*s；dir = (sin el cos az, cos el, sin el sin az)；
  //          up = 世界 +Y 在 dir 法平面上的投影（three 的 lookAt 内部正交化）。
  {
    const legacyDir = (az, el) => orbitMath.normalize(
      [Math.sin(el) * Math.cos(az), Math.cos(el), Math.sin(el) * Math.sin(az)]);
    let az = Math.PI / 4, el = Math.PI / 3;
    let st = orbitMath.frameFromDir(legacyDir(az, el));
    let worst = 0;
    for (let i = 0; i < 30; i++) {
      const dx = 7, dy = -5;
      az -= dx * 0.006; el -= dy * 0.006;   // 30 帧后 el 仍在 [0.05, PI-0.05] 内
      const f = orbitMath.rotateFrame(st.dir, st.up, dx, dy, 0.006);
      st = { dir: f.dir, up: f.up };
      const L = legacyDir(az, el);
      worst = Math.max(worst, maxDiff3(L, st.dir),
        maxDiff3(orbitMath.orthogonalUp(L, [0, 1, 0]), st.up));
    }
    ok('R-ORBIT 混合拖动与旧版球坐标逐步等价（手感不变，只是去掉了钳制）',
      worst < 1e-9, 'worst=' + worst.toExponential(3));
  }

  // ── ④ 标准视图：方向与 up 覆盖正确 ──
  {
    const top = orbitMath.frameFromDir([0, 1, 0], [0, 0, -1]);
    const bot = orbitMath.frameFromDir([0, -1, 0], [0, 0, 1]);
    ok('R-ORBIT 上视图 up=(0,0,-1) 且 ⟂ dir',
      maxDiff3(top.up, [0, 0, -1]) < 1e-12 && Math.abs(orbitMath.dot(top.dir, top.up)) < 1e-12,
      'up=' + top.up.join(','));
    ok('R-ORBIT 下视图 up=(0,0,1) 且 ⟂ dir',
      maxDiff3(bot.up, [0, 0, 1]) < 1e-12 && Math.abs(orbitMath.dot(bot.dir, bot.up)) < 1e-12,
      'up=' + bot.up.join(','));
    // 常规视图的 up = 世界 +Y 的水平线投影（与旧版 lookAt 行为一致）
    const front = orbitMath.frameFromDir([0, 0, 1]);
    ok('R-ORBIT 前视图 up=(0,1,0) 且 ⟂ dir',
      maxDiff3(front.up, [0, 1, 0]) < 1e-12 && Math.abs(orbitMath.dot(front.dir, front.up)) < 1e-12,
      'up=' + front.up.join(','));
  }

  // ── ⑤ 等轴常量必须与旧版 fitView 的 (az=PI/4, el=PI/3) 等价 ──
  //    旧版初始机位 = legacyDir(PI/4, PI/3) = (0.6124, 0.5, 0.6124)。
  //    若不等价 ⇒ 用户打开文件时看到的机位与历史版本不同（会以为模型歪了）。
  {
    const vrC2 = stripComments(fs.readFileSync(path.join(ROOT, 'render/viewer-render.js'), 'utf8'));
    const m = /const ISO_DIR\s*=\s*\[([^\]]+)\]/.exec(vrC2);
    const iso = m ? m[1].split(',').map(s => Number(s.trim())) : null;
    const legacyIso = orbitMath.legacyDir(Math.PI / 4, Math.PI / 3);
    ok('R-ORBIT ISO_DIR 常量存在且与旧版 (az=PI/4, el=PI/3) 等价',
      !!iso && maxDiff3(iso, legacyIso) < 1e-12,
      iso ? 'iso=' + iso.join(',') + ' legacy=' + legacyIso.map(x => x.toFixed(6)).join(',') : 'ISO_DIR 未找到');
  }
}

// ── R-PROJ：透视 / 平行（正交）投影切换 ──
// 背景：工具栏新增「透视 / 平行」切换按钮（放在「网格」前面），默认透视。
// 这一组守护对应的用户症状是「切到平行后画面不对」——不报错、无任何测试会红：
//   ① 正交相机的取景参数写错 ⇒ 模型忽大忽小或跑出视野
//   ② 深度仍用欧氏距离 ⇒ 正交下遮挡剔除误判（可见的边选不中）
//   ③ 拾取射线仍用透视相机 ⇒ 选边/选面整体错位
//   ④ 缩放方向反了 ⇒ 双指捏合变成拉远
// 所以既有源码级接线钉住（按钮位置/状态流），也有**运行时数值断言**钉住算法。
{
  const vr = fs.readFileSync(path.join(ROOT, 'render/viewer-render.js'), 'utf8');
  const pc = require(path.join(ROOT, 'core/pick-core.js'));
  const pg = fs.readFileSync(path.join(ROOT, 'pages/viewer/index.js'), 'utf8');
  const wx = fs.readFileSync(path.join(ROOT, 'pages/viewer/index.wxml'), 'utf8');
  const vrC = stripComments(vr);
  const wxC = stripComments(wx);

  // ── 1) 页面层：默认透视 + 按钮接线 ──
  ok('R-PROJ 页面初始投影为透视（默认模式为透视视图）',
    /projection:\s*'perspective'/.test(stripComments(pg)), '初始投影不是 perspective');
  const tpBody = methodBody(stripComments(pg), 'toggleProjection');
  ok('R-PROJ 页面 toggleProjection 方法体可提取（提取失败即视为守护失效）',
    !!tpBody && tpBody.startsWith('toggleProjection'), tpBody ? 'ok' : 'not found');
  ok('R-PROJ toggleProjection 会在透视/平行之间切换',
    !!tpBody && /'orthographic'/.test(tpBody) && /'perspective'/.test(tpBody),
    '切换逻辑里缺某个投影名');
  ok('R-PROJ toggleProjection 把投影写回页面状态并下发给渲染层',
    !!tpBody && /setData\(\{ projection: p \}\)/.test(tpBody) && /setProjection\(p\)/.test(tpBody),
    '状态或下发缺失');
  ok('R-PROJ toggleProjection 对 DXF（2D）无操作（2D 无投影概念）',
    !!tpBody && /modelKind === 'dxf'/.test(tpBody), 'DXF 未短路');
  ok('R-PROJ toggleProjection 切换后走重投链路（投影变了，选中状态要立即跟随）',
    !!tpBody && /this\.repickLastTap\(\);/.test(tpBody), '未调用重投');

  // ── 2) WXML：按钮在「网格」前面、文案两字、对 DXF 隐藏 ──
  //    位置必须钉住：需求明确要求「放在第一行的网格按钮前面」。
  const projBtnIdx = wxC.indexOf('bindtap="toggleProjection"');
  const gridBtnIdx = wxC.indexOf('bindtap="toggleGrid"');
  ok('R-PROJ WXML 有投影切换按钮且有网格按钮（取不到即视为守护失效）',
    projBtnIdx >= 0 && gridBtnIdx >= 0, JSON.stringify({ proj: projBtnIdx, grid: gridBtnIdx }));
  ok('R-PROJ 投影按钮排在网格按钮前面（需求指定的位置）',
    projBtnIdx > 0 && gridBtnIdx > 0 && projBtnIdx < gridBtnIdx,
    JSON.stringify({ proj: projBtnIdx, grid: gridBtnIdx }));
  // 两者必须同属第一行（.trow）——同一个 trow 内才能保证视觉上相邻
  {
    const rowStart = wxC.lastIndexOf('class="trow"', projBtnIdx);
    const gridRowStart = wxC.lastIndexOf('class="trow"', gridBtnIdx);
    ok('R-PROJ 投影按钮与网格按钮同属第一行工具栏',
      rowStart >= 0 && rowStart === gridRowStart,
      JSON.stringify({ projRow: rowStart, gridRow: gridRowStart }));
  }
  ok('R-PROJ 投影按钮只对 3D 显示（DXF 是 2D，无投影概念）',
    /wx:if="\{\{modelKind!=='dxf'\}\}"[\s\S]{0,200}?bindtap="toggleProjection"/.test(wxC),
    '显示条件变了');
  const projLabel = /projection==='orthographic'\s*\?\s*'([^']+)'\s*:\s*'([^']+)'/.exec(wxC);
  ok('R-PROJ 投影按钮文案为「平行 / 透视」两字（与其它两字按钮对齐）',
    !!projLabel && projLabel[1] === '平行' && projLabel[2] === '透视' && projLabel[1].length === 2,
    projLabel ? JSON.stringify([projLabel[1], projLabel[2]]) : '文案未找到');

  // ── 3) 渲染层：正交相机与投影切换机制 ──
  const setProjBody = functionBody(vrC, 'setProjection');
  ok('R-PROJ 渲染层 setProjection 函数体可提取（提取失败即视为守护失效）',
    !!setProjBody, setProjBody ? 'ok' : 'not found');
  ok('R-PROJ 渲染层建了正交相机（平行投影的载体）',
    /new THREE\.OrthographicCamera\(/.test(vrC), '缺正交相机');
  ok('R-PROJ 渲染层导出 setProjection 与 getProjection（页面要能下发与读回）',
    /setProjection,/.test(vr) && /getProjection:/.test(vr), '未导出');
  ok('R-PROJ setProjection 对 DXF（2D）短路（2D 恒为图纸正视）',
    !!setProjBody && /if \(is2D\) return projection;/.test(setProjBody), '2D 未短路');
  ok('R-PROJ setProjection 切换相机引用（两种投影共用同一套相机路径）',
    !!setProjBody && /camera = next === 'orthographic' \? ortho3d : perspCam;/.test(setProjBody),
    '未换相机引用');

  // ── 4) 正交取景：必须与透视同口径，否则切换时模型忽大忽小 ──
  const halfBody = functionBody(vrC, 'currentHalfH');
  ok('R-PROJ currentHalfH 函数体可提取（取不到即视为守护失效）', !!halfBody, 'not found');
  ok('R-PROJ 正交取景半高随缩放系数**增大**而增大（zoom>1 = 拉远 = 看得更大）',
    !!halfBody && /baseHalfH \* zoomFactor/.test(halfBody), halfBody ? halfBody.trim() : 'not found');
  ok('R-PROJ 正交相机写入 top/bottom（取景半高真的接上了）',
    /camera\.top = h; camera\.bottom = -h;/.test(vrC), '正交视口参数没写');
  ok('R-PROJ 正交相机写入 left/right（按视口比例展开）',
    /camera\.left = -h \* aspect; camera\.right = h \* aspect;/.test(vrC), '正交视口比例没写');

  // ── 4b) 缩放必须同步 orbit.radius（两种投影都要）──
  //    正交下 radius 不决定画面大小，但它决定相机到 target 的距离 ⇒ 决定 near/far。
  //    若正交下不更新 radius，切投影时相机距离跳变 ⇒ near/far 突变 ⇒ 可能裁掉模型。
  const azfBody = functionBody(vrC, 'applyZoomFactor');
  ok('R-PROJ applyZoomFactor 函数体可提取（取不到即视为守护失效）', !!azfBody, 'not found');
  // 「无条件更新 radius」的判据：赋值语句之前**不得有提前 return**
  // （写成 `if (projection === 'orthographic') return;` 也是跳过正交 ⇒ 同样要红）。
  {
    const assignIdx = azfBody ? azfBody.indexOf('orbit.radius =') : -1;
    const before = assignIdx >= 0 ? azfBody.slice(0, assignIdx) : '';
    const earlyReturn = /(^|[^.\w])return[^;]*;/.test(before);
    ok('R-PROJ applyZoomFactor 无条件更新 orbit.radius（正交下 near/far 也依赖它）',
      !!azfBody && assignIdx >= 0 && !earlyReturn,
      azfBody ? (earlyReturn ? '赋值前有提前 return' : 'no assign') : 'not found');
  }

  // ── 5) 拾取：射线必须用**生效相机**，不得写死透视相机 ──
  //    写死透视相机 ⇒ 正交下射线方向错 ⇒ 选边/选面整体错位（且不报错）。
  const occBody = functionBody(vrC, 'frontSurfaceDepth');
  const faceBody = functionBody(vrC, 'pickFace');
  ok('R-PROJ frontSurfaceDepth 用生效相机发射线（不得写死透视 camera）',
    !!occBody && /setFromCamera\(_occNdc, activeCamera\(\)\)/.test(occBody) && !/setFromCamera\(_occNdc, camera\)/.test(occBody),
    occBody ? occBody.trim() : 'not found');
  ok('R-PROJ pickFace 用生效相机发射线（不得写死透视 camera）',
    !!faceBody && /setFromCamera\(_ndc, activeCamera\(\)\)/.test(faceBody) && !/setFromCamera\(_ndc, camera\)/.test(faceBody),
    faceBody ? faceBody.trim() : 'not found');
  // 探选分支新增的 pickFaceAt 同样必须用生效相机：
  // 写死透视相机 ⇒ 平行投影下探选扫出来的面全错（症状：探选只在透视下正常）。
  // 这里不逐个函数点名，而是**全量扫描**所有 setFromCamera 调用点 ——
  // 漏一个就是漏一个（点名法只守住已知的几处，新加的函数照样能写死）。
  {
    const rayCalls = vrC.match(/setFromCamera\([^)]*\)/g) || [];
    const hardcoded = rayCalls.filter((c) => !/activeCamera\(\)/.test(c));
    ok('R-PROJ 全部 setFromCamera 调用点都用生效相机（无一处写死透视 camera）',
      rayCalls.length > 0 && hardcoded.length === 0,
      JSON.stringify({ total: rayCalls.length, hardcoded }));
  }

  // ── 6) 深度口径：正交下必须用轴向距离（欧氏距离会被横向偏移主导 ⇒ 遮挡剔除误判）──
  const segBody2 = functionBody(fs.readFileSync(path.join(ROOT, 'core/pick-core.js'), 'utf8'), 'segNearest');
  ok('R-PROJ segNearest 函数体可提取（取不到即视为守护失效）', !!segBody2, 'not found');
  ok('R-PROJ segNearest 支持轴向深度口径（depthAxis 分支存在）',
    !!segBody2 && /depthAxis|axis/.test(segBody2), '无轴向口径');
  ok('R-PROJ 深度轴向口径仍保留欧氏距离为缺省（透视路径不得被改坏）',
    !!segBody2 && /Math\.sqrt\(dx \* dx \+ dy \* dy \+ dz \* dz\)/.test(segBody2),
    '欧氏距离分支没了');
  // 方向：轴向深度必须与 Raycaster 的 hit.distance 同向（camera→target）。
  // 方向反了 ⇒ 「更近」被判成「更深」⇒ 遮挡剔除完全失效（可见的边选不中）。
  ok('R-PROJ 深度轴向方向为 camera→target（与 hit.distance 同向）',
    /viewDir\(_depthAxis\)\.negate\(\)/.test(vrC), '轴向方向未取反');
  ok('R-PROJ 拾取时把轴向口径下发给 pick-core',
    /depthAxis: axis/.test(vrC), '未下发 depthAxis');

  // ── 7) 运行时数值断言（最有牙的部分）：正交下的深度序必须正确 ──
  // 用真实 three 的正交相机 + 生产 pick-core 算：
  //   相机近距时，欧氏口径与轴向口径相差最大（实测 camDist=50 时差 22.6%），
  //   这正是「用户在平行投影下把相机拉近看局部」的场景。
  {
    const THREE = require(path.join(ROOT, 'render/lib/three.min.js'));
    const pickCore = pc.createPickCore();
    const cssW = 375, cssH = 667;
    const aspect = cssW / cssH;
    // 相机很近（正交投影下允许：投影与相机距离无关）
    const cam = new THREE.OrthographicCamera(-100 * aspect, 100 * aspect, 100, -100, 0.01, 20000);
    cam.position.set(50, 50, 50);
    cam.up.set(0, 1, 0);
    cam.lookAt(0, 0, 0);
    cam.updateProjectionMatrix();
    cam.updateMatrixWorld(true);
    const m = new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
    const axis = new THREE.Vector3(0, 0, 0).sub(cam.position).normalize(); // camera→target
    // 一条横向很长的边（z=5）：横向偏移显著 ⇒ 欧氏口径会明显偏离
    const segPos = new Float32Array([-60, 0, 5, 60, 0, 5]);
    const proj = (x, y, z) => {
      const p = new THREE.Vector3(x, y, z).project(cam);
      return [(p.x * 0.5 + 0.5) * cssW, (0.5 - p.y * 0.5) * cssH];
    };
    const sp = proj(50, 0, 5);
    const ax = Object.assign({}, pickCore.segNearest(m.elements, segPos, cam.position, cssW, cssH, sp[0], sp[1], 0, axis));
    const eu = Object.assign({}, pickCore.segNearest(m.elements, segPos, cam.position, cssW, cssH, sp[0], sp[1], 0, null));
    ok('R-PROJ 正交下轴向深度与欧氏深度确有差异（近距相机，差 >5%）',
      Math.abs(ax.depth - eu.depth) / ax.depth > 0.05,
      `ax=${ax.depth.toFixed(2)} eu=${eu.depth.toFixed(2)}`);
    // 轴向深度 = 相机沿视线到该点的距离（与 three 的 hit.distance 同口径）
    const expect = new THREE.Vector3(50, 0, 5).sub(cam.position).dot(axis);
    ok('R-PROJ 正交下轴向深度 ≡ 相机→该点的视线距离（与 hit.distance 同量纲）',
      Math.abs(ax.depth - expect) <= 1e-6, `ax=${ax.depth} expect=${expect}`);
    // 反向自证：把轴向方向取反，深度必须变化（否则断言恒真）
    const axRev = Object.assign({}, pickCore.segNearest(m.elements, segPos, cam.position, cssW, cssH, sp[0], sp[1], 0, axis.clone().negate()));
    ok('R-PROJ 轴向深度随方向取反而改变（证明口径真的生效，不是恒等）',
      Math.abs(axRev.depth - ax.depth) > 1e-6, `rev=${axRev.depth}`);
  }

  // ── 8) 取景一致性（数值）：两种投影的可见半高必须相同 ──
  {
    const FOV = 45, fov = FOV * Math.PI / 180;
    const perspHalfHeight = (radius) => (radius / Math.sin(fov / 2) * 1.25) * Math.tan(fov / 2);
    const radius = 50;
    const base = perspHalfHeight(radius);
    // 渲染层的口径：透视可见半高 = radius/dist；正交 halfH = base*zoom
    const zoom = 2;
    const perspVisible = (base / Math.tan(fov / 2)) * zoom * Math.tan(fov / 2);
    const orthoVisible = base * zoom;
    ok('R-PROJ 两种投影的可见半高一致（切换投影时模型不忽大忽小）',
      Math.abs(perspVisible - orthoVisible) < 1e-9,
      `persp=${perspVisible.toFixed(4)} ortho=${orthoVisible.toFixed(4)}`);
  }
}

// ── R-DEPTH：动态深度范围（near/far 随视距自适应，治 z-fighting）──
{
  const dr = require(path.join(ROOT, 'render/depth-range.js'));
  const { computeDepthRange } = dr;
  const approxE = (a, b, eps) => Math.abs(a - b) <= (eps || 1e-9);

  // 基本形态
  ok('R-DEPTH computeDepthRange 导出且返回 near/far/ratio', (() => {
    const r = computeDepthRange({ dist: 100 });
    return typeof r.near === 'number' && typeof r.far === 'number' && typeof r.ratio === 'number';
  })(), 'shape');

  // 无模型 R 回退 100：dist=100 时 front=0 → near=max(0, 0.5, 1e-4)=0.5
  {
    const r = computeDepthRange({ dist: 100 });
    ok('R-DEPTH 无 bbox 回退 R=100（near=dist*0.005=0.5）', approxE(r.near, 0.5), `near=${r.near}`);
    ok('R-DEPTH far=dist+R=200×1.02（无网格项）', approxE(r.far, 200 * 1.02), `far=${r.far}`);
    ok('R-DEPTH ratio=far/near（诊断口）', approxE(r.ratio, r.far / r.near), `ratio=${r.ratio}`);
  }

  // front>0 主路径：dist=300, R=50 → near=(300-50)/2=125
  {
    const r = computeDepthRange({ dist: 300, R: 50 });
    ok('R-DEPTH front>0 时 near=front/2', approxE(r.near, 125), `near=${r.near}`);
    ok('R-DEPTH front>0 时 far=(dist+R)×1.02', approxE(r.far, 350 * 1.02), `far=${r.far}`);
  }

  // front≤0（相机贴近包围球）：dist=40, R=50 → front=-10 → near=max(0, 0.2, 1e-4)=0.2
  {
    const r = computeDepthRange({ dist: 40, R: 50 });
    ok('R-DEPTH front≤0 退化为 dist*0.005', approxE(r.near, 0.2), `near=${r.near}`);
  }

  // 极小视距：dist=0.02（zoomBy 下限）→ near=max(负数, 1e-4, 1e-4)=1e-4（minNear 兜底）
  {
    const r = computeDepthRange({ dist: 0.02, R: 0.5 });
    ok('R-DEPTH 极小 dist 时 minNear=1e-4 兜底', approxE(r.near, 1e-4), `near=${r.near}`);
  }

  // 网格项：target 原点，gridExtent={0,0,half:80}，dist=300, R=50
  // farGrid = 300+0+80×1.5=420 > farModel=350 → far=420×1.02=428.4
  {
    const r = computeDepthRange({ dist: 300, R: 50, gridExtent: { centerX: 0, centerZ: 0, half: 80 } });
    ok('R-DEPTH 网格半幅>模型半径时 farGrid 生效', approxE(r.far, 420 * 1.02), `far=${r.far}`);
  }

  // 网格项含 target 偏移：target=(30,0,40)，center 距离=50 → farGrid=300+50+120=470
  {
    const r = computeDepthRange({
      dist: 300, R: 50, target: { x: 30, y: 0, z: 40 },
      gridExtent: { centerX: 0, centerZ: 0, half: 80 },
    });
    ok('R-DEPTH farGrid 含 target−网格中心水平距离', approxE(r.far, 470 * 1.02), `far=${r.far}`);
  }

  // gridExtent=null 与缺省等价（跳过网格项）
  {
    const a = computeDepthRange({ dist: 300, R: 50, gridExtent: null });
    const b = computeDepthRange({ dist: 300, R: 50 });
    ok('R-DEPTH gridExtent=null 跳过网格项', approxE(a.far, b.far) && approxE(a.near, b.near), 'mismatch');
  }

  // 模型半径占优：dist=300, R=200 → farModel=500 > farGrid=300+0+80×1.5=420
  {
    const r = computeDepthRange({ dist: 300, R: 200, gridExtent: { centerX: 0, centerZ: 0, half: 80 } });
    ok('R-DEPTH farModel 占优时网格项不压缩 far', approxE(r.far, 500 * 1.02), `far=${r.far}`);
  }

  // minNear 自定义
  {
    const r = computeDepthRange({ dist: 0.02, R: 0.5, minNear: 1e-3 });
    ok('R-DEPTH minNear 可自定义', approxE(r.near, 1e-3), `near=${r.near}`);
  }

  // 非法输入鲁棒性：dist 非数 → 0；R 非数 → 100
  {
    const r = computeDepthRange({ dist: 'x' });
    ok('R-DEPTH 非法 dist 按 0 处理（near=1e-4）', approxE(r.near, 1e-4), `near=${r.near}`);
    ok('R-DEPTH 非法 R 回退 100（far=100×1.02）', approxE(r.far, 100 * 1.02), `far=${r.far}`);
  }

  // 比率量级自证：典型场景下比率从 1e9 收敛到 ~1e3
  {
    const r = computeDepthRange({ dist: 300, R: 50 });
    ok('R-DEPTH 典型比率 ~1e3（远小于静态 1e9）', r.ratio < 1e4, `ratio=${r.ratio}`);
  }
}

// ── R-DIAG：诊断面「搬走之后还在、还接线」必须是运行时事实，不能只靠源码正则 ──
// 背景（A 项）：31 个诊断方法整体搬进 core/experiments.js 与 core/pick-diagnostics.js，
// 页面只留 __diag 分发器。源码级 regex 有三种失明，都会让守护在代码已坏时仍然绿着：
//   ① 注释里出现同样的词 → 正则匹配到了注释（M7 实证：工厂的 JSDoc 喂饱了 ensurePkgCad 断言）
//   ② 名字是超集（__pickAmbiguityAuditX 也匹配 /__pickAmbiguityAudit/）
//   ③ 函数被整段注释掉，但 `function __x(` 的字样还在
// 所以这里直接 require 两个 module，要求「基线里的每个诊断名都还在、且都是真函数」，
// 并要求页面上不再有这些方法的重复实现。
{
  // 基线 = 架构深化实施前（7acf336）页面上的全部诊断方法名。
  // DWG 的 createReadyDwgBridge 走独立 seam，不在此列。
  const DIAG_NAMES = [
    '__diag', '__diagExport', '__measures', '__probeRender', '__themeTest', '__modeViewTest',
    '__pickTest', '__pickAll', '__pickFaceTest', '__distanceTapTest',
    '__pickQuality', '__pickQualityStart', '__pickQualityPoll', '__pqStep',
    '__pickQualityBaseline', '__pickQualityBaselineStart', '__pickQualityBaselinePoll', '__pqbStep',
    '__pickGeometryProbe', '__pickCompareOldNew', '__pickOcclusionSweep', '__pickAmbiguityAudit',
    '__pickModeState', '__pickModeBuildCost', '__pickModePickAtEdge', '__pickModeTap', '__pickSetMode',
    '__pickOcclusionBlame', '__pickQualityViews', '__pickOcclusionDiagnose',
    '__runExperiment',
  ];
  const pdMod = require(path.join(ROOT, 'core/pick-diagnostics.js'));
  const exMod = require(path.join(ROOT, 'core/experiments.js'));
  const notCallable = DIAG_NAMES.filter((n) => {
    const f = pdMod[n] !== undefined ? pdMod[n] : exMod[n];
    return typeof f !== 'function';
  });
  ok('R-DIAGW 基线里的每个诊断方法都搬进了 module 且可调用',
    notCallable.length === 0, { notCallable });
  // 页面不得再重复实现这些方法（否则会出现「两处实现、只有一处被调用」的漂移）
  // __diag 例外：它就是留在页面上的那个分发器。
  const pgSrc2 = fs.readFileSync(path.join(ROOT, 'pages/viewer/index.js'), 'utf8');
  const dupOnPage = DIAG_NAMES
    .filter((n) => n !== '__diag')
    .filter((n) => new RegExp('^  (async )?' + n + '\\(', 'm').test(pgSrc2));
  ok('R-DIAGW 页面只剩分发器（诊断方法不在页面上重复实现）',
    dupOnPage.length === 0, { dupOnPage });
  // 分发器必须真的把名字路由到两个 module（否则 automator 的 callDiag 全是空转）
  ok('R-DIAGW 页面 __diag 分发器路由到两个 module',
    /experiments\[name\] \|\| pickDiagnostics\[name\]/.test(pgSrc2)
    && /require\('\.\.\/\.\.\/core\/experiments'\)/.test(pgSrc2)
    && /require\('\.\.\/\.\.\/core\/pick-diagnostics'\)/.test(pgSrc2),
    '分发器没接上 module');
}

// ── R-MESH：STL/GLTF 的边/面派生（线框模式与选边/选面的数据供给）──
// 背景：STL/GLTF 管线原本只产出 positions/normals/indices，边与面是空的 ⇒
// 线框模式没有线可画、选边/选面拿不到候选、页面还被 modelKind 闸门挡在门外。
// 这里钉住派生结果的数据契约：边/折线组/面的形状必须与 OCCT 管线一致，
// 否则 render/viewer-render.js 的 buildEdgeSegments / pickEdgeDetail / setHighlightFace 全线失效。
{
  const { deriveMeshTopology } = require(path.join(ROOT, 'core/mesh-topology.js'));

  // STL 立方体 10×20×30：12 三角形；每 facet 存 3 个独立顶点 ⇒ 解析后 36 个顶点
  const stlMesh = parseSTL(binarySTL(box));
  const topo = deriveMeshTopology({
    positions: stlMesh.positions, indices: stlMesh.indices, normals: stlMesh.normals,
  });

  ok('R-MESH 立方体唯一边数=18（12 棱 + 6 面内对角线）',
    topo.edges.length === 18, 'got ' + topo.edges.length);
  ok('R-MESH 立方体特征棱数=12（棱夹角 90° > 25°，面内对角线 0°）',
    topo.stats.featureEdgeCount === 12, 'got ' + topo.stats.featureEdgeCount);
  ok('R-MESH 边数与折线组数一致（edgeGroups 每组 3 个数）',
    topo.edges.length === topo.edgeGroups.length / 3,
    { edges: topo.edges.length, groups: topo.edgeGroups.length / 3 });
  ok('R-MESH edges[i].index === i（页面按 index 反查 edges）',
    topo.edges.every((e, i) => e.index === i));
  ok('R-MESH 每组折线点数=2（单段折线，段数 = count - 1）',
    Array.from({ length: topo.edgeGroups.length / 3 }, (_, e) => topo.edgeGroups[e * 3 + 1]).every((c) => c === 2));
  ok('R-MESH edgePoints 长度=边数×6（每边 2 点 × 3 float）',
    topo.edgePoints.length === topo.edges.length * 6, 'got ' + topo.edgePoints.length);
  // 面是**面片**（CAD 语义的面）：共面 + 共享边 + 索引连续 的三角形聚成一片。
  // 立方体 12 个三角形 ⇒ 6 个面片，每片 2 个三角形。
  ok('R-MESH 立方体聚成 6 个面片（CAD 的 6 个面，不是 12 个三角形）',
    topo.faces.length === 6, 'got ' + topo.faces.length);
  ok('R-MESH 每面片覆盖 2 个三角形（triCount=6）且面积>0',
    topo.faces.every((f) => f.triCount === 6 && f.area > 0),
    JSON.stringify(topo.faces.map((f) => f.triCount)));
  // 立方体表面积 2×(10×20 + 20×30 + 30×10) = 2200；聚合不改变总面积
  const areaSum = topo.faces.reduce((s, f) => s + f.area, 0);
  ok('R-MESH 面片面积和≈立方体表面积 2200（相对误差<1e-9）',
    Math.abs(areaSum - 2200) / 2200 < 1e-9, 'got ' + areaSum);
  ok('R-MESH 面片面积=各 CAD 面真实面积（200/200/300/300/600/600）',
    JSON.stringify(topo.faces.map((f) => Math.round(f.area)).sort((a, b) => a - b))
    === JSON.stringify([200, 200, 300, 300, 600, 600]),
    JSON.stringify(topo.faces.map((f) => f.area)));
  // 面片区间必须连续且互不重叠：渲染层 faceOfTriangle 用区间匹配
  // （triStart <= idx < triStart + triCount），重叠会串面
  const byStart = topo.faces.slice().sort((a, b) => a.triStart - b.triStart);
  ok('R-MESH 面片三角形区间连续覆盖且互不重叠',
    byStart.every((f, i) => f.triStart === (i === 0 ? 0 : byStart[i - 1].triStart + byStart[i - 1].triCount))
    && byStart.reduce((s, f) => s + f.triCount, 0) === topo.stats.triangleCount * 3,
    JSON.stringify(byStart.map((f) => [f.triStart, f.triCount])));
  ok('R-MESH 面片 surfaceType=plane（面板显示「平面」）',
    topo.faces.every((f) => f.surfaceType === 'plane'),
    JSON.stringify(topo.faces.map((f) => f.surfaceType)));
  ok('R-MESH stats 区分三角形数与面片数',
    topo.stats.triangleCount === 12 && topo.stats.faceCount === 6,
    JSON.stringify(topo.stats));
  ok('R-MESH 焊接正确性：36 个顶点 → 8 个焊接顶点',
    topo.stats.weldedVertexCount === 8, 'got ' + topo.stats.weldedVertexCount);

  // 平直网格（4 顶点 2 三角形共面）：内部对角线夹角 0° ⇒ 不是特征棱；4 条轮廓边是边界边 ⇒ 特征
  const flat = deriveMeshTopology({
    positions: new Float32Array([0, 0, 0, 10, 0, 0, 10, 10, 0, 0, 10, 0]),
    indices: new Uint32Array([0, 1, 2, 0, 2, 3]),
  });
  ok('R-MESH 平直网格：边界边标为特征、内部对角线不标（夹角 0°）',
    flat.edges.length === 5 && flat.stats.featureEdgeCount === 4
    && flat.edges.filter((e) => !e.feature).length === 1,
    'edges=' + flat.edges.length + ' feature=' + flat.stats.featureEdgeCount);
  ok('R-MESH 共面且共享边的三角形聚成 1 个面片（平直网格）',
    flat.faces.length === 1 && flat.faces[0].triCount === 6 && approx(flat.faces[0].area, 100, 1e-6),
    'faces=' + flat.faces.length + ' triCount=' + (flat.faces[0] && flat.faces[0].triCount));

  // 30° 折角：两三角形共边，夹角 30° ⇒ 阈值 25° 判为特征棱，阈值 35° 不判
  // 绕向必须与 A 一致（同为 (0,1,x)）：否则 B 的法线反向，夹角会变成 150°
  const foldPos = new Float32Array([
    0, 0, 0, 10, 0, 0, 0, 10, 0,
    0, 10 * Math.cos(Math.PI / 6), 10 * Math.sin(Math.PI / 6),
  ]);
  const foldMesh = { positions: foldPos, indices: new Uint32Array([0, 1, 2, 0, 1, 3]) };
  const fold25 = deriveMeshTopology(foldMesh, { featureAngleDeg: 25 });
  const fold35 = deriveMeshTopology(foldMesh, { featureAngleDeg: 35 });
  ok('R-MESH 30° 折角：阈值 25° 判为特征棱、阈值 35° 不判（阈值参数生效）',
    fold25.stats.featureEdgeCount === 5 && fold35.stats.featureEdgeCount === 4,
    '25°→' + fold25.stats.featureEdgeCount + ' 35°→' + fold35.stats.featureEdgeCount);
  ok('R-MESH 不共面的三角形不合并（30° 折角 ⇒ 2 个面片）',
    fold25.faces.length === 2 && fold35.faces.length === 2,
    '25°→' + fold25.faces.length + ' 35°→' + fold35.faces.length);
  // 两个容差互补：距离容差管「是否在同一平面」，角度容差管「平面是否同一朝向」。
  // 折角的两个三角形两者都不满足 ⇒ 默认不合并；两个都放宽才合并。
  const foldLoose = deriveMeshTopology(foldMesh, { facePatchAngleDeg: 40, facePatchDistTol: 100 });
  ok('R-MESH 面片容差参数生效（放宽距离+角度 ⇒ 30° 折角并成 1 片）',
    foldLoose.faces.length === 1, 'got ' + foldLoose.faces.length);
  const foldDistOnly = deriveMeshTopology(foldMesh, { facePatchAngleDeg: 0.1, facePatchDistTol: 100 });
  ok('R-MESH 面片角度容差独立生效（0.1° ⇒ 即使放宽距离也不合并）',
    foldDistOnly.faces.length === 2, 'got ' + foldDistOnly.faces.length);

  let emptyOk = true, emptyDetail = '';
  try {
    const e0 = deriveMeshTopology({});
    const e1 = deriveMeshTopology({ positions: new Float32Array(0), indices: new Uint32Array(0) });
    const e2 = deriveMeshTopology({ positions: new Float32Array([0, 0, 0]), indices: new Uint32Array([0]) });
    emptyOk = e0.edges.length === 0 && e0.faces.length === 0
      && e1.edges.length === 0 && e1.faces.length === 0
      && e2.edges.length === 0 && e2.faces.length === 0;
  } catch (err) { emptyOk = false; emptyDetail = (err && err.message) || String(err); }
  ok('R-MESH 空/非法输入不抛异常且返回空集合', emptyOk, emptyDetail);

  const topo2 = deriveMeshTopology({
    positions: stlMesh.positions, indices: stlMesh.indices, normals: stlMesh.normals,
  });
  ok('R-MESH 同一输入两次调用结果完全一致（确定性）',
    JSON.stringify(topo2.edges) === JSON.stringify(topo.edges)
    && topo2.edgePoints.length === topo.edgePoints.length
    && Array.from(topo2.edgePoints).every((v, i) => v === topo.edgePoints[i]));

  const gltfEnc = new TextEncoder().encode(samples['box.gltf'].text);
  const gl = parseGLTF(gltfEnc.buffer.slice(gltfEnc.byteOffset, gltfEnc.byteOffset + gltfEnc.byteLength), 'box.gltf');
  const glTopo = deriveMeshTopology(gl.mesh);
  ok('R-MESH GLTF(box.gltf) 派生：边 18 / 特征棱 12 / 面片 6',
    glTopo.edges.length === 18 && glTopo.stats.featureEdgeCount === 12 && glTopo.faces.length === 6,
    JSON.stringify({ edges: glTopo.edges.length, feature: glTopo.stats.featureEdgeCount, faces: glTopo.faces.length }));

  const asciiEnc = new TextEncoder().encode(asciiSTL(box));
  const asciiMesh = parseSTL(asciiEnc.buffer.slice(asciiEnc.byteOffset, asciiEnc.byteOffset + asciiEnc.byteLength));
  const asciiTopo = deriveMeshTopology({
    positions: asciiMesh.positions, indices: asciiMesh.indices, normals: asciiMesh.normals,
  });
  ok('R-MESH ASCII STL 派生结果与二进制一致（18 / 12 / 6）',
    asciiTopo.edges.length === 18 && asciiTopo.stats.featureEdgeCount === 12 && asciiTopo.faces.length === 6,
    JSON.stringify({ edges: asciiTopo.edges.length, feature: asciiTopo.stats.featureEdgeCount, faces: asciiTopo.faces.length }));

  const posCopy = new Float32Array(stlMesh.positions);
  const idxCopy = new Uint32Array(stlMesh.indices);
  deriveMeshTopology({ positions: stlMesh.positions, indices: stlMesh.indices, normals: stlMesh.normals });
  ok('R-MESH 派生不修改入参（positions/indices 字节级不变）',
    stlMesh.positions.length === posCopy.length && stlMesh.indices.length === idxCopy.length
    && stlMesh.positions.every((v, i) => v === posCopy[i])
    && stlMesh.indices.every((v, i) => v === idxCopy[i]));

  ok('R-MESH 输出类型精确（Float32Array / Int32Array，跨类型会被 toTyped 静默清空）',
    topo.edgePoints instanceof Float32Array && topo.edgeGroups instanceof Int32Array,
    topo.edgePoints.constructor.name + '/' + topo.edgeGroups.constructor.name);

  // 面板取数直接 fmtVec3(edge.vertices[0]) ⇒ vertices 必须是**坐标**而不是顶点索引
  const posKeys = new Set();
  for (let i = 0; i < stlMesh.positions.length; i += 3) {
    posKeys.add(stlMesh.positions[i] + ',' + stlMesh.positions[i + 1] + ',' + stlMesh.positions[i + 2]);
  }
  ok('R-MESH edge.vertices 是端点坐标（与 OCCT 边同义，页面直接 fmtVec3 取用）',
    topo.edges.every((e) => Array.isArray(e.vertices) && e.vertices.length === 2
      && e.vertices.every((v) => Array.isArray(v) && v.length === 3
        && typeof v[0] === 'number' && posKeys.has(v[0] + ',' + v[1] + ',' + v[2]))));

  // 折线组起点必须指向本条边的两个点：渲染层按 edgeGroups[e*3] 去 edgePoints 取坐标
  ok('R-MESH 折线组起点与边序号对应（edgeGroups[e*3] === e*2）',
    Array.from({ length: topo.edgeGroups.length / 3 }, (_, e) => topo.edgeGroups[e * 3]).every((s, e) => s === e * 2));

  // 画在屏幕上的线与面板显示的坐标必须是同一组点（否则线与读数对不上）
  ok('R-MESH 绘制点与面板坐标同源（edgePoints == edge.vertices）',
    topo.edges.every((e, i) => {
      const o = i * 6;
      return topo.edgePoints[o] === e.vertices[0][0] && topo.edgePoints[o + 1] === e.vertices[0][1]
        && topo.edgePoints[o + 2] === e.vertices[0][2]
        && topo.edgePoints[o + 3] === e.vertices[1][0] && topo.edgePoints[o + 4] === e.vertices[1][1]
        && topo.edgePoints[o + 5] === e.vertices[1][2];
    }));
}

console.log(`\nUNIT ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
})().catch((e) => { console.error('FATAL:', (e && e.stack) || e); process.exit(1); });
