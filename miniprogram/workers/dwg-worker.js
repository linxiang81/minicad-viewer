// dwg-worker.js — DWG → ASCII DXF 转换 Worker（LibreDWG wasm）。
//
// 与 OCCT 完全隔离：自己的分包（pkg-dwg）、自己的 wasm、自己的 ABI。
// LibreDWG 的 wasm 只 import 18 个函数、无 globals/table/memory import，
// 因此不涉及 parse-worker.js 的 SHARED_INIT / PH_MAX / wasm-split 顺序（AGENTS §3.2 不受影响）。
//
// 约束：
//   §3.3 worker 内无 wx API —— 文件字节由主线程读取后 postMessage 传入，日志只走 progress/fatal
//   §2 #6 glue 需 worker 守卫（构建期由 tools/dwg-wasm/patch-glue.cjs 强制）
//   一文件一实例：LibreDWG 实例连续转换多个文件会挂起，由主线程「切换即 terminate」保证
//
// 关键实测结论（tools/dwg-wasm/RESULTS.md）：目标版本降级（R2000/R12）会写出空 ENTITIES，
// 因此恒用 VERSION_KEEP_SOURCE（保持源版本输出）。
const createLibreDWG = require('./lib/libredwg.js');

const WASM_PATHS = ['pkg-dwg/libredwg.wasm.br', '/pkg-dwg/libredwg.wasm.br'];
const VERSION_KEEP_SOURCE = -1;
const MAX_OUTPUT_BYTES = 12 * 1024 * 1024; // DXF 回传上限（实测 2.18MB DWG 可产出 6.35MB DXF）
const MAX_INPUT_BYTES = 24 * 1024 * 1024;  // 超过则直接给出降级提示，避免 OOM

let Module = null;
let ready = false;

function post(obj) {
  try { worker.postMessage(obj); } catch (e) {
    try { worker.postMessage({ type: 'fatal', error: 'postMessage failed: ' + (e && e.message) }); } catch (_) {}
  }
}
function progress(stage, percent) {
  post({ type: 'progress', stage, percent: percent == null ? undefined : percent });
}
function decodeError(e) {
  if (e == null) return '';
  if (typeof e === 'string') return e;
  if (e && typeof e.message === 'string' && e.message) return (e.name ? e.name + ': ' : '') + e.message;
  return Object.prototype.toString.call(e) + ' ' + String(e);
}

// 路径候选（有无前导斜杠），与 parse-worker.js 同款
function instantiateByPath(paths, imports) {
  return new Promise((resolve, reject) => {
    const tried = [];
    let i = 0;
    const attempt = () => {
      if (i >= paths.length) {
        reject(new Error('all paths failed: ' + tried.map((t) => t.path + '=>' + t.error).join(' | ')));
        return;
      }
      const p = paths[i++];
      Promise.resolve(WXWebAssembly.instantiate(p, imports))
        .then((res) => resolve({ instance: res.instance || res }))
        .catch((e) => { tried.push({ path: p, error: String((e && e.message) || e) }); attempt(); });
    };
    attempt();
  });
}

// base64 → bytes（兜底通道：模拟器可能把 ArrayBuffer/typed array JSON 化成 {}）
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function b64ToBytes(s) {
  const clean = String(s || '').replace(/[^A-Za-z0-9+/]/g, '');
  const n = Math.floor((clean.length * 3) / 4);
  const out = new Uint8Array(n);
  let acc = 0, bits = 0, o = 0;
  for (let i = 0; i < clean.length; i++) {
    const v = B64.indexOf(clean[i]);
    if (v < 0) continue;
    acc = (acc << 6) | v; bits += 6;
    if (bits >= 8) { bits -= 8; out[o++] = (acc >> bits) & 0xff; }
  }
  return out.subarray(0, o);
}

// 主线程按探测出的线格式打包输入；这里统一还原为 Uint8Array
function taskToBytes(task) {
  const b = task.buf;
  if (b instanceof ArrayBuffer) return new Uint8Array(b);
  if (b && typeof b.byteLength === 'number' && typeof b.length === 'number') {
    try { return new Uint8Array(b.buffer || b, b.byteOffset || 0, b.byteLength || b.length); } catch (_) {}
  }
  if (Array.isArray(b)) return new Uint8Array(b);
  if (typeof task.b64 === 'string') return b64ToBytes(task.b64);
  return new Uint8Array(0);
}

async function initKernel() {
  const t0 = Date.now();
  progress('dwg-capability');
  if (typeof WXWebAssembly === 'undefined') {
    post({ type: 'fatal', error: 'WXWebAssembly 不可用，DWG 转换不可用' });
    return;
  }
  const hook = (imports, successCallback) => {
    instantiateByPath(WASM_PATHS, imports)
      .then((res) => {
        progress('dwg-wasm-ready');
        successCallback(res.instance, null);
      })
      .catch((e) => {
        post({ type: 'fatal', error: 'libredwg instantiate failed: ' + decodeError(e) });
      });
    return {};
  };
  try {
    Module = await createLibreDWG({ instantiateWasm: hook });
  } catch (e) {
    post({ type: 'fatal', error: 'createLibreDWG failed: ' + decodeError(e) });
    return;
  }
  ready = true;
  progress('dwg-kernel-ready', 100);
  // 线格式探测（worker→main）：主线程据 typed/buffer/plain 决定如何还原回传的 DXF
  post({
    type: 'ready', instantiateMs: Date.now() - t0,
    probe: { f32: new Float32Array([1.5, 2.5]), ab: new Uint8Array([3, 4]).buffer },
  });
}

function runConvert(task) {
  const id = task.id;
  if (!ready || !Module) {
    post({ type: 'error', id, message: 'DWG_CONVERT_FAILED: 转换内核未就绪' });
    return;
  }
  const bytes = taskToBytes(task);
  if (!bytes.length) {
    post({ type: 'error', id, message: 'DWG_EMPTY_INPUT: 文件内容为空' });
    return;
  }
  if (bytes.length > MAX_INPUT_BYTES) {
    post({ type: 'error', id, message: 'DWG_TOO_LARGE: 图纸超过 24MB，建议先在 CAD 中拆分' });
    return;
  }
  progress('dwg-convert', 30);
  const t0 = Date.now();
  let rc;
  let errText = '';
  const ptr = Module._malloc(bytes.length);
  if (!ptr) {
    // _malloc 失败返回 0：此时 HEAPU8.set(bytes, 0) 会写穿 wasm 堆起始地址，破坏运行时
    post({ type: 'error', id, message: 'DWG_CONVERT_FAILED: 内存不足，无法分配 ' + Math.round(bytes.length / 1048576) + 'MB 转换缓冲' });
    return;
  }
  try {
    Module.HEAPU8.set(bytes, ptr);
    rc = Module._dwg_to_dxf(ptr, bytes.length, Module._dwg_version_code(VERSION_KEEP_SOURCE));
    if (rc !== 0) errText = Module.UTF8ToString(Module._dwg_last_error());
  } catch (e) {
    rc = -99;
    errText = decodeError(e);
  } finally {
    try { Module._free(ptr); } catch (_) {}
  }
  const convertMs = Date.now() - t0;

  if (rc !== 0) {
    // 阶段码 → 用户可读前缀（errors.js 的 CODES 按子串匹配）
    const code = rc === -1 ? 'DWG_EMPTY_INPUT' : (rc === -4 ? 'DWG_READ_FAILED' : 'DWG_CONVERT_FAILED');
    post({ type: 'error', id, message: code + ': ' + (errText || ('stage ' + rc)) });
    return;
  }
  const outPtr = Module._dwg_out_ptr();
  const outLen = Module._dwg_out_len();
  if (!outLen) {
    post({ type: 'error', id, message: 'DWG_CONVERT_FAILED: 转换结果为空' });
    return;
  }
  if (outLen > MAX_OUTPUT_BYTES) {
    try { Module._dwg_out_free(); } catch (_) {}
    post({ type: 'error', id, message: 'DWG_OUTPUT_TOO_LARGE: 转换结果 ' + Math.round(outLen / 1048576) + 'MB' });
    return;
  }
  const wire = task.wire || 'typed';
  // plain 通道回传用 Array.from → 12MB 输出会产生 ~96MB 的 JS 数组（每元素 8 字节），
  // 在降级通道（模拟器极端情况）下给一个更紧的上限，宁可报错也不 OOM
  const PLAIN_MAX_OUTPUT = 4 * 1024 * 1024;
  if (wire === 'plain' && outLen > PLAIN_MAX_OUTPUT) {
    try { Module._dwg_out_free(); } catch (_) {}
    post({ type: 'error', id, message: 'DWG_OUTPUT_TOO_LARGE: 转换结果 ' + Math.round(outLen / 1048576) + 'MB（当前传输通道受限，上限 4MB）' });
    return;
  }
  // 先拷贝再释放（subarray 是 wasm 堆视图）
  const dxf = new Uint8Array(Module.HEAPU8.subarray(outPtr, outPtr + outLen));
  try { Module._dwg_out_free(); } catch (_) {}

  const pack = (arr) => {
    if (wire === 'plain') return Array.from(arr);
    if (wire === 'buffer') return arr.buffer;
    return arr;
  };
  progress('dwg-done', 100);
  // 不使用 transfer list：微信 worker→main 通道未定义该语义（parse-worker 实测）
  post({ type: 'result', id, dxf: pack(dxf), outLen, convertMs });
}

worker.onMessage(function (task) {
  if (!task || !task.type) return;
  if (task.type === 'init') {
    Promise.resolve().then(initKernel).catch((e) => {
      post({ type: 'fatal', error: 'initKernel threw: ' + decodeError(e) });
    });
    return;
  }
  if (task.type === 'wireprobe') {
    // 回报主→worker 方向实际收到的形态，供主线程选择输入通道
    const b = task.buf;
    post({
      type: 'wireprobe', id: task.id,
      abOk: !!(b instanceof ArrayBuffer) && b.byteLength === 8,
      taOk: !!(b && typeof b.length === 'number' && b.length === 8 && !(b instanceof ArrayBuffer)),
      b64Ok: typeof task.b64 === 'string' && task.b64.length > 0,
    });
    return;
  }
  if (task.type === 'convert') {
    Promise.resolve().then(() => runConvert(task)).catch((e) => {
      post({ type: 'error', id: task.id, message: 'DWG_CONVERT_FAILED: ' + decodeError(e) });
    });
    return;
  }
  if (task.type === 'dispose') return;
});
