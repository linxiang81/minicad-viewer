// worker-tests.js — 测试页的测试实现（**仅测试页使用**，不参与产品运行路径）。
//
// 设计：所有测试登记在 TESTS 注册表里，页面按注册表渲染并调用 runTest(id)。
// 以后新增/修改测试只需改这一处（+ 页面自动出现对应入口）。
//
// 注意：各测试都走**产品真实桥接层**（core/worker-bridge）与真实解析路径
// （core/model），因此结果对产品行为有直接参考价值。
const { createBridge } = require('./worker-bridge');
const { createDwgBridge } = require('./dwg-bridge');
const { loadModel } = require('./model');
const { writeBufferToUserData } = require('./file-intake');
const { createDiag, readTrail, readUnfinishedRun } = require('./diag');
const samples = require('../assets/samples');

// 与 p05 golden 一致的方盒期望值（回归断言用；相对误差 1e-6）
const BOX_GOLDEN = { volume: 6000, area: 2200, length: 480, edgeCount: 12, triangleCount: 12 };

function strToBuf(s) {
  const a = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) a[i] = s.charCodeAt(i) & 0xff;
  return a.buffer;
}

function relErr(a, b) {
  const m = Math.max(Math.abs(a), Math.abs(b), 1e-12);
  return Math.abs(a - b) / m;
}

function sampleOf(key) {
  const s = samples[key];
  if (!s) throw new Error('示例不存在：' + key);
  return s;
}

function sampleText(key) {
  const s = sampleOf(key);
  if (s.text == null) throw new Error(key + ' 不是文本示例（用 dwgSmokeTest）');
  return s.text;
}

function sampleBuffer(key) {
  const s = sampleOf(key);
  if (s.b64) return wx.base64ToArrayBuffer(s.b64);
  return strToBuf(s.text || '');
}

// 挂到桥上的阶段/进度回显（页面显示用）
function bindProgress(bridge, onStage) {
  if (!onStage) return () => {};
  const offProg = bridge.onProgress((m) => onStage({ kind: 'progress', stage: m.stage, pct: m.pct }));
  const offDiag = bridge.onDiag((d) => onStage({ kind: 'diag', diag: d }));
  return () => { offProg(); offDiag(); };
}

// ── 测试 1：内核两阶段加载（primary → secondary 填充共享 table → kernel ready）──
// 直接验证 §3.2 加载序列与 ABI 常量（SHARED_INIT/PH_MAX 改动后必跑）。
async function kernelLoadTest({ onStage } = {}) {
  const bridge = createBridge();
  const off = bindProgress(bridge, onStage);
  const t0 = Date.now();
  try {
    await bridge.ensureReady();
    const ms = Date.now() - t0;
    return {
      ok: true,
      ms,
      wire: bridge.getWire(),
      state: bridge.getState(),
      kernel: bridge.getDiagnostics(),
      note: 'kernel-ready 的 instantiateMs/secondaryLoaded/placeholderCalls 见 kernel 字段',
    };
  } catch (e) {
    return { ok: false, ms: Date.now() - t0, error: (e && e.message) || String(e), stage: bridge.getStage(), fatal: bridge.getFatal() };
  } finally {
    off();
    try { await bridge.close(); } catch (e) { /* ignore */ }
  }
}

// ── 测试 2：STEP/BREP 解析冒烟（走真实 Worker 解析 + 测量）──
async function parseSmokeTest({ sampleKey = 'box.step', onStage } = {}) {
  const text = sampleText(sampleKey);
  const method = sampleKey.indexOf('.brep') >= 0 ? 'fromBREP' : 'importStep';
  const bridge = createBridge();
  const off = bindProgress(bridge, onStage);
  const t0 = Date.now();
  try {
    await bridge.ensureReady();
    const initMs = Date.now() - t0;
    const t1 = Date.now();
    const res = await bridge.parse({ fileName: sampleKey, method, text, statsOnly: true });
    const parseMs = Date.now() - t1;
    const ms = (res && res.measures) || {};
    const checks = [];
    if (sampleKey === 'box.step') {
      for (const k of Object.keys(BOX_GOLDEN)) {
        const got = ms[k];
        const exp = BOX_GOLDEN[k];
        const ok = typeof got === 'number' && relErr(got, exp) < 1e-6;
        checks.push({ field: k, expected: exp, got, ok });
      }
    } else {
      checks.push({ field: 'triangleCount', expected: '>0', got: ms.triangleCount, ok: (ms.triangleCount || 0) > 0 });
    }
    const ok = checks.every((c) => c.ok);
    return {
      ok,
      initMs, parseMs,
      wire: bridge.getWire(),
      measures: ms,
      metadata: (res && res.metadata) || null,
      checks,
      golden: sampleKey === 'box.step' ? BOX_GOLDEN : null,
    };
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e), stage: bridge.getStage(), fatal: bridge.getFatal() };
  } finally {
    off();
    try { await bridge.close(); } catch (e) { /* ignore */ }
  }
}

// ── 测试 3：DWG 转换冒烟（走真实 dwg-bridge + model 路径；一文件一 Worker）──
async function dwgSmokeTest({ sampleKey = 'plan.dwg', onStage } = {}) {
  const buf = sampleBuffer(sampleKey);
  const { savedPath } = await writeBufferToUserData(buf, sampleKey.replace(/\./g, '_') + '.dwg', 'dwg');
  const bridge = createDwgBridge();
  const t0 = Date.now();
  try {
    if (onStage) bridge.onProgress((m) => onStage({ kind: 'progress', stage: m.stage, pct: m.pct }));
    const res = await loadModel({ savedPath, name: sampleKey, format: 'dwg', size: buf.byteLength, bridge });
    const ms = (res && res.measures) || {};
    const ents = (res && res.entities) || [];
    return {
      ok: ents.length > 0,
      ms: Date.now() - t0,
      convertMs: ((res && res.timings) || {}).convertMs,
      entityCount: ents.length,
      solids: ((res && res.metadata) || {}).solids,
      shapeType: ms.shapeType,
      wire: bridge.getWire(),
      note: 'entityCount>0 即线框几何可用；solids>0 会弹 3D 实体提示',
    };
  } catch (e) {
    return { ok: false, ms: Date.now() - t0, error: (e && e.message) || String(e), wire: bridge.getWire(), fatal: bridge.getFatal() };
  } finally {
    try { bridge.dispose(); } catch (e) { /* ignore */ }
  }
}

// ── 测试 4/5/6：内存探针（grow / churn / spin）──
// 注意：churn/spin 是**故意压力测试**，真机（尤其 iOS）可能触发进程被杀；
// 页面侧必须先弹确认框。探针后 Worker 一律关闭（不可复用）。
async function memoryProbe({ mode = 'grow', targetMB = 64, iterations = 20000, seconds = 5, sampleKey = 'box.step', onStage } = {}) {
  const text = sampleText(sampleKey);
  const bridge = createBridge();
  const off = bindProgress(bridge, onStage);
  const t0 = Date.now();
  try {
    await bridge.ensureReady();
    let out;
    if (mode === 'grow') out = await bridge.growProbe(targetMB);
    else if (mode === 'churn') out = await bridge.churnProbe(text, iterations, 'release');
    else out = await bridge.spinProbe(text, seconds);
    return { ok: true, mode, ms: Date.now() - t0, result: out, wire: bridge.getWire() };
  } catch (e) {
    return { ok: false, mode, ms: Date.now() - t0, error: (e && e.message) || String(e), stage: bridge.getStage() };
  } finally {
    off();
    try { await bridge.close(); } catch (e) { /* ignore */ }
  }
}

// ── 证据：崩溃后取证（不加载内核，主线程即可）──
function evidence() {
  const unfinished = readUnfinishedRun();
  let device = null;
  try { device = createDiag({ scope: 'main' }).toJSON().device; } catch (e) { device = String(e); }
  const trail = readTrail();
  return { ok: true, unfinished, device, trailCount: trail.length, trail };
}

// ── 测试注册表（新增测试只需在此追加一项）──
const TESTS = [
  { id: 'kernel-load', title: '内核两阶段加载', desc: 'primary → secondary 填充共享 table → kernel ready（§3.2 加载序列 + ABI）', run: kernelLoadTest },
  { id: 'parse-step', title: 'STEP 解析冒烟（box.step）', desc: '真实 Worker 解析 + 测量，与 golden 逐位比对（vol/area/len/edges/tris）', run: (ctx) => parseSmokeTest(Object.assign({ sampleKey: 'box.step' }, ctx)) },
  { id: 'parse-brep', title: 'BREP 解析冒烟（box.brep）', desc: '真实 Worker 解析 + 测量（volume 期望 6000）', run: (ctx) => parseSmokeTest(Object.assign({ sampleKey: 'box.brep' }, ctx)) },
  { id: 'parse-compound', title: '复合体 STEP 解析（compound.step）', desc: '多实体 STEP 解析冒烟（triangleCount>0）', run: (ctx) => parseSmokeTest(Object.assign({ sampleKey: 'compound.step' }, ctx)) },
  { id: 'dwg-plan', title: 'DWG 转换冒烟（plan.dwg）', desc: '真实 dwg-bridge + model 路径；entityCount>0 即线框可用', run: (ctx) => dwgSmokeTest(Object.assign({ sampleKey: 'plan.dwg' }, ctx)) },
  { id: 'dwg-solid', title: '3D 实体 DWG（solid.dwg）', desc: '含 3DSOLID 的图纸：验证 solids 元信息与提示路径', run: (ctx) => dwgSmokeTest(Object.assign({ sampleKey: 'solid.dwg' }, ctx)) },
  { id: 'mem-grow', title: '内存探针 · grow（+64MB）', desc: '让 Worker 直接增长线性内存，观察 memory.grow 行为', run: (ctx) => memoryProbe(Object.assign({ mode: 'grow', targetMB: 64 }, ctx)), danger: true },
  { id: 'mem-churn', title: '内存探针 · churn（2 万次分配释放）', desc: '小形状循环分配/释放；iOS 上历史上会杀进程（确认后运行）', run: (ctx) => memoryProbe(Object.assign({ mode: 'churn', iterations: 20000 }, ctx)), danger: true },
  { id: 'mem-spin', title: '内存探针 · spin（5s 纯计算）', desc: '纯 wasm 计算持续 5 秒，观察超时/被杀行为', run: (ctx) => memoryProbe(Object.assign({ mode: 'spin', seconds: 5 }, ctx)), danger: true },
  { id: 'evidence', title: '取证：未完成轨迹 + 设备信息', desc: '读取持久化诊断轨迹（崩溃后仍可取）', run: () => evidence() },
];

async function runTest(id, ctx) {
  const t = TESTS.filter((x) => x.id === id)[0];
  if (!t) return { ok: false, error: '未知测试：' + id };
  return t.run(ctx || {});
}

module.exports = { TESTS, runTest, evidence, BOX_GOLDEN };
