// diag.js — 轻量运行诊断（主线程版）。
// 注意：本文件与 workers/lib/diag.js 是【有意重复】的实现：
//   Worker 只能 require worker 目录内文件；主线程若 require workers/ 下文件，
//   SWC 会生成 workers/@swc/runtime/* 辅助模块导致主线程解析失败（DevTools 实测）。
//   两边改动需同步。
// 目的：为大模型内存问题提供「阶段 / 对象 / wasm 内存 / 数据副本 / 故障」的可导出证据。
// 约束：默认轻量、长度有界；不记录模型全文、完整网格或逐点日志；原生/GPU 内存无法测量时标为 unknown。

const MAX_STAGES = 64;
const MAX_EVENTS = 256;
const MAX_MARK = 512 * 1024; // 退出前标记：仅阶段与计数，不存大对象

// ── 崩溃前阶段轨迹（持久化、有界）──
// 进程被直接终止时，内存数组/返回值都会丢；这里把「最后确认到达的阶段」写进 storage。
// 只存小记录（stage/时间/wasmBytes/告警级别），禁止保存模型全文或网格。
const TRAIL_KEY = 'diag.stageTrail';
const TRAIL_MAX = 64;
const TRAIL_MSG_MAX = 200;

function trailStorage() {
  if (typeof wx === 'undefined') return null;
  try { if (!wx.getStorageSync || !wx.setStorageSync) return null; } catch (e) { return null; }
  return wx;
}

function readTrail() {
  const wxa = trailStorage();
  if (!wxa) return [];
  try {
    const v = wxa.getStorageSync(TRAIL_KEY);
    return Array.isArray(v) ? v : [];
  } catch (e) { return []; }
}

function persistTrail(entry) {
  const wxa = trailStorage();
  if (!wxa) return false;
  try {
    const list = readTrail();
    const rec = Object.assign({ at: Date.now() }, entry || {});
    if (rec.message && rec.message.length > TRAIL_MSG_MAX) rec.message = rec.message.slice(0, TRAIL_MSG_MAX);
    list.push(rec);
    wxa.setStorageSync(TRAIL_KEY, list.length > TRAIL_MAX ? list.slice(list.length - TRAIL_MAX) : list);
    return true;
  } catch (e) { return false; }
}

function clearTrail() {
  const wxa = trailStorage();
  if (!wxa) return;
  try { wxa.removeStorageSync(TRAIL_KEY); } catch (e) {}
}

// 告警槽单独清。**不**由 clearTrail 代劳 —— 两者是不同的取证物：
// trail 是「崩溃现场」，告警槽是「系统压力历史」。崩溃现场被清掉时，
// 「之前有没有收到过内存告警」这条证据不该跟着消失（那正是 jetsam 的唯一探针）。
function clearWarnings() {
  const wxa = trailStorage();
  if (!wxa) return;
  try { wxa.removeStorageSync(WARN_KEY); } catch (e) {}
}

// 内存告警：iOS 在 jetsam 杀进程**之前**会先发 wx.onMemoryWarning。
// ⇒ 这是我们唯一能直接探测「被系统杀内存」的探针，它必须**活得久**。
//
// 为什么单独一个 key（2026-10-07）：原先告警写进 diag.stageTrail，而那条轨迹上限
// TRAIL_MAX=64 条、会被新记录不断挤掉。于是 memoryWarnings: [] 这个读数
// 只能说明「最近 64 条记录里没有告警」，**不能**说明「本次会话没有告警」——
// 高频诊断下 64 条可能只覆盖几分钟。§1.18.2 的边界 B3 就是这么来的。
const WARN_KEY = 'diag.memoryWarnings';
const WARN_MAX = 16; // 独立上限，stage 记录再多也挤不掉它

function readWarnings() {
  const wxa = trailStorage();
  if (!wxa) return [];
  try {
    const v = wxa.getStorageSync(WARN_KEY);
    return Array.isArray(v) ? v : [];
  } catch (e) { return []; }
}

// 内存告警到达时立即持久化，不依赖任务最终结果
function persistWarning(level) {
  const wxa = trailStorage();
  if (!wxa) return false;
  try {
    const list = readWarnings();
    list.push({ at: Date.now(), level: level == null ? null : level });
    wxa.setStorageSync(WARN_KEY, list.length > WARN_MAX ? list.slice(list.length - WARN_MAX) : list);
    return true;
  } catch (e) { return false; }
}

function now() { return Date.now(); }

function randId() {
  return 'r' + now().toString(36) + '-' + Math.floor(Math.random() * 1e6).toString(36);
}

// 原生/GPU 内存不可精确测量 → 统一返回 null，由展示层写「未知」
function toBytes(v) {
  if (typeof v === 'number' && isFinite(v) && v >= 0) return Math.floor(v);
  if (v && typeof v.byteLength === 'number') return v.byteLength;
  return null;
}

function createDiag(opts) {
  opts = opts || {};
  const scope = opts.scope || 'main';       // 'main' | 'worker'
  const runId = opts.runId || randId();
  const startedAt = now();
  const stages = [];
  const events = [];
  const counts = new Map();  // kind → 当前存活数
  const peaks = new Map();   // kind → 峰值
  const created = new Map(); // kind → 累计创建
  let geometry = null;
  let memory = null;         // { label, bytes, at }
  let bench = null;          // 吞吐探针指标（ops/s、计时器自检；心跳由主线程合并，见 worker-bridge）
  let failure = null;        // { category, stage, raw, at }
  let lastStage = null;
  let closed = false;

  function bump(kind, delta) {
    const cur = (counts.get(kind) || 0) + delta;
    counts.set(kind, cur);
    if (delta > 0) created.set(kind, (created.get(kind) || 0) + delta);
    if (cur > (peaks.get(kind) || 0)) peaks.set(kind, cur);
    if (cur < 0) counts.set(kind, 0); // 双删/多删防御：不产生负计数
    return cur;
  }

  function event(name, detail) {
    if (events.length >= MAX_EVENTS) events.shift();
    events.push({ at: now(), name, detail: detail === undefined ? null : detail });
  }

  function beginStage(name) {
    const rec = { name, start: now(), end: null, ms: null, status: 'running', detail: null };
    if (stages.length >= MAX_STAGES) stages.shift();
    stages.push(rec);
    lastStage = name;
    return {
      end(status, detail) {
        rec.end = now();
        rec.ms = rec.end - rec.start;
        rec.status = status || 'ok';
        rec.detail = detail === undefined ? null : detail;
        return rec;
      },
    };
  }

  // 包装同步阶段：自动记录 ok/error，异常继续抛出（不吞掉业务错误）
  function stage(name, fn) {
    const s = beginStage(name);
    try { const r = fn(); s.end('ok'); return r; }
    catch (e) { s.end('error', { message: String((e && e.message) || e) }); throw e; }
  }

  function setGeometry(g) {
    if (!g) return;
    geometry = Object.assign({}, geometry || {}, g);
  }

  function setMemory(label, v) {
    const bytes = toBytes(v);
    if (bytes == null) { memory = { label: label || 'unknown', bytes: null, at: now() }; return; }
    // 只保留最大值，避免被中间读数掩盖峰值
    if (!memory || memory.bytes == null || bytes > memory.bytes) memory = { label: label || 'wasm', bytes, at: now() };
  }

  function setBench(b) {
    if (!b) return;
    bench = Object.assign({}, bench || {}, b);
  }

  // 统计多份 TypedArray 去重后的真实副本量（同一 ArrayBuffer 只算一次）
  function uniqueBuffers(entries) {
    const seen = new Set();
    let count = 0, bytes = 0;
    for (const e of entries) {
      if (!e || !e.arr || !e.arr.buffer) continue;
      const buf = e.arr.buffer;
      if (seen.has(buf)) continue;
      seen.add(buf);
      count++;
      bytes += buf.byteLength;
    }
    return { uniqueBuffers: count, bytes };
  }

  function fail(category, raw, stg) {
    failure = { category: category || 'unknown', stage: stg || lastStage, raw: raw == null ? null : String(raw), at: now() };
    event('fail', failure);
  }

  function clearFailure() { failure = null; }

  function toJSON() {
    const objCounts = {};
    for (const [k, v] of counts) objCounts[k] = v;
    const objPeaks = {};
    for (const [k, v] of peaks) objPeaks[k] = v;
    const objCreated = {};
    for (const [k, v] of created) objCreated[k] = v;
    return {
      runId,
      scope,
      startedAt,
      endedAt: closed ? now() : null,
      durationMs: now() - startedAt,
      lastStage,
      stages: stages.map((s) => ({ name: s.name, ms: s.ms, status: s.status, detail: s.detail })),
      events,
      objects: { live: objCounts, peak: objPeaks, created: objCreated },
      geometry,
      memory,
      bench,
      failure,
      device: scope === 'main' ? safeDevice() : null,
    };
  }

  function close(status) {
    closed = true;
    return toJSON();
  }

  return {
    runId, scope,
    beginStage, stage, event,
    track: (kind, n) => bump(kind, n == null ? 1 : n),
    untrack: (kind, n) => bump(kind, -(n == null ? 1 : n)),
    alive: (kind) => counts.get(kind) || 0,
    peak: (kind) => peaks.get(kind) || 0,
    setGeometry, setMemory, setBench, uniqueBuffers,
    fail, clearFailure,
    lastStage: () => lastStage,
    toJSON, close,
  };
}

function safeDevice() {
  if (typeof wx === 'undefined') return null;
  try {
    // 设备/版本信息取自专用接口；窗口接口只补窗口字段，不作设备来源（plan-IOS A3）
    let d = null, a = null;
    try { if (typeof wx.getDeviceInfo === 'function') d = wx.getDeviceInfo(); } catch (e) {}
    try { if (typeof wx.getAppBaseInfo === 'function') a = wx.getAppBaseInfo(); } catch (e) {}
    if (!d || !d.model) {
      try {
        const s = wx.getSystemInfoSync();
        d = Object.assign({}, s, d || {});
        if (!a) a = { version: s.version, SDKVersion: s.SDKVersion };
      } catch (e) {}
    }
    let env = null;
    try {
      const acc = wx.getAccountInfoSync();
      env = acc && acc.miniProgram ? acc.miniProgram.envVersion : null;
    } catch (e) {}
    return {
      platform: d ? d.platform : null,
      system: d ? d.system : null,
      model: d ? d.model : null,
      wechat: a ? a.version : null,
      sdk: a ? a.SDKVersion : null,
      benchmarkLevel: d ? d.benchmarkLevel : null,
      memorySize: d ? d.memorySize : null,
      env,
      // 从**独立**的告警槽读（不再从 stageTrail 筛 kind:'warning'）——
      // 那个筛法受 64 条上限影响，读出来的 [] 是不可信的。见 persistWarning 的注释。
      memoryWarnings: readWarnings(),
    };
  } catch (e) { return null; }
}

// 退出前标记：任务异常中断（进程被杀）时，下次启动可识别「上次未正常结束」。
// 只说明中断，不能单独证明系统因内存杀进程。
const MARK_KEY = 'diag.unfinishedRun';

function markRunStart(info) {
  if (typeof wx === 'undefined' || !wx.setStorageSync) return;
  try {
    wx.setStorageSync(MARK_KEY, Object.assign({ at: now(), pid: randId() }, info || {}));
  } catch (e) {}
}

function markRunEnd() {
  if (typeof wx === 'undefined' || !wx.removeStorageSync) return;
  try { wx.removeStorageSync(MARK_KEY); } catch (e) {}
}

function readUnfinishedRun() {
  if (typeof wx === 'undefined' || !wx.getStorageSync) return null;
  try {
    const v = wx.getStorageSync(MARK_KEY);
    return v || null;
  } catch (e) { return null; }
}

// 诊断盖章：任何会被复制/回传出去的 JSON，都必须自带「这是什么、哪台机器、第几次跑、几点跑」。
// 真机数据靠人工复制，实测已被重排过键序、吞掉过 null 字段（收到过一份 stage 投影形态在本仓库
// 里从未存在过的结果）—— 数字本身无法自证出处，标识必须随结果一起走，不能依赖复制者的自觉。
// Worker 里 safeDevice() 返回 null（无 wx），本函数仍可调用，只是 device 为空。
let stampSeq = 0;
function stampDiag(type, payload) {
  stampSeq++;
  const t = Date.now();
  const d = new Date(t);
  const p = (n) => (n < 10 ? '0' + n : '' + n);
  const atLocal = d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
    + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  const dev = safeDevice();
  const typeName = type || '';
  return Object.assign({
    _diag: {
      type: typeName,
      // tag 给肉眼看：一行说清「哪台机器 · 什么诊断 · 第几次 · 几点」
      tag: ((dev && dev.platform) || '?') + ' · ' + typeName + ' · #' + stampSeq + ' · ' + atLocal,
      run: stampSeq,
      at: t,
      atLocal,
      device: dev ? {
        platform: dev.platform, model: dev.model, system: dev.system,
        wechat: dev.wechat, sdk: dev.sdk, env: dev.env,
        benchmarkLevel: dev.benchmarkLevel, memorySize: dev.memorySize,
      } : null,
    },
  }, payload || {});
}

module.exports = {
  createDiag, markRunStart, markRunEnd, readUnfinishedRun,
  persistTrail, readTrail, clearTrail, persistWarning, readWarnings, clearWarnings, safeDevice,
  stampDiag,
  TRAIL_KEY, TRAIL_MAX,
  MARK_MAX_BYTES: MAX_MARK,
};
