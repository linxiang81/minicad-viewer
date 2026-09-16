// worker-bridge.js — 主线程 ↔ Worker 桥（F8.1 协议）。
// Worker 内执行 OCCT 两阶段实例化 + 解析/网格化/测量（AGENTS §3.3）。
// 主线程只接收 mesh + 元数据，不阻塞 UI。
const { translate } = require('./errors');

const WORKER_PATH = 'workers/parse-worker.js';

function createBridge() {
  let worker = null;
  let ready = false;
  let readyPromise = null;
  let nextId = 1;
  let wireMode = 'typed'; // 主↔worker 二进制线格式（ready 时探测）
  let lastFatal = null;   // 最近一次 worker 致命错误原文（便于真机诊断）
  let lastError = null;   // 最近一次 worker 任务级错误原文
  let lastStage = null;   // 最近一个 worker 阶段名（供 load.fail 定位）
  const pending = new Map(); // id → {resolve, reject}
  const progressCbs = new Set();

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

  function onMessage(obj) {
    if (!obj || typeof obj !== 'object') return;
    switch (obj.type) {
      case 'ack': break;
      case 'progress': {
        if (obj.stage) lastStage = obj.stage;
        progressCbs.forEach((cb) => { try { cb(obj); } catch (_) {} });
        break;
      }
      case 'ready': {
        ready = true;
        wireMode = detectWire(obj.probe);
        console.warn('[bridge] worker ready, wire=' + wireMode);
        if (worker && worker._resolveReady) {
          const fn = worker._resolveReady;
          worker._resolveReady = null; worker._rejectReady = null;
          readyPromise = null;
          fn(obj.instantiateMs);
        }
        break;
      }
      case 'result': {
        const p = pending.get(obj.id);
        if (p) { pending.delete(obj.id); p.resolve(obj); }
        break;
      }
      case 'edgeInfo': {
        const p = pending.get(obj.id);
        if (p) { pending.delete(obj.id); p.resolve(obj.info); }
        break;
      }
      case 'error': {
        const p = obj.id != null && pending.get(obj.id);
        const msg = obj.message || obj.error || 'parse error';
        lastError = msg;
        console.warn('[bridge] worker error:', msg);
        if (p) { pending.delete(obj.id); p.reject(new Error(msg)); }
        break;
      }
      case 'fatal': {
        // 全局致命错误：拒绝 ready 与所有 pending（worker 用 error 字段，这里兼容 message）
        const msg = obj.message || obj.error || '内核致命错误';
        console.warn('[bridge] worker fatal:', msg);
        lastFatal = msg;
        if (worker && worker._rejectReady) {
          const fn = worker._rejectReady;
          worker._resolveReady = null; worker._rejectReady = null;
          readyPromise = null;
          fn(new Error(msg));
        }
        pending.forEach((p) => p.reject(new Error(msg)));
        pending.clear();
        ready = false;
        break;
      }
    }
  }

  function ensureReady() {
    if (ready) return Promise.resolve(0);
    if (readyPromise) return readyPromise;
    ensureWorker();
    readyPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (readyPromise) {
          readyPromise = null;
          worker && (worker._resolveReady = worker._rejectReady = null);
          reject(new Error('3D 内核初始化超时'));
        }
      }, 60000);
      worker._resolveReady = (v) => { clearTimeout(timer); readyPromise = null; resolve(v); };
      worker._rejectReady = (e) => { clearTimeout(timer); readyPromise = null; reject(e); };
      lastStage = null; lastError = null; lastFatal = null;
      worker.postMessage({ type: 'init' });
    });
    return readyPromise;
  }

  function parse(opts) {
    // opts: {fileName, method, data:ArrayBuffer, linearDeflection, angularDeflection}
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (pending.has(id)) { pending.delete(id); reject(new Error('解析超时（Worker 未返回结果）')); }
      }, 120000);
      pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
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
          pending.delete(id); clearTimeout(timer);
          reject(new Error('发送解析任务失败：' + (e && e.message)));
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
        pending.delete(id);
        clearTimeout(timer);
        reject(new Error('发送解析任务失败：' + (e && e.message)));
      }
    });
  }

  function getEdgeInfo(edgeIndex) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      try {
        worker.postMessage({ type: 'getEdgeInfo', id, edgeIndex });
      } catch (e) {
        pending.delete(id);
        reject(new Error('查询边信息失败：' + (e && e.message)));
      }
    });
  }

  function dispose() {
    progressCbs.clear();
    if (!worker) return;
    try { worker.postMessage({ type: 'dispose' }); } catch (_) {}
    // Worker 内 releaseAll 后由主线程 terminate 重建（AGENTS §3.3 释放）
    try { worker.terminate(); } catch (_) {}
    worker = null;
    ready = false;
    readyPromise = null;
    readyReject = null;
    pending.clear();
  }

  return {
    ensureReady, parse, getEdgeInfo, dispose,
    isReady: () => ready,
    getWire: () => wireMode,
    getFatal: () => lastFatal,
    getLastError: () => lastError,
    getStage: () => lastStage,
    onProgress: (cb) => { progressCbs.add(cb); return () => progressCbs.delete(cb); },
  };
}

module.exports = { createBridge };
