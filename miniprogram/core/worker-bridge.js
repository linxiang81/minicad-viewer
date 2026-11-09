// worker-bridge.js — 主线程 ↔ Worker 桥（F8.1 协议）。
// Worker 内执行 OCCT 两阶段实例化 + 解析/网格化/测量（AGENTS §3.3）。
// 主线程只接收 mesh + 元数据，不阻塞 UI。
//
// 生命周期（状态机）：idle → initializing → ready → parsing → closing → closed
// 约束：关闭幂等；已关闭实例不可复用；超时/故障统一走关闭流程；迟到消息一律忽略。
const { classify } = require('./errors');
const { persistTrail, safeDevice } = require('./diag');
const { TYPE, STAGE, PREFIX, WIRE, detectWire } = require('./protocol');
const { ensureWorkerPackage } = require('./worker-pkg');

const WORKER_PATH = 'workers/parse-worker.js';
const INIT_TIMEOUT_MS = 60000;   // 与既有行为一致，首轮不以延长等待掩盖故障
// 解析超时按平台取值（计划 §3.4 护栏 R4）：目的是让**我们自己的超时**先于系统杀进程触发，
// 于是走「可 catch 的报错 + 释放」而不是「整个微信退出」。
// ⚠️ 2026-11-09：iOS 由 25s 改为 90s，与 Android 对齐。
//    25s 的唯一依据是「标准 Worker 时代观测到的 ~30~60s 死亡点」，而该结论已被
//    §1.30 推翻（开 useExperimentalWorker 后墙钟上限消失：GL13035 import 从
//    「死在 +38.7~40.4s」变成 1848 ms 通过）⇒ 25s 是过时产物，留着只会让 iOS
//    在本可打开的模型上被提前放弃。
//    H6（iOS Worker 非真并行）已排除 ⇒ 不再保留「降到 15s」的预案。
// 仍按平台取值：两端数值当前相等，但 iOS 走实验 Worker，两端运行时特征不同，
// 将来可能需要分别标定。
const PARSE_TIMEOUT_IOS = 90000;
const PARSE_TIMEOUT_ANDROID = 90000;
const PARSE_TIMEOUT_DEFAULT = 120000; // devtools / 平台未知：保持既有行为
const CLOSE_ACK_MS = 1000;       // dispose 回执等待上限（内部常量）
const HEARTBEAT_MS = 200;        // 主线程心跳打点间隔

// 当前活跃的桥登记在 worker-registry（OCCT 与 DWG 两个桥共用），供 app.js 的
// 内存告警回调统一释放。告警时进程内可能同时存活两类 Worker，只记一个会漏。
const registry = require('./worker-registry');

function parseTimeoutMs() {
  let p = null;
  try { const d = safeDevice(); p = d ? d.platform : null; } catch (e) {}
  if (p === 'ios') return PARSE_TIMEOUT_IOS;
  if (p === 'android') return PARSE_TIMEOUT_ANDROID;
  return PARSE_TIMEOUT_DEFAULT;
}

// ── 主线程心跳：判定 iOS 上 Worker 是否真并行（假说 H6）──
// 若 Worker 与逻辑层不是真独立的 OS 线程，一条长同步任务会冻结整个小程序 → 主线程定时器停跳，
// maxGapMs ≈ 整个计算时长（且 ticks 几乎为 0）；若 Worker 是真线程，maxGapMs 稳定在 200~400ms。
// 这个心跳与 ops/s 吞吐探针**同时**跑：同一个探针一次给出 H3 与 H6 两个判据，成本几乎为零。
// 刻意只用 Date.now()：真机无 performance.now()（沿用项目现有惯例）。
function startHeartbeat() {
  const marks = [Date.now()];
  let ticks = 0;
  let iv = setInterval(() => { marks.push(Date.now()); ticks++; }, HEARTBEAT_MS);
  return {
    stop() {
      if (iv != null) { clearInterval(iv); iv = null; }
      const end = Date.now();
      let maxGap = 0;
      for (let i = 1; i < marks.length; i++) {
        const g = marks[i] - marks[i - 1];
        if (g > maxGap) maxGap = g;
      }
      // 尾部空档也要计入：冻结可能发生在最后一次打点之后（marks 只有起点的情形即为此）
      const tail = end - marks[marks.length - 1];
      if (tail > maxGap) maxGap = tail;
      return { ticks, maxGapMs: maxGap, durationMs: end - marks[0] };
    },
  };
}

// ── iOS 实验 Worker（§1.28）──────────────────────────────────────────
//
// 官方文档（`wx.createWorker` 的 options.useExperimentalWorker，基础库 2.13.0+）：
//   「在 iOS 下，实验 worker 的 JS 运行效率比非实验 worker 提升数倍，
//     如需在 worker 内进行重度计算的建议开启此选项。
//     同时，实验 worker 存在极小概率会在系统资源紧张时被系统回收，
//     因此建议配合 worker.onProcessKilled 事件使用。」
//
// 本项目正是「worker 内重度计算」（整个 OCCT 解析都在 Worker 里），
// 而此前用的是**裸的** wx.createWorker(WORKER_PATH) —— 一直走在慢的那条路上。
//
// ⚠️ 三条约束决定了这个开关不能无脑打开：
//  ① **能力探测而非写死**：模拟器与旧基础库可能不认这个 options，
//     createWorker 直接抛就会把整条链路搞挂 —— 那比慢得多得多。
//  ② **必须有 onProcessKilled 才开**：没有回收通知的话，Worker 被系统回收
//     对我们是**完全不可见**的（postMessage 不会回来，也不会报错），
//     在飞任务会一直挂到预算超时。若实现不提供该事件，就宁可用慢的。
//  ③ **只对 iOS 开**：官方只在 iOS 上说明了这个差异，别处乱开没有依据。
const EXPERIMENTAL_WORKER_MIN_SDK = '2.13.0';

// 版本比较（只比前三段，拿不准就当 0）。不引依赖：licia 之类在 Worker 侧不可用。
function cmpVersion(a, b) {
  const pa = String(a == null ? '' : a).split('.');
  const pb = String(b == null ? '' : b).split('.');
  for (let i = 0; i < 3; i++) {
    const x = parseInt(pa[i], 10) || 0;
    const y = parseInt(pb[i], 10) || 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

// 是否够条件开实验 Worker：iOS + 基础库 ≥ 2.13.0。
function wantsExperimentalWorker() {
  let d = null;
  try { d = safeDevice(); } catch (e) { return false; }
  if (!d || d.platform !== 'ios') return false;
  const sdk = d.sdk;
  if (!sdk) return false;         // 读不到基础库版本就不开（退回 = 现状，不会更差）
  return cmpVersion(sdk, EXPERIMENTAL_WORKER_MIN_SDK) >= 0;
}

// 创建 Worker，并把**实际用上的模式**通过 onExperimental 回调告知调用方。
// 三条降级路径各自都留了 console.warn：否则真机上「到底开没开」只能靠猜，
// 而这一轮的全部结论都取决于它。
function createWorkerCompat(onExperimental) {
  if (wantsExperimentalWorker()) {
    let w = null;
    try {
      w = wx.createWorker(WORKER_PATH, { useExperimentalWorker: true });
    } catch (e) {
      console.warn('[bridge] 实验 Worker 创建失败，退回标准 Worker：' + ((e && e.message) || e));
      w = null;
    }
    // 约束②：拿不到回收通知就不能开 —— 被回收时会完全不可见。
    if (w && typeof w.onProcessKilled === 'function') {
      if (typeof onExperimental === 'function') onExperimental();
      console.warn('[bridge] 已启用 iOS 实验 Worker（官方称重计算效率提升数倍）');
      return w;
    }
    if (w) {
      try { w.terminate(); } catch (_) {}
      console.warn('[bridge] 该实现不提供 onProcessKilled ⇒ 实验 Worker 的回收不可见，退回标准 Worker');
    }
  }
  return wx.createWorker(WORKER_PATH);
}

function createBridge() {
  let worker = null;
  let state = 'idle';
  let readyPromise = null;
  let nextId = 1;
  let wireMode = WIRE.TYPED; // 主↔worker 二进制线格式（ready 时探测）
  let lastFatal = null;   // 最近一次 worker 致命错误原文（便于真机诊断）
  let lastError = null;   // 最近一次 worker 任务级错误原文
  let lastStage = null;   // 最近一个 worker 阶段名（供 load.fail 定位）
  let activeTaskId = null; // 当前解析任务 ID（用于过滤迟到/串任务消息）
  let lastDiagnostics = null;
  let lastEdges = null;   // 本地缓存解析结果边元信息（Worker 关闭后 getEdgeInfo 仍可用）
  let workerMode = 'standard'; // 'experimental' | 'standard' —— 实际用上的 Worker 实现（真机可读）
  const pending = new Map(); // id → {resolve, reject, timer}
  const progressCbs = new Set();
  const diagCbs = new Set();
  const closeWaiters = new Map(); // closeId → resolve

  // iOS 实验 Worker 被系统回收：线程没了，worker **对象还在**。
  // 不显式处理的两个后果，都很糟：
  //   ① 在飞任务挂到预算超时才报错（而预算本身在真机上也未必触发，§1.25）；
  //   ② state 仍停在 'parsing'，下一次 parse 被 `state !== 'ready'` 拒掉，
  //      用户看到的是「内核未就绪」而不是「内存不足」。
  // ⇒ 立刻把它变成**可 catch** 的错误、落一条轨迹、整桥作废（与 error/fatal 同一处置）。
  function onProcessKilled() {
    const msg = 'WORKER_KILLED: 3D 内核线程被系统回收（设备资源紧张）';
    lastFatal = msg;
    persistTrail({ kind: 'error', stage: 'worker-killed', message: msg });
    const err = makeError(msg, {});
    if (worker && worker._rejectReady) {
      const fn = worker._rejectReady;
      clearReadyHandlers();
      fn(err);
    }
    // 先用具体错误拒绝在飞任务，再 close —— close 里的 rejectAllPending('任务已取消')
    // 此时已是空操作，不会把上面的具体错误覆盖掉。
    rejectAllPending(err);
    close({ force: true });
  }

  // worker 分包（packageType:"workers"）必须先下载完才能 createWorker（官方要求）。
  // 见 core/worker-pkg.js 的说明：app.json 里 workers 是静态的 isSubpackage 配置，
  // 没有「主包模式」可退回，所以这里失败就如实失败，不静默吞掉。
  async function ensureWorker() {
    if (worker) return;
    await ensureWorkerPackage();
    worker = createWorkerCompat(() => { workerMode = 'experimental'; });
    worker.onMessage(onMessage);
    // 只有开启了实验 Worker 才需要监听回收事件（标准 Worker 没这个事件）
    if (workerMode === 'experimental') {
      try { worker.onProcessKilled(onProcessKilled); } catch (e) { /* 不支持则不会走到这里 */ }
    }
    // 登记为「存活桥」，供内存告警时紧急释放
    registry.register(api);
  }

  function emitDiag(rec) {
    lastDiagnostics = rec || lastDiagnostics;
    diagCbs.forEach((cb) => { try { cb(rec); } catch (_) {} });
  }

  // 停止并取出某任务的心跳（幂等）：所有结束路径（成功/错误/超时/关闭）都走这里，
  // 保证定时器绝不泄漏到下一次探针 —— 泄漏会让下一次的 maxGapMs 变成假证据。
  function takeHeartbeat(id) {
    const p = pending.get(id);
    if (!p || !p.heartbeat) return null;
    const r = p.heartbeat.stop();
    p.heartbeat = null;
    p.heartbeatResult = r;
    return r;
  }

  function settlePending(id, ok, value) {
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    if (p.timer) clearTimeout(p.timer);
    // 心跳直接从任务对象收，不能回头查 pending —— 本函数已把条目删掉，
    // 回头查会得到 undefined，于是错误/超时路径上的定时器永远停不掉（会污染下一次 bench）。
    if (p.heartbeat) {
      const r = p.heartbeat.stop();
      p.heartbeat = null;
      if (ok && value && typeof value === 'object') value.heartbeat = r;
      else if (!ok && value instanceof Error) value.heartbeat = r;
    }
    if (ok) p.resolve(value); else p.reject(value);
  }

  // 统一收尾：拒绝所有未完成任务并清除定时器（关闭/致命错误/超时共用）
  function rejectAllPending(err) {
    const items = Array.from(pending.values());
    pending.clear();
    items.forEach((p) => {
      if (p.timer) clearTimeout(p.timer);
      if (p.heartbeat) { p.heartbeat.stop(); p.heartbeat = null; }
      try { p.reject(err); } catch (_) {}
    });
  }

  function clearReadyHandlers() {
    if (worker) {
      worker._resolveReady = null;
      worker._rejectReady = null;
    }
    readyPromise = null;
  }

  function onMessage(obj) {
    if (!obj || typeof obj !== 'object') return;
    // 已关闭：只认关闭回执（幂等），其余迟到消息全部忽略
    if (state === 'closed') {
      if (obj.type === TYPE.CLOSED) resolveClose(obj.closeId);
      return;
    }
    switch (obj.type) {
      case TYPE.ACK: break;
      case TYPE.CLOSED: {
        resolveClose(obj.closeId);
        break;
      }
      case TYPE.PROGRESS: {
        if (obj.stage) lastStage = obj.stage;
        // 带任务 ID 的进度：只接受当前任务，避免旧 Worker 消息污染新任务
        if (obj.id != null && activeTaskId != null && obj.id !== activeTaskId) break;
        // grow:<N>MB / churn:<N> / spin:<N>s / bench:<N>s 进度即时持久化：进程死亡时轨迹停在最后达到的容量/次数/时长
        if (obj.stage && (String(obj.stage).indexOf(PREFIX.GROW) === 0 || String(obj.stage).indexOf(PREFIX.CHURN) === 0 || String(obj.stage).indexOf(PREFIX.SPIN) === 0 || String(obj.stage).indexOf(PREFIX.BENCH) === 0)) {
          const rec = { kind: 'stage', taskId: obj.id == null ? null : obj.id, stage: obj.stage, phase: 'grow' };
          if (typeof obj.wasmBytes === 'number') rec.wasmBytes = obj.wasmBytes;
          if (typeof obj.shapeCount === 'number') rec.shapeCount = obj.shapeCount;
          if (typeof obj.iterations === 'number') rec.iterations = obj.iterations;
          if (typeof obj.elapsedMs === 'number') rec.elapsedMs = obj.elapsedMs;
          if (obj.mode === 'release' || obj.mode === 'retain') rec.mode = obj.mode;
          persistTrail(rec);
        }
        progressCbs.forEach((cb) => { try { cb(obj); } catch (_) {} });
        break;
      }
      case TYPE.STAGE_GUARD: {
        // 高风险同步调用前的护栏：先持久化「即将进入某阶段」，再回执放行（plan-IOS A3）。
        // 进程若在同步调用中被杀，storage 最后一条即确切失败阶段。
        persistTrail({ kind: 'stage', taskId: obj.id, stage: obj.stage, phase: 'enter', wasmBytes: obj.wasmBytes == null ? null : obj.wasmBytes });
        try { if (worker) worker.postMessage({ type: TYPE.STAGE_GUARD_ACK, id: obj.id, stage: obj.stage }); } catch (_) {}
        break;
      }
      case TYPE.READY: {
        if (state !== 'initializing') break;
        state = 'ready';
        wireMode = detectWire(obj.probe);
        console.warn('[bridge] worker ready, wire=' + wireMode);
        if (worker && worker._resolveReady) {
          const fn = worker._resolveReady;
          clearReadyHandlers();
          fn(obj.instantiateMs);
        }
        break;
      }
      case TYPE.RESULT: {
        if (obj.id !== activeTaskId) break; // 迟到/串任务结果
        activeTaskId = null;
        if (state === 'parsing') state = 'ready';
        if (obj.diagnostics) emitDiag(obj.diagnostics);
        lastEdges = Array.isArray(obj.edges) ? obj.edges : lastEdges;
        persistTrail({ kind: 'stage', taskId: obj.id, stage: 'result', phase: 'done' });
        settlePending(obj.id, true, obj);
        break;
      }
      case TYPE.STAGE_RESULT: {
        // 诊断实验提前收尾（stopAfter）与探针回执：按结果处理，附带阶段统计
        if (obj.id !== activeTaskId) break;
        activeTaskId = null;
        if (state === 'parsing') state = 'ready';
        // 心跳先收：主线程此刻若仍被冻结，maxGapMs 才是真值
        const hb = takeHeartbeat(obj.id);
        if (hb) {
          obj.heartbeat = hb;
          // 合并进 diagnostics.bench：Worker 侧只知道自己那半（ops/s、计时器自检），
          // 心跳是主线程侧测量，进程被杀时只剩持久化轨迹这一条证据。
          if (obj.diagnostics) obj.diagnostics.bench = Object.assign({}, obj.diagnostics.bench || {}, { heartbeat: hb });
        }
        if (obj.diagnostics) emitDiag(obj.diagnostics);
        persistTrail({
          kind: 'stage', taskId: obj.id, stage: obj.stage, phase: 'done-early',
          ...diagExtra(obj),
        });
        settlePending(obj.id, true, obj);
        break;
      }
      case TYPE.EDGE_INFO: {
        settlePending(obj.id, true, obj.info);
        break;
      }
      case TYPE.ERROR: {
        const msg = obj.message || obj.error || 'parse error';
        lastError = msg;
        console.warn('[bridge] worker error:', msg);
        if (obj.diagnostics) emitDiag(obj.diagnostics);
        lastFatal = msg;
        persistTrail({ kind: 'error', taskId: obj.id == null ? null : obj.id, stage: obj.stage || null, message: msg, ...diagExtra(obj) });
        if (obj.id != null) settlePending(obj.id, false, makeError(msg, obj));
        activeTaskId = null;
        // 任务失败意味着 Worker 可能处于未知状态 → 统一关闭
        close({ force: true });
        break;
      }
      case TYPE.FATAL: {
        const msg = obj.message || obj.error || '内核致命错误';
        console.warn('[bridge] worker fatal:', msg);
        lastFatal = msg;
        persistTrail({ kind: 'error', taskId: null, stage: 'fatal', message: msg });
        const err = makeError(msg, obj);
        if (worker && worker._rejectReady) {
          const fn = worker._rejectReady;
          clearReadyHandlers();
          fn(err);
        }
        rejectAllPending(err);
        close({ force: true });
        break;
      }
    }
  }

  function makeError(msg, obj) {
    const c = classify(msg);
    const err = new Error(msg);
    err.category = c.category;
    err.zh = c.zh;
    err.raw = msg;
    if (obj) err.stage = obj.stage || null;
    if (obj && obj.stats) err.probeStats = obj.stats;
    return err;
  }

  // 错误/提前收尾时把 Worker 报告的 wasm 容量与跳板计数写进持久化轨迹
  // （真机进程死亡前的唯一可用证据）
  function diagExtra(obj) {
    const d = obj && obj.diagnostics;
    const out = {};
    if (typeof obj.wasmBytes === 'number') out.wasmBytes = obj.wasmBytes;
    if (typeof obj.shapeCount === 'number') out.shapeCount = obj.shapeCount;
    if (obj.mode === 'release' || obj.mode === 'retain') out.mode = obj.mode;
    if (d && d.memory && typeof d.memory.bytes === 'number') out.wasmBytes = d.memory.bytes;
    if (d && d.geometry && typeof d.geometry.placeholderCalls === 'number') out.placeholderCalls = d.geometry.placeholderCalls;
    // 吞吐与心跳：进程被杀后无法再查内存，只能靠这两项判断「解释器慢」与「是否真并行」
    const b = d && d.bench;
    if (b) {
      if (typeof b.opsPerSec === 'number') out.opsPerSec = b.opsPerSec;
      if (typeof b.avgUsPerOp === 'number') out.avgUsPerOp = b.avgUsPerOp;
      if (b.heartbeat && typeof b.heartbeat.maxGapMs === 'number') {
        out.maxGapMs = b.heartbeat.maxGapMs;
        out.ticks = b.heartbeat.ticks;
      }
    }
    return out;
  }

  function ensureReady() {
    if (state === 'closed') return Promise.reject(new Error('桥接层已关闭，不能复用'));
    if (state === 'ready' || state === 'parsing') return Promise.resolve(0);
    if (readyPromise) return readyPromise;
    if (state === 'closing') return Promise.reject(new Error('桥接层正在关闭'));
    state = 'initializing';
    // ensureWorker 现在是异步的（要先下载 worker 分包）⇒ ready handlers 与 INIT
    // 消息必须等它完成后才挂，否则 Worker 还没建好就 postMessage 会抛。
    readyPromise = ensureWorker().then(() => new Promise((resolve, reject) => {
      if (state === 'closed') { reject(new Error('桥接层已关闭，不能复用')); return; }
      const timer = setTimeout(() => {
        if (state === 'closed') return;
        clearReadyHandlers();
        const err = new Error('3D 内核初始化超时');
        reject(err);
        close({ force: true }); // 超时同样终止 Worker，避免后台继续占内存
      }, INIT_TIMEOUT_MS);
      worker._resolveReady = (v) => { clearTimeout(timer); readyPromise = null; resolve(v); };
      worker._rejectReady = (e) => { clearTimeout(timer); readyPromise = null; reject(e); };
      lastStage = null; lastError = null; lastFatal = null;
      worker.postMessage({ type: TYPE.INIT });
    }));
    // worker 分包下载失败 ⇒ 直接 reject，状态回退到 idle（不能停在 initializing，
    // 否则后续重试会被 state 判定挡住）。错误走既有路径 ⇒ 用户看到中文文案。
    readyPromise.catch(() => {
      if (state === 'initializing') state = 'idle';
      readyPromise = null;
    });
    return readyPromise;
  }

  function parse(opts) {
    // opts: {fileName, method, data:ArrayBuffer, text:string, linearDeflection, angularDeflection}
    if (state === 'closed') return Promise.reject(new Error('桥接层已关闭，不能复用'));
    if (state !== 'ready') return Promise.reject(new Error('3D 内核未就绪'));
    const id = nextId++;
    activeTaskId = id;
    state = 'parsing';
    return new Promise((resolve, reject) => {
      // 诊断专用：opts.budgetMs 覆盖预算，仅测试项用来**故意**触发一次超时
      // （timeout-recovery 实验要复现「超时之后还能不能干净地再跑一次」）。
      // 生产与诊断批次的调用点都不传它 —— R-RECOVERY 守卫逐个调用点核过。
      const override = Number(opts.budgetMs);
      const budget = override > 0 ? override : parseTimeoutMs();
      const timer = setTimeout(() => {
        if (!pending.has(id)) return;
        activeTaskId = null;
        // 错误码进文案映射（core/errors.js）→ 用户看到「已主动中止」而不是笼统的「处理失败」
        settlePending(id, false, new Error('PARSE_BUDGET_EXCEEDED: 解析超时（Worker 未返回结果）'));
        close({ force: true }); // 超时后必须停止仍在执行的 Worker，否则计算与内存继续增长
      }, budget);
      pending.set(id, { resolve, reject, timer });
      const msg = {
        type: TYPE.PARSE,
        id,
        fileName: opts.fileName,
        method: opts.method,
        wire: wireMode,
        linearDeflection: opts.linearDeflection || 0.1,
        angularDeflection: opts.angularDeflection || 0.5,
      };
      // 诊断实验开关（plan-IOS B 系列）：仅诊断路径使用
      if (opts.stopAfter) msg.stopAfter = opts.stopAfter;
      if (opts.statsOnly) msg.statsOnly = true;
      // lite 降级档（计划 §3.3）：预判超限时用户选「仍要尝试」后走此档
      if (opts.profile === 'lite') msg.profile = 'lite';
      // 文本直传（与 POC 一致：微信 worker 对字符串最稳，不用 transfer list）
      if (typeof opts.text === 'string') {
        msg.text = opts.text;
        try {
          worker.postMessage(msg);
        } catch (e) {
          settlePending(id, false, new Error('发送解析任务失败：' + (e && e.message)));
          close({ force: true });
        }
        return;
      }
      // 兼容：ArrayBuffer（STL 不走 worker，此分支保留给未来二进制格式）
      const xfer = [];
      if (opts.data && opts.data.buffer instanceof ArrayBuffer) {
        msg.data = opts.data.buffer;
        xfer.push(opts.data.buffer);
      } else if (opts.data instanceof ArrayBuffer) {
        msg.data = opts.data;
        xfer.push(opts.data);
      } else {
        msg.data = opts.data;
      }
      try {
        if (xfer.length) worker.postMessage(msg, xfer);
        else worker.postMessage(msg);
      } catch (e) {
        settlePending(id, false, new Error('发送解析任务失败：' + (e && e.message)));
        close({ force: true });
      }
    });
  }

  // D1 实验：让 Worker 直接增长线性内存（诊断 memory.grow 是否致病；探针后 Worker 必须关闭）
  function growProbe(targetMB) {
    if (state === 'closed') return Promise.reject(new Error('桥接层已关闭，不能复用'));
    if (state !== 'ready') return Promise.reject(new Error('3D 内核未就绪'));
    const id = nextId++;
    activeTaskId = id;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject, timer: null });
      try {
        worker.postMessage({ type: TYPE.GROW_PROBE, id, targetMB });
      } catch (e) {
        settlePending(id, false, new Error('发送 grow 探针失败：' + (e && e.message)));
      }
    });
  }

  // D3 实验：让 Worker 在小形状上循环分配/释放（探针后 Worker 应关闭）
  // timeBudgetMs 传值时按【时长】停止（两端可比）；不传则保持旧的按迭代数语义。
  function churnProbe(text, iterations, mode, timeBudgetMs) {
    if (state === 'closed') return Promise.reject(new Error('桥接层已关闭，不能复用'));
    if (state !== 'ready') return Promise.reject(new Error('3D 内核未就绪'));
    const id = nextId++;
    activeTaskId = id;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject, timer: null });
      try {
        const msg = { type: TYPE.CHURN_PROBE, id, text, iterations, mode: mode === 'retain' ? 'retain' : 'release' };
        if (timeBudgetMs) msg.timeBudgetMs = timeBudgetMs;
        worker.postMessage(msg);
      } catch (e) {
        settlePending(id, false, new Error('发送 churn 探针失败：' + (e && e.message)));
      }
    });
  }

  // 吞吐探针：Worker 侧固定时长纯计算回执 ops/s，主线程侧同时采集心跳 maxGapMs/ticks。
  // 一次运行同时判 H3（解释器吞吐）与 H6（Worker 是否真并行）——这是判定链里成本最低的一步。
  // call：换被测内核调用（getVolume / getShapeType / getLength / getSurfaceArea / getBoundingBox），
  // 用于判别「iOS 上所有 embind 调用都慢」还是「只有 GProp 那类慢」。
  function benchProbe(text, ms, call) {
    if (state === 'closed') return Promise.reject(new Error('桥接层已关闭，不能复用'));
    if (state !== 'ready') return Promise.reject(new Error('3D 内核未就绪'));
    const id = nextId++;
    activeTaskId = id;
    return new Promise((resolve, reject) => {
      // 心跳必须在 postMessage **之前**起：Worker 若与主线程同线程，首个 tick 就会因冻结而迟到，
      // 这正是我们要测的量；起晚了会丢掉「起点→首个 tick」这段空档。
      pending.set(id, { resolve, reject, timer: null, heartbeat: startHeartbeat() });
      try {
        worker.postMessage({ type: TYPE.BENCH_PROBE, id, text, ms, call });
      } catch (e) {
        settlePending(id, false, new Error('发送吞吐探针失败：' + (e && e.message)));
      }
    });
  }

  // G3 实验：纯 wasm 计算持续 N 秒（探针后 Worker 应关闭）
  function spinProbe(text, seconds) {
    if (state === 'closed') return Promise.reject(new Error('桥接层已关闭，不能复用'));
    if (state !== 'ready') return Promise.reject(new Error('3D 内核未就绪'));
    const id = nextId++;
    activeTaskId = id;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject, timer: null });
      try {
        worker.postMessage({ type: TYPE.SPIN_PROBE, id, text, seconds });
      } catch (e) {
        settlePending(id, false, new Error('发送 spin 探针失败：' + (e && e.message)));
      }
    });
  }

  // 兼容旧 API：读取本地缓存的边元信息（Worker 已关闭时仍可用），语义不变。
  function getEdgeInfo(edgeIndex) {
    if (lastEdges) return Promise.resolve(lastEdges[edgeIndex] || null);
    if (state !== 'ready' && state !== 'parsing') return Promise.resolve(null);
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject, timer: null });
      try {
        worker.postMessage({ type: TYPE.GET_EDGE_INFO, id, edgeIndex });
      } catch (e) {
        settlePending(id, false, new Error('查询边信息失败：' + (e && e.message)));
      }
    });
  }

  function resolveClose(closeId) {
    const key = closeId == null ? -1 : closeId;
    const w = closeWaiters.get(key);
    if (w) { closeWaiters.delete(key); w(true); }
  }

  // 可等待的关闭：先请 Worker 执行 releaseAll 并回执，超时/忙碌则强制终止。
  // 幂等：重复调用共享同一收尾结果。
  let closingPromise = null;
  function close(opts) {
    opts = opts || {};
    if (state === 'closed') return Promise.resolve();
    if (closingPromise) return closingPromise;
    const w = worker;
    rejectAllPending(new Error('任务已取消'));
    clearReadyHandlers();
    activeTaskId = null;
    // 强制关闭：同步终止（清理/超时路径），不让 Worker 再执行任何计算
    if (!w || opts.force) {
      if (w) {
        try { w.postMessage({ type: TYPE.DISPOSE, closeId: nextId++ }); } catch (_) {}
        try { w.terminate(); } catch (_) {}
      }
      if (worker === w) worker = null;
      registry.unregister(api);
      state = 'closed';
      readyPromise = null;
      closingPromise = Promise.resolve();
      return closingPromise;
    }
    // 优雅关闭：先请 Worker releaseAll 并回执，超时（CLOSE_ACK_MS）或未响应则终止
    state = 'closing';
    const closeId = nextId++;
    closingPromise = (async () => {
      const ack = new Promise((resolve) => {
        const timer = setTimeout(() => { closeWaiters.delete(closeId); resolve(); }, CLOSE_ACK_MS);
        closeWaiters.set(closeId, () => { clearTimeout(timer); resolve(); });
      });
      try { w.postMessage({ type: TYPE.DISPOSE, closeId }); } catch (_) {}
      await ack;
      try { w.terminate(); } catch (_) {}
      if (worker === w) worker = null;
      registry.unregister(api);
      state = 'closed';
      readyPromise = null;
    })();
    return closingPromise;
  }

  // 兼容旧调用点：同步强关（清理路径无法 await 时使用）
  function dispose() {
    progressCbs.clear();
    diagCbs.clear();
    return close({ force: true });
  }

  const api = {
    ensureReady, parse, getEdgeInfo, dispose, close, growProbe, churnProbe, spinProbe, benchProbe,
    isReady: () => state === 'ready' || state === 'parsing',
    getState: () => state,
    getWire: () => wireMode,
    // 真机可读：这一轮的全部结论取决于「实验 Worker 到底开没开」，
    // 靠猜的话报告里就没有这个量。
    getWorkerMode: () => workerMode,
    getFatal: () => lastFatal,
    getLastError: () => lastError,
    getStage: () => lastStage,
    getDiagnostics: () => lastDiagnostics,
    getEdges: () => lastEdges,
    onProgress: (cb) => { progressCbs.add(cb); return () => progressCbs.delete(cb); },
    onDiag: (cb) => { diagCbs.add(cb); return () => diagCbs.delete(cb); },
  };
  return api;
}

// ── 内存告警时的紧急释放（app.js 拿不到具体 bridge 实例，改为统一登记）──
// 告警到达时可能正有一条长任务在 Worker 里跑：dispose 消息要等同步调用返回才会被处理，
// 因此优雅关闭在这种情况下无效 —— 唯一能立刻归还 wasm 堆的手段是 terminate。
// 代价是在途任务被取消（分类为 cancelled，不弹错误），这正是告警时刻该接受的取舍。
// 释放 OCCT 与 DWG 全部存活桥：只释放一个会把另一个的 wasm 堆留在进程里。
function emergencyRelease() {
  return registry.releaseAll() > 0;
}

module.exports = { createBridge, emergencyRelease };
