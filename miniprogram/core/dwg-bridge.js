// dwg-bridge.js — 主线程 ↔ DWG 转换 Worker 桥（LibreDWG）。
// 与 worker-bridge.js（OCCT）同形，但完全独立：DWG 只创建自己的 Worker，
// 同一页面同一时刻只需要一个 Worker（AGENTS §3.3 释放语义一致）。
//
// 二进制通道：模拟器可能把 ArrayBuffer/typed array JSON 化成 {}，
// 故 worker→main 按探测出的 typed/buffer/plain 还原，main→worker 先用 8 字节探针
// 确认 ArrayBuffer 是否可用，不可用则退回 base64 字符串（字符串通道最稳）。
const registry = require('./worker-registry');
const { TYPE, WIRE, detectWire } = require('./protocol');
const { ensureWorkerPackage } = require('./worker-pkg');

const WORKER_PATH = 'workers/dwg-worker.js';
const INIT_TIMEOUT = 60000;    // 含分包首次下载触发
const CONVERT_TIMEOUT = 90000; // 转换独立超时（与 12s 读文件超时分离）
const PROBE_TIMEOUT = 3000;

// 与 model.js 的 toTyped 同款：typed array / ArrayBuffer / 普通数组 三态还原
function toTyped(x, Ctor) {
  if (!x) return new Ctor(0);
  if (x instanceof Ctor) return x;
  if (Array.isArray(x)) return new Ctor(x);
  if (typeof x.byteLength === 'number' && typeof x.slice === 'function' && typeof x.length !== 'number') {
    return new Ctor(x);
  }
  if (x && typeof x.length === 'number' && typeof x.byteLength === 'number') {
    return new Ctor(x.buffer || x, x.byteOffset || 0, x.byteLength);
  }
  return new Ctor(0);
}

function createDwgBridge() {
  let worker = null;
  let ready = false;
  let readyPromise = null;
  let nextId = 1;
  let wireOut = WIRE.TYPED;  // worker → main
  let wireIn = WIRE.BUFFER;  // main → worker（探针确认后可能改为 b64）
  let lastFatal = null;
  let lastError = null;
  let lastStage = null;
  const pending = new Map();
  const progressCbs = new Set();

  // worker 分包（packageType:"workers"）必须先下载完才能 createWorker（官方要求）。
  // 与 OCCT 桥共用 core/worker-pkg.js 的门控 ⇒ 同一个分包只下载一次。
  async function ensureWorker() {
    if (worker) return;
    await ensureWorkerPackage();
    worker = wx.createWorker(WORKER_PATH);
    worker.onMessage(onMessage);
    // 与 OCCT 桥共用登记：内存告警时两类 Worker 都要释放，否则会留下 wasm 堆
    registry.register(api);
  }

  // 8 字节探针：确认主→worker 方向 ArrayBuffer 是否原样到达
  function probeInput() {
    return new Promise((resolve) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        // 探针无回音时用最稳的 b64 字符串通道（Worker 可能已卡死，buffer 传输大概率也会失败）
        resolve(WIRE.B64);
      }, PROBE_TIMEOUT);
      pending.set(id, {
        resolve: (obj) => {
          clearTimeout(timer);
          resolve(obj && obj.abOk ? WIRE.BUFFER : WIRE.B64);
        },
        reject: () => { clearTimeout(timer); resolve(WIRE.B64); },
      });
      const buf = new ArrayBuffer(8);
      new Uint8Array(buf).set([1, 2, 3, 4, 5, 6, 7, 8]);
      try { worker.postMessage({ type: TYPE.WIREPROBE, id, buf }, [buf]); }
      catch (e) { clearTimeout(timer); pending.delete(id); resolve(WIRE.B64); }
    });
  }

  function onMessage(obj) {
    if (!obj || typeof obj !== 'object') return;
    switch (obj.type) {
      case TYPE.ACK: break;
      case TYPE.PROGRESS: {
        if (obj.stage) lastStage = obj.stage;
        progressCbs.forEach((cb) => { try { cb(obj); } catch (_) {} });
        break;
      }
      case TYPE.READY: {
        wireOut = detectWire(obj.probe);
        // 先确认输入通道，再放行 ensureReady（避免首张图就用错通道）
        probeInput().then((mode) => {
          wireIn = mode;
          ready = true;
          if (worker && worker._resolveReady) {
            const fn = worker._resolveReady;
            worker._resolveReady = null; worker._rejectReady = null;
            readyPromise = null;
            fn(obj.instantiateMs);
          }
        });
        break;
      }
      case TYPE.WIREPROBE: {
        const p = pending.get(obj.id);
        if (p) { pending.delete(obj.id); p.resolve(obj); }
        break;
      }
      case TYPE.RESULT: {
        const p = pending.get(obj.id);
        if (p) { pending.delete(obj.id); p.resolve(obj); }
        break;
      }
      case TYPE.ERROR: {
        const p = obj.id != null && pending.get(obj.id);
        const msg = obj.message || obj.error || 'dwg convert error';
        lastError = msg;
        if (p) { pending.delete(obj.id); p.reject(new Error(msg)); }
        break;
      }
      case TYPE.FATAL: {
        const msg = obj.message || obj.error || 'DWG 内核致命错误';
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
    // ensureWorker 现在是异步的（要先下载 worker 分包）⇒ ready handlers 与 INIT
    // 消息必须等它完成后才挂，否则 Worker 还没建好就 postMessage 会抛。
    readyPromise = ensureWorker().then(() => new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (readyPromise) {
          readyPromise = null;
          worker && (worker._resolveReady = worker._rejectReady = null);
          reject(new Error('DWG 转换组件初始化超时'));
        }
      }, INIT_TIMEOUT);
      worker._resolveReady = (v) => { clearTimeout(timer); readyPromise = null; resolve(v); };
      worker._rejectReady = (e) => { clearTimeout(timer); readyPromise = null; reject(e); };
      lastStage = null; lastError = null; lastFatal = null;
      worker.postMessage({ type: TYPE.INIT });
    }));
    // worker 分包下载失败 ⇒ 状态回退（下次可重试），错误走既有中文文案路径
    readyPromise.catch(() => { readyPromise = null; });
    return readyPromise;
  }

  function toBase64(bytes) {
    const buf = bytes.buffer && bytes.byteLength === bytes.buffer.byteLength
      ? bytes.buffer
      : bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    if (typeof wx.arrayBufferToBase64 !== 'function') {
      throw new Error('DWG_CONVERT_FAILED: 当前环境不支持二进制通道');
    }
    return wx.arrayBufferToBase64(buf);
  }

  // convert(bytes) → { bytes: Uint8Array, convertMs, outLen }
  function convert(input) {
    const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (pending.has(id)) { pending.delete(id); reject(new Error('DWG_CONVERT_TIMEOUT: 转换超时')); }
      }, CONVERT_TIMEOUT);
      pending.set(id, {
        resolve: (obj) => {
          clearTimeout(timer);
          const dxf = toTyped(obj.dxf, Uint8Array);
          if (!dxf.length) { reject(new Error('DWG_CONVERT_FAILED: 转换结果为空')); return; }
          resolve({ bytes: dxf, convertMs: obj.convertMs || 0, outLen: obj.outLen || dxf.length });
        },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      const msg = { type: TYPE.CONVERT, id, wire: wireOut };
      try {
        if (wireIn === WIRE.B64) {
          msg.b64 = toBase64(bytes);
          worker.postMessage(msg);
        } else {
          // 始终用 slice 副本再 transfer：直接传 bytes.buffer 会把 readFileBuffer 的
          // 原始 ArrayBuffer 分离（detached），后续如果需要重试/诊断就不可用了
          const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
          msg.buf = buf;
          worker.postMessage(msg, [buf]);
        }
      } catch (e) {
        pending.delete(id);
        clearTimeout(timer);
        reject(new Error('DWG_CONVERT_FAILED: 发送转换任务失败：' + (e && e.message)));
      }
    });
  }

  function dispose() {
    progressCbs.clear();
    // 先拒掉在途任务再收尾：early-return 放在这之前会让 pending 永远悬着，
    // 调用方的 convert() 既不 resolve 也不 reject
    const err = new Error('DWG_CONVERT_FAILED: 转换已取消');
    Array.from(pending.values()).forEach((p) => {
      if (p.timer) clearTimeout(p.timer);
      try { p.reject(err); } catch (e) {}
    });
    pending.clear();
    registry.unregister(api);
    if (!worker) { ready = false; readyPromise = null; return; }
    try { worker.postMessage({ type: TYPE.DISPOSE }); } catch (_) {}
    // 一文件一实例：Worker 内 wasm 实例用完即 terminate 重建（LibreDWG 实例复用会挂起）
    try { worker.terminate(); } catch (_) {}
    worker = null;
    ready = false;
    readyPromise = null;
  }

  const api = {
    ensureReady, convert, dispose,
    isReady: () => ready,
    getWire: () => wireIn + '>' + wireOut,
    getWorkerMode: () => 'standard',
    getFatal: () => lastFatal,
    getLastError: () => lastError,
    getStage: () => lastStage,
    onProgress: (cb) => { progressCbs.add(cb); return () => progressCbs.delete(cb); },
  };
  return api;
}

module.exports = { createDwgBridge };
