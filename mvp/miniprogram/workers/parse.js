// G3 Worker：OCCT wasm 解析 worker（workers/ 主包版 = 组合 A）
// 约束：worker 目录只打包 .js（wasm 必须在 worker 目录外，本 POC 放 pkg-cad）；
//       worker 内无 wx API（文件字节由主线程读取后 postMessage 传入）。
// 此文件同时以相同内容存在于 pkg-workers/（组合 B：workers 分包形式）。
const createOcctWasm = require('./lib/glue.js');

function vecToArray(v) {
  const out = [];
  for (let i = 0; i < v.size(); i++) out.push(v.get(i));
  return out;
}

// 解码 OCCT/Emscripten 异常（JS-EH 下为异常指针对象，需 getExceptionMessage）
function decodeError(Module, e) {
  if (typeof e === 'string') return e;
  if (e && typeof e.message === 'string' && e.message) {
    return (e.name ? e.name + ': ' : '') + e.message + (e.stack ? ' @' + String(e.stack).split('\n').slice(0, 3).join(' | ') : '');
  }
  try {
    if (Module && typeof Module.getExceptionMessage === 'function') {
      const info = Module.getExceptionMessage(e);
      if (info && info.length >= 2) return info[0] + ': ' + info[1];
    }
  } catch (e2) { /* ignore */ }
  try {
    const names = Object.getOwnPropertyNames(e || {});
    if (names.length) {
      const props = {};
      for (const k of names) props[k] = String(e[k]);
      return 'thrown(' + Object.prototype.toString.call(e) + '): ' + JSON.stringify(props);
    }
  } catch (e3) { /* ignore */ }
  return Object.prototype.toString.call(e) + ' ' + String(e);
}

// 与 core/cad-tests.js 完全一致的度量协议（worker 内无法跨目录 require，故复制实现）
function runCadFile(kernel, method, data) {
  const t0 = Date.now();
  const id = method === 'fromBREP' ? kernel.fromBREP(data) : kernel.importStep(data);
  const parseMs = Date.now() - t0;

  const t1 = Date.now();
  const metrics = {
    shapeType: kernel.getShapeType(id),
    volume: kernel.getVolume(id),
    area: kernel.getSurfaceArea(id),
    length: kernel.getLength(id),
    bbox: kernel.getBoundingBox(id, false),
    edgeCount: 0,
    edgeLengths: [],
    triangleCount: 0,
    positionCount: 0,
  };
  const edges = kernel.getSubShapes(id, 'edge');
  metrics.edgeCount = edges.size();
  const lens = [];
  for (let i = 0; i < edges.size(); i++) lens.push(kernel.curveLength(edges.get(i)));
  metrics.edgeLengths = lens.sort((a, b) => a - b);

  const mesh = kernel.tessellate(id, 0.1, 0.5);
  metrics.triangleCount = mesh.indexCount / 3;
  metrics.positionCount = mesh.positionCount / 3;
  const measureMs = Date.now() - t1;

  kernel.releaseAll();
  return { metrics, parseMs, measureMs };
}

function relErr(a, b) {
  const d = Math.abs(a - b);
  const m = Math.max(Math.abs(a), Math.abs(b), 1e-12);
  return d / m;
}
function maxRelErrArr(arr, golden) {
  if (!golden || arr.length !== golden.length) return Infinity;
  let e = 0;
  for (let i = 0; i < arr.length; i++) e = Math.max(e, relErr(arr[i], golden[i]));
  return e;
}

function compareWithGolden(metrics, g) {
  if (!g) return { pass: false, reason: 'golden missing' };
  const d = {
    volumeErr: relErr(metrics.volume, g.volume),
    areaErr: relErr(metrics.area, g.area),
    lengthErr: relErr(metrics.length, g.length),
    bboxErr: Math.max(
      relErr(metrics.bbox.xmin, g.bbox.xmin), relErr(metrics.bbox.ymin, g.bbox.ymin),
      relErr(metrics.bbox.zmin, g.bbox.zmin), relErr(metrics.bbox.xmax, g.bbox.xmax),
      relErr(metrics.bbox.ymax, g.bbox.ymax), relErr(metrics.bbox.zmax, g.bbox.zmax)
    ),
    edgeCountMatch: metrics.edgeCount === g.edgeCount,
    edgeLenErr: maxRelErrArr(metrics.edgeLengths, g.edgeLengths),
    triangleCountMatch: metrics.triangleCount === g.triangleCount,
    positionCountMatch: metrics.positionCount === g.positionCount,
  };
  d.maxErr = Math.max(d.volumeErr, d.areaErr, d.lengthErr, d.bboxErr, d.edgeLenErr);
  d.pass = d.maxErr < 1e-6 && d.edgeCountMatch && d.triangleCountMatch && d.positionCountMatch;
  return d;
}

async function runTask(task) {
  const t0 = Date.now();
  const wasmPath = task.wasmPath || (task.wasmPaths && task.wasmPaths[0]) || 'pkg-cad/occt.wasm.br';

  worker.postMessage({ type: 'stage', stage: 'loading-glue', wasmPath: wasmPath });
  let Module;
  try {
    Module = await createOcctWasm({
      locateFile: () => wasmPath,
    });
  } catch (e) {
    worker.postMessage({ type: 'fatal', error: 'instantiate failed: ' + decodeError(null, e) + ' [wasmPath=' + wasmPath + ']' });
    return;
  }
  const instantiateMs = Date.now() - t0;
  worker.postMessage({ type: 'stage', stage: 'wasm-ready', instantiateMs: instantiateMs });

  const results = [];
  let kernel;
  try {
    kernel = new Module.OcctKernel();
  } catch (e) {
    worker.postMessage({ type: 'fatal', error: 'kernel ctor failed: ' + decodeError(Module, e) });
    return;
  }
  worker.postMessage({ type: 'stage', stage: 'kernel-ready' });

  // 自适应：BREP-only 构建没有 importStep → 只跑 BREP 件
  const hasStep = typeof kernel.importStep === 'function';
  const files = task.files.filter((f) => f.method !== 'importStep' || hasStep);
  worker.postMessage({ type: 'stage', stage: 'variant', buildVariant: hasStep ? 'step+brep' : 'brep-only', fileCount: files.length });

  for (const f of files) {
    const rec = { name: f.name, method: f.method };
    try {
      const { metrics, parseMs, measureMs } = runCadFile(kernel, f.method, f.data);
      rec.parseMs = parseMs;
      rec.measureMs = measureMs;
      rec.metrics = metrics;
      rec.goldenDelta = compareWithGolden(metrics, task.goldenMetrics && task.goldenMetrics[f.name]);
      rec.ok = !!rec.goldenDelta.pass;
    } catch (e) {
      rec.ok = false;
      rec.error = decodeError(Module, e);
    }
    results.push(rec);
    worker.postMessage({ type: 'progress', name: f.name, ok: rec.ok });
  }
  const summary = {
    total: results.length,
    pass: results.filter((r) => r.ok).length,
    instantiateMs,
    totalParseMs: results.reduce((s, r) => s + (r.parseMs || 0), 0),
    totalMeasureMs: results.reduce((s, r) => s + (r.measureMs || 0), 0),
  };
  worker.postMessage({ type: 'done', results, summary, instantiateMs });
}

// ── Gate 0：Cross-WASM 状态共享（wasm-split 路线的前置判决点） ──
// 验证 secondary 能否通过 imports 共享 primary 的 memory / table / 可变全局 / 函数，
// 并在二者间形成"同一逻辑程序状态"（wasm-split 的模型）。
async function runGate0(task) {
  const steps = [];
  const log = (name, ok, detail) => {
    const rec = { name: name, ok: !!ok, detail: String(detail == null ? '' : detail) };
    steps.push(rec);
    worker.postMessage({ type: 'gate0-step', name: rec.name, ok: rec.ok, detail: rec.detail });
  };

  try {
    // 1. primary
    const t0 = Date.now();
    const aRes = await WXWebAssembly.instantiate(task.primaryPath, {});
    const A = aRes.instance || aRes;
    log('实例化 primary', true,
      (Date.now() - t0) + 'ms, exports=[' + Object.keys(A.exports).join(',') + ']');

    // 2. primary 基线
    let addRes = null, g0 = null;
    try { addRes = A.exports.add(20, 22); } catch (e) { log('A.add 调用异常', false, decodeError(null, e)); }
    try { g0 = A.exports.getGlobal(); } catch (e) { log('A.getGlobal 调用异常', false, decodeError(null, e)); }
    log('primary add(20,22)=42', addRes === 42, 'got ' + addRes);
    log('primary sharedGlobal 初值=7', g0 === 7, 'got ' + g0);

    const hasMemoryExport = !!(A.exports.memory && A.exports.memory.buffer);
    log('primary 导出 memory', hasMemoryExport,
      hasMemoryExport ? ('byteLength=' + A.exports.memory.buffer.byteLength) : 'missing');
    log('primary 导出 table', !!A.exports.table, A.exports.table ? 'ok' : 'missing');

    // 3. secondary（以 primary.exports 作为 imports 命名空间）
    const t1 = Date.now();
    let B = null;
    try {
      const bRes = await WXWebAssembly.instantiate(task.secondaryPath, { primary: A.exports });
      B = bRes.instance || bRes;
      log('实例化 secondary（imports=primary.exports）', true,
        (Date.now() - t1) + 'ms, exports=[' + Object.keys(B.exports).join(',') + ']');
    } catch (e) {
      log('实例化 secondary', false, decodeError(null, e));
      worker.postMessage({ type: 'gate0-done', steps: steps, pass: false });
      return;
    }

    // 4. 共享内存：B 写 → A 读
    try {
      const PTR = 4096;
      B.exports.writeSharedMemory(PTR, 12345);
      const viaB = B.exports.readSharedMemory(PTR);
      let viaA = null;
      try {
        viaA = new Int32Array(A.exports.memory.buffer, PTR, 1)[0];
      } catch (e) { /* 读失败即视为不共享 */ }
      log('共享内存（B 写 4096 → A 读）', viaA === 12345 && viaB === 12345,
        'A=' + viaA + ' B=' + viaB);
    } catch (e) {
      log('共享内存', false, decodeError(null, e));
    }

    // 5. 共享可变全局：B 自增 → A 可见
    try {
      const beforeA = A.exports.getGlobal();
      const afterB = B.exports.bumpGlobal();
      const afterA = A.exports.getGlobal();
      log('共享可变全局（B 自增 → A 可见）',
        afterA === beforeA + 1 && afterB === afterA,
        'before=' + beforeA + ' afterB=' + afterB + ' afterA=' + afterA);
    } catch (e) {
      log('共享可变全局', false, decodeError(null, e));
    }

    // 6. WASM→WASM 函数调用：B 调用 A.add
    try {
      const r = B.exports.callAdd(1, 41);
      log('WASM→WASM 函数导入（B 调 A.add）', r === 42, 'got ' + r);
    } catch (e) {
      log('WASM→WASM 函数导入', false, decodeError(null, e));
    }

    // 7. 共享 table 的间接调用：B 经 call_indirect 调 A.target
    try {
      const r = B.exports.callViaTable();
      log('共享 table 间接调用（B call_indirect → A.target）', r === 4242, 'got ' + r);
    } catch (e) {
      log('共享 table 间接调用', false, decodeError(null, e));
    }

    const pass = steps.length > 0 && steps.every((s) => s.ok);
    worker.postMessage({ type: 'gate0-done', steps: steps, pass: pass });
  } catch (e) {
    worker.postMessage({ type: 'gate0-fatal', error: decodeError(null, e), steps: steps });
  }
}

// ── Gate 0.5：JS 创建共享 Global（指引 §5）──
// 验证的 ABI 是：「JS 创建 WXWebAssembly.Global → primary 与 secondary 共同 import」
// Gate 0 否定的是另一种 ABI：「WASM 定义并导出 global → JS 透传 → secondary import」。
async function runGate05(task) {
  const steps = [];
  const log = (name, ok, detail) => {
    const rec = { name: name, ok: !!ok, detail: String(detail == null ? '' : detail) };
    steps.push(rec);
    worker.postMessage({ type: 'gate05-step', name: rec.name, ok: rec.ok, detail: rec.detail });
  };

  // 0) 能力探测 —— 第一手事实必须先报（iOS 是否具备 Global 构造器是唯一前置事实）
  const cap = {
    hasWXWebAssembly: typeof WXWebAssembly !== 'undefined',
    hasGlobalCtor: !!(typeof WXWebAssembly !== 'undefined' && typeof WXWebAssembly.Global === 'function'),
    globalCtorType: (typeof WXWebAssembly !== 'undefined') ? typeof WXWebAssembly.Global : 'n/a',
    hasWebAssembly: typeof WebAssembly !== 'undefined',
  };
  log('能力探测（WXWebAssembly.Global 构造器）', true, JSON.stringify(cap));
  worker.postMessage({ type: 'gate05-capability', capability: cap });

  if (!cap.hasGlobalCtor) {
    log('创建 WXWebAssembly.Global', false,
      'WXWebAssembly.Global 构造器不可用（typeof=' + cap.globalCtorType + '）' +
      ' → 本 ABI 在平台上不可行，按指引 §5.5 转 P2.5（Global ABI 改写）');
    worker.postMessage({ type: 'gate05-done', steps: steps, pass: false, capability: cap });
    return;
  }

  // 1) JS 创建 mutable Global（两个模块都不定义/导出 global，全由 JS 提供）
  let g = null;
  try {
    g = new WXWebAssembly.Global({ value: 'i32', mutable: true }, 7);
    log('创建 mutable Global（初值 7）', g.value === 7,
      'typeof=' + typeof g + '，value=' + g.value);
  } catch (e) {
    log('创建 mutable Global', false, decodeError(null, e));
    worker.postMessage({ type: 'gate05-done', steps: steps, pass: false, capability: cap });
    return;
  }

  const imports = { shared: { g } };
  const variants = (task.variants && task.variants.length)
    ? task.variants
    : [{ suffix: '.wasm', label: 'raw .wasm' }, { suffix: '.wasm.br', label: '.wasm.br' }];

  for (let vi = 0; vi < variants.length; vi++) {
    const v = variants[vi];
    const primaryPath = task.primaryBase + v.suffix;
    const secondaryPath = task.secondaryBase + v.suffix;
    const tag = '[' + v.label + '] ';
    let A = null;
    let B = null;

    try {
      const t0 = Date.now();
      const aRes = await WXWebAssembly.instantiate(primaryPath, imports);
      A = aRes.instance || aRes;
      log(tag + '实例化 primary（import shared.g）', A.exports.ready() === 1,
        (Date.now() - t0) + 'ms, exports=[' + Object.keys(A.exports).join(',') + '] @' + primaryPath);
    } catch (e) {
      log(tag + '实例化 primary', false, decodeError(null, e) + ' @' + primaryPath);
      continue;
    }

    try {
      const t1 = Date.now();
      const bRes = await WXWebAssembly.instantiate(secondaryPath, imports);
      B = bRes.instance || bRes;
      log(tag + '实例化 secondary（同一 Global 对象）', B.exports.ready() === 1,
        (Date.now() - t1) + 'ms, exports=[' + Object.keys(B.exports).join(',') + '] @' + secondaryPath);
    } catch (e) {
      log(tag + '实例化 secondary', false, decodeError(null, e) + ' @' + secondaryPath);
      continue;
    }

    // 2) 交叉可见性：primary 写 → secondary 读；secondary 写 → primary 读；JS 也能看到
    try {
      g.value = 7;
      A.exports.inc();                        // 7 + 1 = 8（primary 侧写）
      const seenBySecondary = B.exports.get();
      log(tag + 'primary 写 → secondary 可见', seenBySecondary === 8,
        'secondary.get()=' + seenBySecondary + '（期望 8）');

      B.exports.add10();                      // 8 + 10 = 18（secondary 侧写）
      const seenByPrimary = A.exports.get();
      log(tag + 'secondary 写 → primary 可见', seenByPrimary === 18,
        'primary.get()=' + seenByPrimary + '（期望 18）');

      log(tag + 'JS 侧同一 Global 同步', g.value === 18,
        'g.value=' + g.value + '（期望 18）');
    } catch (e) {
      log(tag + '交叉可见性验证', false, decodeError(null, e));
    }
  }

  const pass = steps.length > 0 && steps.every((s) => s.ok);
  worker.postMessage({ type: 'gate05-done', steps: steps, pass: pass, capability: cap });
}

worker.onMessage(function (obj) {
  const task = obj && obj.data ? obj.data : obj;
  if (!task) return;
  if (task.type === 'gate05') {
    Promise.resolve()
      .then(() => runGate05(task))
      .catch((e) => {
        worker.postMessage({ type: 'gate05-fatal', error: 'runGate05 threw: ' + decodeError(null, e) });
      });
    return;
  }
  if (task.type === 'splitGate0') {
    Promise.resolve()
      .then(() => runGate0(task))
      .catch((e) => {
        worker.postMessage({ type: 'gate0-fatal', error: 'runGate0 threw: ' + decodeError(null, e) });
      });
    return;
  }
  if (task.type !== 'run') return;
  Promise.resolve()
    .then(() => runTask(task))
    .catch((e) => {
      worker.postMessage({ type: 'fatal', error: 'runTask threw: ' + decodeError(null, e) });
    });
});
