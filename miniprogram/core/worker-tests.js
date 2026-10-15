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
const { writeBufferToUserData, readStepText } = require('./file-intake');
const { createDiag, readTrail, readUnfinishedRun, readWarnings } = require('./diag');
const history = require('./history'); // 「最近文件」：大文件不上机，改走这里取 savedPath
const samples = require('../assets/samples');

// 与 p05 golden 一致的方盒期望值（回归断言用；相对误差 1e-6）
//
// ⚠️ length 是 240，不是历史记录里的 480 —— 这是 2026-10-03 的一次**故意的基线变更**。
// 方盒尺寸 10×20×30（由 geoBB [0,0,0,10,20,30]、volume 6000、area 2200 三者互洽确认），
// 12 条边 = 4×10 + 4×20 + 4×30 = **240**，可独立算出、不依赖被测代码。
// 旧值 480 来自 BRepGProp::LinearProperties：它按「边出现次数」积分，闭合实体的每条边
// 有 2 个相邻面 ⇒ 同一条边被积分两次。「总边长」对用户就是每条边加一次，故取 240。
// 见 doc/ios-phase1-verdict.md §1.16。
const BOX_GOLDEN = { volume: 6000, area: 2200, length: 240, edgeCount: 12, triangleCount: 12 };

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

function appInstance() {
  try { return getApp(); } catch (e) { return null; }
}

// ── 内核就绪桥：与 viewer 的 _createReadyBridge 同一套三级兜底 ──
// 为什么要：secondary wasm 在 **pkg-step 分包里**，Worker 实例化前必须确保分包已
// **激活**。真机实测（bugfix/oom 轮次）：wx.loadSubpackage 报 success 之后，
// Worker 里 WXWebAssembly.instantiate 仍可能报 load wasm failed；只有导航到
// 分包占位页激活后才读得到。
// 测试页原先直接 createBridge()，于是真机上每个需要内核的测试项都在
// primary-ready 之后失败 —— 而模拟器因为分包文件就在本地磁盘上，所以测不出来。
// 每一级失败都先 close 再重建，不留悬挂 Worker；全失败时抛最后一个错误。
//
// ⚠️ pkg-cad 也必须在第一级之前就确保（真机实测：冷启动/非首页入口下 primary wasm
// 从未下载 ⇒ load wasm failed）。它和 pkg-step 的区别只是「它还在 welcome 的
// preloadRule 里」，所以首页路径恰好没事——正因如此这条分支在模拟器上零覆盖。
async function createReadyBridge() {
  const app = appInstance();
  const make = () => createBridge();
  const kill = (b) => { try { b.close({ force: true }); } catch (e) { /* ignore */ } };
  // 一级：只做「不跳页」的提前下载（ensurePkgCad 内部不含 navigateTo）
  try { if (app && app.ensurePkgCad) await app.ensurePkgCad(); } catch (e) {}
  let b = make();
  try { await b.ensureReady(); return b; } catch (e) { kill(b); }
  try { if (app && app.ensurePkgStep) await app.ensurePkgStep(); } catch (e) {}
  b = make();
  try { await b.ensureReady(); return b; } catch (e) { kill(b); }
  // 二级：导航激活 —— 到这里已经确认实例化失败，跳转本来就是既有成本
  try { if (app && app.warmupPkgCadByNavigation) await app.warmupPkgCadByNavigation(); } catch (e) {}
  try { if (app && app.warmupPkgStepByNavigation) await app.warmupPkgStepByNavigation(); } catch (e) {}
  b = make();
  try { await b.ensureReady(); return b; } catch (e) { kill(b); throw e; }
}

// DWG 桥同理：LibreDWG wasm 在 pkg-dwg 分包里，语义与 ensurePkgStep 一致
async function createReadyDwgBridge() {
  const app = appInstance();
  const make = () => createDwgBridge();
  const kill = (b) => { try { b.dispose(); } catch (e) { /* ignore */ } };
  let b = make();
  try { await b.ensureReady(); return b; } catch (e) { kill(b); }
  try { if (app && app.ensurePkgDwg) await app.ensurePkgDwg(); } catch (e) {}
  b = make();
  try { await b.ensureReady(); return b; } catch (e) { kill(b); throw e; }
}

// ── 测试 1：内核两阶段加载（primary → secondary 填充共享 table → kernel ready）──
// 直接验证 §3.2 加载序列与 ABI 常量（SHARED_INIT/PH_MAX 改动后必跑）。
async function kernelLoadTest({ onStage } = {}) {
  const t0 = Date.now();
  let bridge = null;
  let off = () => {};
  try {
    bridge = await createReadyBridge();
    off = bindProgress(bridge, onStage);
    const ms = Date.now() - t0;
    return {
      ok: true,
      ms,
      wire: bridge.getWire(),
      // 实验 Worker 开没开（§1.28）。真机上「开没开」必须可读，否则报告里没有这个量，
      // 而这一轮的全部结论都取决于它 —— 靠猜的话数字没法解释。
      workerMode: bridge.getWorkerMode(),
      state: bridge.getState(),
      kernel: bridge.getDiagnostics(),
      note: 'kernel-ready 的 instantiateMs/secondaryLoaded/placeholderCalls 见 kernel 字段',
    };
  } catch (e) {
    return {
      ok: false, ms: Date.now() - t0,
      error: (e && e.message) || String(e),
      stage: bridge ? bridge.getStage() : 'bridge-create',
      fatal: bridge ? bridge.getFatal() : null,
    };
  } finally {
    off();
    if (bridge) { try { await bridge.close(); } catch (e) { /* ignore */ } }
  }
}

// ── 测试 2：STEP/BREP 解析冒烟（走真实 Worker 解析 + 测量）──
async function parseSmokeTest({ sampleKey = 'box.step', onStage } = {}) {
  const text = sampleText(sampleKey);
  const method = sampleKey.indexOf('.brep') >= 0 ? 'fromBREP' : 'importStep';
  const t0 = Date.now();
  let bridge = null;
  let off = () => {};
  try {
    bridge = await createReadyBridge();
    off = bindProgress(bridge, onStage);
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
      // 实验 Worker 开没开（§1.28）。真机上「开没开」必须可读，否则报告里没有这个量，
      // 而这一轮的全部结论都取决于它 —— 靠猜的话数字没法解释。
      workerMode: bridge.getWorkerMode(),
      measures: ms,
      metadata: (res && res.metadata) || null,
      checks,
      golden: sampleKey === 'box.step' ? BOX_GOLDEN : null,
      // 每阶段耗时：iOS 真机上慢在哪一段（import/measure/edges/faces/tessellate）
      stages: (bridge.getDiagnostics() && bridge.getDiagnostics().stages) || null,
    };
  } catch (e) {
    return {
      ok: false, error: (e && e.message) || String(e),
      stage: bridge ? bridge.getStage() : 'bridge-create',
      fatal: bridge ? bridge.getFatal() : null,
    };
  } finally {
    off();
    if (bridge) { try { await bridge.close(); } catch (e) { /* ignore */ } }
  }
}

// ── 测试 3：DWG 转换冒烟（走真实 dwg-bridge + model 路径；一文件一 Worker）──
async function dwgSmokeTest({ sampleKey = 'plan.dwg', onStage } = {}) {
  const buf = sampleBuffer(sampleKey);
  const { savedPath } = await writeBufferToUserData(buf, sampleKey.replace(/\./g, '_') + '.dwg', 'dwg');
  const t0 = Date.now();
  let bridge = null;
  try {
    bridge = await createReadyDwgBridge();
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
      // 实验 Worker 开没开（§1.28）。真机上「开没开」必须可读，否则报告里没有这个量，
      // 而这一轮的全部结论都取决于它 —— 靠猜的话数字没法解释。
      workerMode: bridge.getWorkerMode(),
      note: 'entityCount>0 即线框几何可用；solids>0 会弹 3D 实体提示',
    };
  } catch (e) {
    return {
      ok: false, ms: Date.now() - t0,
      error: (e && e.message) || String(e),
      wire: bridge ? bridge.getWire() : null,
      fatal: bridge ? bridge.getFatal() : null,
    };
  } finally {
    if (bridge) { try { bridge.dispose(); } catch (e) { /* ignore */ } }
  }
}

// ── 测试 4/5/6：内存探针（grow / churn / spin）──
// 注意：churn/spin 是**故意压力测试**，真机（尤其 iOS）可能触发进程被杀；
// 页面侧必须先弹确认框。探针后 Worker 一律关闭（不可复用）。
async function memoryProbe({ mode = 'grow', targetMB = 64, iterations = 20000, seconds = 5, timeBudgetMs = null, sampleKey = 'box.step', onStage } = {}) {
  const text = sampleText(sampleKey);
  const t0 = Date.now();
  let bridge = null;
  let off = () => {};
  try {
    bridge = await createReadyBridge();
    off = bindProgress(bridge, onStage);
    let out;
    if (mode === 'grow') out = await bridge.growProbe(targetMB);
    else if (mode === 'churn') out = await bridge.churnProbe(text, iterations, 'release', timeBudgetMs);
    else out = await bridge.spinProbe(text, seconds);
    return { ok: true, mode, ms: Date.now() - t0, result: out, wire: bridge.getWire(), workerMode: bridge.getWorkerMode() };
  } catch (e) {
    return {
      ok: false, mode, ms: Date.now() - t0,
      error: (e && e.message) || String(e),
      stage: bridge ? bridge.getStage() : 'bridge-create',
    };
  } finally {
    off();
    if (bridge) { try { await bridge.close(); } catch (e) { /* ignore */ } }
  }
}

// bench 探针可选的被测调用（与 parse-worker 的 BENCH_CALLS 白名单一一对应）
// 用来判别「iOS 上所有 embind 调用都慢」还是「只有 GProp 那类慢」：
// getShapeType 是最轻的一档（只读类型），若它也 ~35ms/次 → 是调用路径本身；
// 若它很快而 getVolume 很慢 → 是 GProp 浮点积分特有的问题。
// noop 是对照组（不调 wasm）：先把循环骨架的开销量出来，剩下的差值才是 wasm 的账。
// ⚠️ 读数前先看 workerMode：iOS 上「标准 Worker」会慢几十倍（实测 28.53 vs
// experimental 1803 ops/s），那个倍率不是 iOS 的性能特征，而是 Worker 配置问题。
// 在 experimental 下 iOS 比 PC/JIT 还快，本档的倍率会小到看不出差别 —— 这才是正常状态。
const BENCH_CALLS = [
  { k: 'getVolume', label: '体积' },
  { k: 'getShapeType', label: '形状类型' },
  { k: 'getLength', label: '长度' },
  { k: 'getSurfaceArea', label: '表面积' },
  { k: 'getBoundingBox', label: '包围盒' },
  { k: 'noop', label: '空转对照' },
];

// ── 吞吐探针：一次运行同时判 H3（解释器吞吐）与 H6（Worker 是否真并行）──
// Worker 侧回执 ops/s（固定时长纯计算）；主线程侧同时采集心跳 maxGapMs/ticks。
// 解读：两端各跑一次算 ops/s 比值（iOS 落后 ≥5× 即 H3）；
//       maxGapMs ≈ bench 时长且 ticks≈0 → H6（一条长任务会冻结整个小程序）。
// call 切换被测调用；checkpoints 是运行内吞吐曲线（每 250ms 一个累计 μs/op 点），
// 用来判「同一次运行内吞吐有没有爬升」——1s/3s/10s 三档看不出这个，因为每档都是独立进程。
async function benchProbeTest({ sampleKey = 'box.step', ms = 3000, call = 'getVolume', onStage } = {}) {
  const text = sampleText(sampleKey);
  const t0 = Date.now();
  let bridge = null;
  let off = () => {};
  try {
    bridge = await createReadyBridge();
    off = bindProgress(bridge, onStage);
    const out = await bridge.benchProbe(text, ms, call);
    const stats = (out && out.stats) || {};
    const hb = (out && out.heartbeat) || null;
    return {
      ok: true,
      mode: 'bench',
      ms: Date.now() - t0,
      call: stats.call || call,
      sampleKey,
      checkpoints: stats.checkpoints || null,
      opsPerSec: stats.opsPerSec,
      avgUsPerOp: stats.avgUsPerOp,
      iterations: stats.iterations,
      elapsedMs: stats.elapsedMs,
      importMs: stats.importMs,
      timerZeroDiffRatio: stats.timerZeroDiffRatio,
      timerResolutionMs: stats.timerResolutionMs,
      kernelReadyWasmBytes: stats.kernelReadyWasmBytes,
      wasmBytes: stats.wasmBytes,
      // H6 判据：Worker 计算期间主线程心跳的最大空档与总打点数
      maxGapMs: hb ? hb.maxGapMs : null,
      ticks: hb ? hb.ticks : null,
      heartbeatDurationMs: hb ? hb.durationMs : null,
      result: out,
      wire: bridge.getWire(),
      // 实验 Worker 开没开（§1.28）。真机上「开没开」必须可读，否则报告里没有这个量，
      // 而这一轮的全部结论都取决于它 —— 靠猜的话数字没法解释。
      workerMode: bridge.getWorkerMode(),
    };
  } catch (e) {
    return {
      ok: false, mode: 'bench', ms: Date.now() - t0,
      error: (e && e.message) || String(e),
      stage: bridge ? bridge.getStage() : 'bridge-create',
      // 探针失败也可能带心跳（冻结后被取消）：报错时同样要留下 H6 证据
      heartbeat: (e && e.heartbeat) || null,
    };
  } finally {
    off();
    if (bridge) { try { await bridge.close(); } catch (e) { /* ignore */ } }
  }
}

// ── 证据：崩溃后取证（不加载内核，主线程即可）──
function evidence() {
  const unfinished = readUnfinishedRun();
  let device = null;
  try { device = createDiag({ scope: 'main' }).toJSON().device; } catch (e) { device = String(e); }
  const trail = readTrail();
  // ⚠️ 2026-10-07 22:30 补两样，之前**都漏了**，而它们恰好是这一项存在的理由：
  //   ① memoryWarnings —— E3 专门造的独立槽。diag.js 的注释写着「iOS 在 jetsam 杀进程
  //      **之前**会先发 wx.onMemoryWarning」，它是**唯一**能直接探测「被系统杀内存」的探针。
  //      取证不读它，等于把唯一的 jetsam 探针落在门外 —— 而 H2 正是当前主线。
  //   ② trailTail —— 之前只回 trailCount，驱动侧只能看到「64 条」这个数字，看不到
  //      **最后停在哪**。而 64 恰好是 TRAIL_MAX（已满），persistTrail 是 FIFO
  //      （`slice(list.length - TRAIL_MAX)`）⇒ 崩溃那次的记录就在尾部。
  let memoryWarnings = [];
  try { memoryWarnings = readWarnings(); } catch (e) { memoryWarnings = []; }
  return {
    ok: true, unfinished, device,
    trailCount: trail.length, trail,
    memoryWarnings, trailTail: trail.slice(-8),
  };
}

// ── 测试：两刀之后的 measure 成本（stopAfter='measure'，中等文件 1.STEP）──
// 存在的理由（§1.18）：
//   ① box.step 只有 12 边，measure 176→45 ms 的收益在更小的绝对量上，分辨力差；
//      1.STEP 是 72 边 / 38 面，整改前 measure = 1153 ms，是个能分辨的数。
//   ② GL13035 **不能**当被测文件：它的 import 单独就超 iOS 的 25 s 解析预算，
//      B8 在那个文件上结构上拿不到回执。把「实验设计得便宜」当成「文件跑得动」是错的。
// ⚠️ stopAfter='measure' **不走**整形状兜底（见 3a78dc2）：一旦走了，量到的
//    恰是被两刀删掉的那两刀，收益会恒等于 0。所以本项的 area/length 必然是 null，
//    这是设计如此 —— 本项要的是耗时，不是几何量。
async function measureKnifeTest({ sampleKey = '1.STEP', onStage } = {}) {
  const text = sampleText(sampleKey);
  const t0 = Date.now();
  let bridge = null;
  let off = () => {};
  try {
    bridge = await createReadyBridge();
    off = bindProgress(bridge, onStage);
    const initMs = Date.now() - t0;
    const t1 = Date.now();
    const res = await bridge.parse({ fileName: sampleKey, method: 'importStep', text, stopAfter: 'measure' });
    const parseMs = Date.now() - t1;
    const stages = (res && res.diagnostics && res.diagnostics.stages) || null;
    const byName = {};
    for (const s of (stages || [])) byName[s.name] = s.ms;
    // ok 的判据是「两个毫秒数都拿到了」，不是几何量 —— 本项的全部价值就在这两个数上。
    const hasBoth = byName.import != null && byName.measure != null;
    return {
      ok: hasBoth,
      initMs, parseMs,
      wire: bridge.getWire(),
      // 实验 Worker 开没开（§1.28）。真机上「开没开」必须可读，否则报告里没有这个量，
      // 而这一轮的全部结论都取决于它 —— 靠猜的话数字没法解释。
      workerMode: bridge.getWorkerMode(),
      stages,
      importMs: byName.import,
      measureMs: byName.measure,
      stats: (res && res.stats) || null,
      error: hasBoth ? null : ('未取到 import/measure 的 stages：' + JSON.stringify(byName)),
    };
  } catch (e) {
    return {
      ok: false, error: (e && e.message) || String(e),
      stage: bridge ? bridge.getStage() : 'bridge-create',
      fatal: bridge ? bridge.getFatal() : null,
    };
  } finally {
    off();
    if (bridge) { try { await bridge.close(); } catch (e) { /* ignore */ } }
  }
}

// ── 测试：强制超时之后，还能不能干净地再跑一次（E1）──
// 观察到的可疑模式（§1.21）：诊断轨迹里 **第一次**解析超时是干净的
// （22:45:04 import enter → 22:45:28 收到 PARSE_BUDGET_EXCEEDED 回执，25240ms），
// 而 **0.5 秒后开始的第二次**（B3）回执永远没出现 ——
// 按 25s 预算它本该在 22:45:53 落一条。
//
// ⚠️ 两种解释在这里被分开：
//   ① 强制 terminate 之后页面/桥的状态没清干净 ⇒ 后续解析再也回不来（**产品 bug，有修法**）
//   ② 超时机制本身没被触发（进程被挂起/已死）⇒ 本项会**正常通过**，
//      说明痕迹里的沉默另有原因，排查方向转到进程生命周期而不是桥的状态
// 这个实验的判据是「第二次解析有没有按时返回」，**不是**「有没有报错」——
// 挂住的 Promise 不会 reject，只会把整个测试项拖到 withTimeout。
async function timeoutRecoveryTest({ sampleKey = 'box.step' } = {}) {
  const text = sampleText(sampleKey);
  const out = { forcedTimeout: false, forcedMs: 0, recovered: false, recoverMs: 0, error: null, checks: [] };

  // 第一步：用 30ms 预算强制超时（box.step 的 import 无论如何跑不完 30ms）
  let b1 = null;
  const t0 = Date.now();
  try {
    b1 = await createReadyBridge();
    await b1.parse({ fileName: sampleKey, method: 'importStep', text, statsOnly: true, budgetMs: 30 });
    out.error = '预���：30ms 预算竟然跑完了（说明 budgetMs 覆盖没生效，实验无效）';
  } catch (e) {
    out.forcedMs = Date.now() - t0;
    out.forcedTimeout = /PARSE_BUDGET_EXCEEDED/.test((e && e.message) || String(e));
    out.error = out.forcedTimeout ? null : ('超时错误不是 PARSE_BUDGET_EXCEEDED：' + ((e && e.message) || e));
  } finally {
    if (b1) { try { await b1.close(); } catch (e) { /* ignore */ } }
  }

  // 第二步：同一个页面上新建一座桥，正常预算跑一次，看能不能干净返回
  let b2 = null;
  const t1 = Date.now();
  try {
    b2 = await createReadyBridge();
    const r = await b2.parse({ fileName: sampleKey, method: 'importStep', text, statsOnly: true });
    out.recoverMs = Date.now() - t1;
    const ms = (r && r.measures) || {};
    for (const k of Object.keys(BOX_GOLDEN)) {
      const got = ms[k], exp = BOX_GOLDEN[k];
      out.checks.push({ field: k, expected: exp, got, ok: typeof got === 'number' && relErr(got, exp) < 1e-6 });
    }
    out.recovered = out.checks.every((c) => c.ok);
    out.measures = ms;
    out.stages = (b2.getDiagnostics() && b2.getDiagnostics().stages) || null;
  } catch (e) {
    out.error = out.error || ('恢复解析失败：' + ((e && e.message) || e));
  } finally {
    if (b2) { try { await b2.close(); } catch (e) { /* ignore */ } }
  }

  // ok 的判据是两件事都按预期发生，缺一不可：
  // 只看 recovered 会把「budgetMs 覆盖根本没生效」也判成通过（那不是恢复，是没超时）。
  out.ok = out.forcedTimeout && out.recovered;
  return out;
}

// ── 测试：从「最近文件」里挑一个真文件，用**长预算**只跑 import（E4）──
// 要回答的问题：GL13035 的 import 在 iOS 上到底会不会返回？
// §1.21.3 已经证明它 5 次记录里没有一次在 25s 预算内返回过，而且**预算没触发**
// （进程当时不是在算）。本项把预算放到 4 分钟，于是只有两种结局：
//   ① 解析在 4 分钟内返回 ⇒ 拿到它在 iOS 上的**真实毫秒数**，「死」其实是「太慢」
//   ② 进程/页面中途消失 ⇒ E2 会记下断线时刻，两三次重复就能区分
//      「稳定死在第 ~T 秒」与「随机死」
// ⚠️ 不内嵌样本：GL13035 是 1.42MB，内嵌会让主包超 2MB（§3.1 / AGENTS R3）。
//    改走「最近文件」—— 用户把文件转发给小程序时，viewer 已经把它落到
//    USER_DATA_PATH 并记进 history（core/history.js），savedPath 现成。
//    读法用 readStepText，**与生产同一个函数**（§1.21.5 的教训：不自己实现编码）。
async function bigFileImportTest({ match = 'GL13035', budgetMs = 240000 } = {}) {
  const t0 = Date.now();
  let bridge = null;
  let off = () => {};
  try {
    const list = history.list() || [];
    const hit = list.filter((h) => h.name && h.savedPath
      && h.name.toLowerCase().indexOf(String(match).toLowerCase()) >= 0
      && /step|stp/i.test(h.name))[0];
    if (!hit) {
      const seen = list.slice(0, 8).map((h) => h.name + (h.format || '')).join('、');
      return {
        ok: false,
        error: '最近文件里没有匹配「' + match + '」的 STEP。请先用聊天把该文件转发给小程序（它会被落到 USER_DATA_PATH 并记进 history）。'
          + (seen ? ' 现有条目：' + seen : ' （历史为空）'),
      };
    }
    // 生产读法，与 core/model.js 完全一致
    const text = await readStepText(hit.savedPath);
    bridge = await createReadyBridge();
    off = bindProgress(bridge, null);
    const initMs = Date.now() - t0;
    const t1 = Date.now();
    const res = await bridge.parse({
      fileName: hit.name, method: 'importStep', text,
      stopAfter: 'import', budgetMs,
    });
    const parseMs = Date.now() - t1;
    const stages = (res && res.diagnostics && res.diagnostics.stages) || null;
    const byName = {};
    for (const s of (stages || [])) byName[s.name] = s.ms;
    return {
      ok: byName.import != null,
      file: hit.name, bytes: text.length, budgetMs,
      initMs, parseMs, importMs: byName.import,
      stages,
      wire: bridge.getWire(),
      // 实验 Worker 开没开（§1.28）。真机上「开没开」必须可读，否则报告里没有这个量，
      // 而这一轮的全部结论都取决于它 —— 靠猜的话数字没法解释。
      workerMode: bridge.getWorkerMode(),
      error: byName.import != null ? null : '未取到 import 的 stages：' + JSON.stringify(byName),
    };
  } catch (e) {
    return {
      ok: false, error: (e && e.message) || String(e),
      stage: bridge ? bridge.getStage() : 'file/bridge',
      fatal: bridge ? bridge.getFatal() : null,
    };
  } finally {
    off();
    if (bridge) { try { await bridge.close(); } catch (e) { /* ignore */ } }
  }
}

// ── 测试注册表（新增测试只需在此追加一项）──
const TESTS = [
  { id: 'kernel-load', title: '内核两阶段加载', desc: 'primary → secondary 填充共享 table → kernel ready（§3.2 加载序列 + ABI）', run: kernelLoadTest },
  { id: 'parse-step', title: 'STEP 解析冒烟（box.step）', desc: '真实 Worker 解析 + 测量，与 golden 逐位比对（vol/area/len/edges/tris）', run: (ctx) => parseSmokeTest(Object.assign({ sampleKey: 'box.step' }, ctx)) },
  { id: 'measure-knife', title: '两刀后的 measure 成本（1.STEP，72 边）', desc: 'stopAfter=measure 只跑 import+measure 两段，回执 import/measure 毫秒数。整改前 measure=1153 ms（§1.10），本项给整改后的值', run: (ctx) => measureKnifeTest(Object.assign({ sampleKey: '1.STEP' }, ctx)) },
  // ⚠️ 刻意**不**标 danger：danger 会在 onRunTest 里弹模态确认框
  // （pages/test/index.js:158），自动化的场景里没人点它 ⇒ await 永不 resolve
  // ⇒ onRunTest 挂死、IDE 报「timeout waiting for automator response」，
  // 而 test.status 连 'running' 都设不上 —— 症状看着像探针坏了，根因是驱动在等弹窗。
  // 本项确实会 terminate 一个 Worker，但它要验证的恰恰是「强制终止不会毒化页面」；
  // 若真会毒化，测试失败本身就是结论，不需要提前劝退。
  { id: 'timeout-recovery', title: '强制超时后还能不能干净地再跑一次', desc: '30ms 预算强制触发一次超时+终止 Worker，紧接着新建桥正常解析。若第二次回不来 ⇒ 强制 terminate 之后状态没清干净（产品 bug）', run: (ctx) => timeoutRecoveryTest(Object.assign({ sampleKey: 'box.step' }, ctx)) },
  // fireAndForget：只发起不 await。理由见 pages/test/index.js 的同名分支 ——
  // automator 的 callMethod 有 IDE 侧响应超时（~19s 就报），长预算解析跑几分钟。
  { id: 'bigstep-import', title: 'GL13035 导入（长预算 4 分钟，只跑 import）', desc: '从「最近文件」取 GL13035（须先用聊天转发给小程序），用生产读法 + 240s 预算只跑 import。返回 ⇒ 拿到真实毫秒数；进程中途消失 ⇒ E2 记下断线时刻', fireAndForget: true, run: (ctx) => bigFileImportTest(ctx) },
  // ── E5：尺寸阶梯的上一档，用来切开「墙钟上限」与「工作量/内存上限」──
  // §1.26 的 PC 侧数据让这一步成为当前判别力最高的实验：
  //   GL13035（1.4 MB）：PC import 1.53 s，wasm **恒 32 MB**，真机**稳定死在 +38.7~40.4 s**
  //   06L.stp （5.8 MB）：PC import 7.97 s，wasm **涨到 115/138 MB**
  // 两者只差一个变量。若 06L 也死在 ≈39 s ⇒ **墙钟上限**（与工作量、内存都无关）；
  // 若死得更早 ⇒ 工作量上限（或内存 —— 它会让 wasm 涨 106 MB）。
  // 一个命名实验项 = 一个问题；两项并存才能构成「阶梯」，故不合并。
  { id: 'bigstep-import-06l', title: '06L.stp 导入（长预算 4 分钟，尺寸阶梯上一档）', desc: '同 bigstep-import，但取 06L.stp（5.8 MB，PC 上 wasm 会涨到 115 MB）。与 GL13035 对照即可分开「墙钟上限」与「工作量/内存上限」', fireAndForget: true, run: (ctx) => bigFileImportTest(Object.assign({ match: '06L' }, ctx)) },
  { id: 'parse-brep', title: 'BREP 解析冒烟（box.brep）', desc: '真实 Worker 解析 + 测量（volume 期望 6000）', run: (ctx) => parseSmokeTest(Object.assign({ sampleKey: 'box.brep' }, ctx)) },
  { id: 'parse-compound', title: '复合体 STEP 解析（compound.step）', desc: '多实体 STEP 解析冒烟（triangleCount>0）', run: (ctx) => parseSmokeTest(Object.assign({ sampleKey: 'compound.step' }, ctx)) },
  { id: 'dwg-plan', title: 'DWG 转换冒烟（plan.dwg）', desc: '真实 dwg-bridge + model 路径；entityCount>0 即线框可用', run: (ctx) => dwgSmokeTest(Object.assign({ sampleKey: 'plan.dwg' }, ctx)) },
  { id: 'dwg-solid', title: '3D 实体 DWG（solid.dwg）', desc: '含 3DSOLID 的图纸：验证 solids 元信息与提示路径', run: (ctx) => dwgSmokeTest(Object.assign({ sampleKey: 'solid.dwg' }, ctx)) },
  { id: 'mem-grow', title: '内存探针 · grow（+64MB）', desc: '让 Worker 直接增长线性内存，观察 memory.grow 行为', run: (ctx) => memoryProbe(Object.assign({ mode: 'grow', targetMB: 64 }, ctx)), danger: true },
  { id: 'mem-churn', title: '内存探针 · churn（2 万次分配释放）', desc: '小形状循环分配/释放；iOS 上历史上会杀进程（确认后运行）', run: (ctx) => memoryProbe(Object.assign({ mode: 'churn', iterations: 20000 }, ctx)), danger: true },
  { id: 'mem-spin', title: '内存探针 · spin（5s 纯计算）', desc: '纯 wasm 计算持续 5 秒，观察超时/被杀行为', run: (ctx) => memoryProbe(Object.assign({ mode: 'spin', seconds: 5 }, ctx)), danger: true },
  // ── Phase 1 判别实验（P1-1~P1-9）：加长/按时长停止的探针阶梯 ──
  // durations + ctxKey/ctxScale：测试页据此弹时长选择框，并把所选值写进对应 ctx 字段覆盖默认值。
  // secUnit=true 表示 durations 的单位是秒 → 页面据此对 >30s 的项强制二次确认。
  // spin：固定 200,000 次对两端不可比，改为按【时长】阶梯推进，越界即记录最后 spin:<N>s
  { id: 'spin-seconds', title: '内存探针 · spin（可选时长阶梯）', desc: '零分配纯计算跑满指定秒数（15/30/60/90）。区分「墙钟/Watchdog 终止」与「内存终止」：60s 零分配也死 → H1', run: (ctx) => memoryProbe(Object.assign({ mode: 'spin', seconds: 90 }, ctx)), danger: true, durations: [15, 30, 60, 90], unit: '秒', secUnit: true, ctxKey: 'seconds', ctxScale: 1 },
  { id: 'churn-by-time', title: '内存探针 · churn（按时长）', desc: '分配密集跑满指定秒数。与 spin 同时长对照：同时长、同为死 → 指向时间而非分配次数', run: (ctx) => memoryProbe(Object.assign({ mode: 'churn', iterations: 200000, timeBudgetMs: 60000 }, ctx)), danger: true, durations: [30, 60, 90], unit: '秒', secUnit: true, ctxKey: 'timeBudgetMs', ctxScale: 1000 },
  { id: 'mem-grow-ladder', title: '内存探针 · grow（128/256/512MB）', desc: '逐页 touch 涨线性内存，测出本机 wasm 宿主天花板（不采信任何外部数字）', run: (ctx) => memoryProbe(Object.assign({ mode: 'grow', targetMB: 256 }, ctx)), danger: true, durations: [128, 256, 512], unit: 'MB', ctxKey: 'targetMB', ctxScale: 1 },
  { id: 'bench-probe', title: '吞吐探针 · bench（ops/s + 运行内曲线 + 主线程心跳）', desc: '固定时长纯计算回执 ops/s + 每 250ms 一个吞吐曲线点，同时采集主线程心跳。判 H3（吞吐）/ H6（并行）/ 有无分层编译（曲线是否爬升）。可切换被测内核调用：若「形状类型」也慢 → 调用路径本身；若只有体积/表面积慢 → GProp 积分特有。**先跑「空转对照」** —— 它只跑循环骨架（每迭代 2 次 Date.now()），量出这部分后，别的档减去它才是 wasm 的账；不跑这一档就报「iOS 慢 N 倍」，无法排除慢的是计时器而非 wasm。', run: (ctx) => benchProbeTest(Object.assign({ ms: 3000 }, ctx)), danger: true, durations: [1000, 3000, 10000], unit: 'ms', ctxKey: 'ms', ctxScale: 1, calls: BENCH_CALLS, call: 'getVolume' },
  { id: 'evidence', title: '取证：未完成轨迹 + 设备信息', desc: '读取持久化诊断轨迹（崩溃后仍可取）', run: () => evidence() },
];

async function runTest(id, ctx) {
  const t = TESTS.filter((x) => x.id === id)[0];
  if (!t) return { ok: false, error: '未知测试：' + id };
  return t.run(ctx || {});
}

// ── 解析「本次该跑哪个被测调用」──
// **必须经过这个函数**，不能直接读注册表的 t.call。
// 页面上的选择器把选择写进 this.data.tests（另一份副本，只用于渲染高亮）；
// 若运行路径只读注册表，选择器就成了纯装饰 —— 按钮会高亮，跑的却永远是硬编码的默认档。
// 这不是假想：它真的发生过（点了「形状类型」，回执里 call 仍是 getVolume）。
// 白名单兜底：解析结果必须是 BENCH_CALLS 里的键，否则返回 null（Worker 侧会直接报错，
// 宁可报错也不要静默回退到 getVolume —— 测错东西但不报错最难查）。
function resolveCall(id, pageItems) {
  const fromPage = (pageItems || []).filter((x) => x && x.id === id)[0];
  const reg = TESTS.filter((x) => x.id === id)[0];
  const k = (fromPage && fromPage.call) || (reg && reg.call) || null;
  return BENCH_CALLS.some((c) => c.k === k) ? k : null;
}

module.exports = { TESTS, runTest, evidence, BOX_GOLDEN, benchProbeTest, BENCH_CALLS, resolveCall, measureKnifeTest, timeoutRecoveryTest, bigFileImportTest };
