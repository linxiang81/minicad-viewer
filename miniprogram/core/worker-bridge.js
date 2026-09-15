// worker-bridge.js — 主线程 ↔ Worker 桥（F8.1 协议）。
// Worker 内执行 OCCT 两阶段实例化 + 解析/网格化/测量（AGENTS §3.3）。
// 主线程只接收 mesh + 元数据，不阻塞 UI。
//
// 生命周期（状态机）：idle → initializing → ready → parsing → closing → closed
// 约束：关闭幂等；已关闭实例不可复用；超时/故障统一走关闭流程；迟到消息一律忽略。
const { classify } = require('./errors');

const WORKER_PATH = 'workers/parse-worker.js';
const INIT_TIMEOUT_MS = 60000;   // 与既有行为一致，首轮不以延长等待掩盖故障
const PARSE_TIMEOUT_MS = 120000;
const CLOSE_ACK_MS = 1000;       // dispose 回执等待上限（内部常量）

function createBridge() {
  let worker = null;
  let state = 'idle';
  let readyPromise = null;
  let nextId = 1;
  let wireMode = 'typed'; // 主↔worker 二进制线格式（ready 时探测）
  let lastFatal = null;   // 最近一次 worker 致命错误原文（便于真机诊断）
  let activeTaskId = null; // 当前解析任务 ID（用于过滤迟到/串任务消息）
  let lastDiagnostics = null;
  let lastEdges = null;   // 本地缓存解析结果边元信息（Worker 关闭后 getEdgeInfo 仍可用）
  const pending = new Map(); // id → {resolve, reject, timer}
  const progressCbs = new Set();
  const diagCbs = new Set();
  const closeWaiters = new Map(); // closeId → resolve

  // 探测 worker→main 通道对二进制的支持：typed array > ArrayBuffer > 普通数组。
  // 模拟器通道可能把 typed array JSON 化成 {}，真机通常支持 typed 直传。
  function detectWire(probe) {
    if (!probe) return 'plain';
    const f32 = probe.f32;
    if (f32 && f32.length === 2 && Math.abs(f32[0] - 1.5) < 1e-9 && Math.abs(f32[1] - 2.5) < 1e-9) return 'typed';
    const ab = probe.ab;
    if (ab && typeof ab.byteLength === 'number' && ab.byteLength === 2
      && typeof ab.slice === 'function' && typeof ab.length !== 'number') return 'buffer';
    return 'plain';
  }

  function ensureWorker() {
    if (worker) return;
    worker = wx.createWorker(WORKER_PATH);
    worker.onMessage(onMessage);
  }

  function emitDiag(rec) {
    lastDiagnostics = rec || lastDiagnostics;
    diagCbs.forEach((cb) => { try { cb(rec); } catch (_) {} });
  }

  function settlePending(id, ok, value) {
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    if (p.timer) clearTimeout(p.timer);
    if (ok) p.resolve(value); else p.reject(value);
  }

  // 统一收尾：拒绝所有未完成任务并清除定时器（关闭/致命错误/超时共用）
  function rejectAllPending(err) {
    const items = Array.from(pending.values());
    pending.clear();
    items.forEach((p) => {
      if (p.timer) clearTimeout(p.timer);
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
      if (obj.type === 'closed') resolveClose(obj.closeId);
      return;
    }
    switch (obj.type) {
      case 'ack': break;
      case 'closed': {
        resolveClose(obj.closeId);
        break;
      }
      case 'progress': {
        // 带任务 ID 的进度：只接受当前任务，避免旧 Worker 消息污染新任务
        if (obj.id != null && activeTaskId != null && obj.id !== activeTaskId) break;
        progressCbs.forEach((cb) => { try { cb(obj); } catch (_) {} });
        break;
      }
      case 'ready': {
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
      case 'result': {
        if (obj.id !== activeTaskId) break; // 迟到/串任务结果
        activeTaskId = null;
        if (state === 'parsing') state = 'ready';
        if (obj.diagnostics) emitDiag(obj.diagnostics);
        lastEdges = Array.isArray(obj.edges) ? obj.edges : lastEdges;
        settlePending(obj.id, true, obj);
        break;
      }
      case 'edgeInfo': {
        settlePending(obj.id, true, obj.info);
        break;
      }
      case 'error': {
        const msg = obj.message || obj.error || 'parse error';
        console.warn('[bridge] worker error:', msg);
        if (obj.diagnostics) emitDiag(obj.diagnostics);
        lastFatal = msg;
        if (obj.id != null) settlePending(obj.id, false, makeError(msg, obj));
        activeTaskId = null;
        // 任务失败意味着 Worker 可能处于未知状态 → 统一关闭
        close({ force: true });
        break;
      }
      case 'fatal': {
        const msg = obj.message || obj.error || '内核致命错误';
        console.warn('[bridge] worker fatal:', msg);
        lastFatal = msg;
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
    return err;
  }

  function ensureReady() {
    if (state === 'closed') return Promise.reject(new Error('桥接层已关闭，不能复用'));
    if (state === 'ready' || state === 'parsing') return Promise.resolve(0);
    if (readyPromise) return readyPromise;
    if (state === 'closing') return Promise.reject(new Error('桥接层正在关闭'));
    state = 'initializing';
    ensureWorker();
    readyPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (state === 'closed') return;
        clearReadyHandlers();
        const err = new Error('3D 内核初始化超时');
        reject(err);
        close({ force: true }); // 超时同样终止 Worker，避免后台继续占内存
      }, INIT_TIMEOUT_MS);
      worker._resolveReady = (v) => { clearTimeout(timer); readyPromise = null; resolve(v); };
      worker._rejectReady = (e) => { clearTimeout(timer); readyPromise = null; reject(e); };
      worker.postMessage({ type: 'init' });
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
      const timer = setTimeout(() => {
        if (!pending.has(id)) return;
        activeTaskId = null;
        settlePending(id, false, new Error('解析超时（Worker 未返回结果）'));
        close({ force: true }); // 超时后必须停止仍在执行的 Worker，否则计算与内存继续增长
      }, PARSE_TIMEOUT_MS);
      pending.set(id, { resolve, reject, timer });
      const msg = {
        type: 'parse',
        id,
        fileName: opts.fileName,
        method: opts.method,
        wire: wireMode,
        linearDeflection: opts.linearDeflection || 0.1,
        angularDeflection: opts.angularDeflection || 0.5,
      };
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

  // 兼容旧 API：读取本地缓存的边元信息（Worker 已关闭时仍可用），语义不变。
  function getEdgeInfo(edgeIndex) {
    if (lastEdges) return Promise.resolve(lastEdges[edgeIndex] || null);
    if (state !== 'ready' && state !== 'parsing') return Promise.resolve(null);
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject, timer: null });
      try {
        worker.postMessage({ type: 'getEdgeInfo', id, edgeIndex });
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
        try { w.postMessage({ type: 'dispose', closeId: nextId++ }); } catch (_) {}
        try { w.terminate(); } catch (_) {}
      }
      if (worker === w) worker = null;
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
      try { w.postMessage({ type: 'dispose', closeId }); } catch (_) {}
      await ack;
      try { w.terminate(); } catch (_) {}
      if (worker === w) worker = null;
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

  return {
    ensureReady, parse, getEdgeInfo, dispose, close,
    isReady: () => state === 'ready' || state === 'parsing',
    getState: () => state,
    getWire: () => wireMode,
    getFatal: () => lastFatal,
    getDiagnostics: () => lastDiagnostics,
    getEdges: () => lastEdges,
    onProgress: (cb) => { progressCbs.add(cb); return () => progressCbs.delete(cb); },
    onDiag: (cb) => { diagCbs.add(cb); return () => diagCbs.delete(cb); },
  };
}

module.exports = { createBridge };
