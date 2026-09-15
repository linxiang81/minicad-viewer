// split-run.js — P0.5 拆分模式 Worker（G3 架构：OCCT 全在 worker 内）
//
// 加载顺序（关键，与 mvp/tools/p05-node-test.mjs 一致）：
//   1) JS 创建 shared globals（初值取自主模块原始 global 定义）
//   2) 实例化 primary（glue 提供 env 导入；注入 shared 与 placeholder 转发）
//   3) 【在 glue 运行 __wasm_call_ctors 之前】实例化 secondary
//      → secondary 的 elem 段把真实函数写入共享 table
//   4) 放行 glue 启动（embind 注册）
//
// placeholder.deferred.<tableIndex> 导入被 primary 调用时，转发到 table.get(idx)。
const createOcctWasm = require('./lib/glue.js');

// 主模块原始 global 定义（p05-extract 实测）
const SHARED_INIT = { '%yn': 10934640, '%zn': 0 };

function vecToArray(v) {
  const out = [];
  for (let i = 0; i < v.size(); i++) out.push(v.get(i));
  return out;
}

function decodeError(Module, e) {
  if (typeof e === 'string') return e;
  if (e && typeof e.message === 'string' && e.message) {
    return (e.name ? e.name + ': ' : '') + e.message;
  }
  try {
    if (Module && typeof Module.getExceptionMessage === 'function') {
      const info = Module.getExceptionMessage(e);
      if (info && info.length >= 2) return info[0] + ': ' + info[1];
    }
  } catch (e2) { /* ignore */ }
  return Object.prototype.toString.call(e) + ' ' + String(e);
}

// 路径候选（有无前导斜杠）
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
        .then((res) => resolve({ instance: res.instance || res, path: p }))
        .catch((e) => { tried.push({ path: p, error: String(e && e.message || e) }); attempt(); });
    };
    attempt();
  });
}

// 与 parse.js 一致的度量协议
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
    edgeCount: 0, edgeLengths: [], triangleCount: 0, positionCount: 0,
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
function maxRelErrArr(arr, g) {
  if (!g || arr.length !== g.length) return Infinity;
  let e = 0;
  for (let i = 0; i < arr.length; i++) e = Math.max(e, relErr(arr[i], g[i]));
  return e;
}
function compareWithGolden(m, g) {
  if (!g) return { pass: false, reason: 'golden missing' };
  const d = {
    volumeErr: relErr(m.volume, g.volume),
    areaErr: relErr(m.area, g.area),
    lengthErr: relErr(m.length, g.length),
    bboxErr: Math.max(
      relErr(m.bbox.xmin, g.bbox.xmin), relErr(m.bbox.ymin, g.bbox.ymin),
      relErr(m.bbox.zmin, g.bbox.zmin), relErr(m.bbox.xmax, g.bbox.xmax),
      relErr(m.bbox.ymax, g.bbox.ymax), relErr(m.bbox.zmax, g.bbox.zmax)),
    edgeCountMatch: m.edgeCount === g.edgeCount,
    edgeLenErr: maxRelErrArr(m.edgeLengths, g.edgeLengths),
    triangleCountMatch: m.triangleCount === g.triangleCount,
    positionCountMatch: m.positionCount === g.positionCount,
  };
  d.maxErr = Math.max(d.volumeErr, d.areaErr, d.lengthErr, d.bboxErr, d.edgeLenErr);
  d.pass = d.maxErr < 1e-6 && d.edgeCountMatch && d.triangleCountMatch && d.positionCountMatch;
  return d;
}

async function runSplitTask(task) {
  const t0 = Date.now();
  const primaryPaths = [task.primaryPath || 'pkg-cad/occt-primary.wasm.br'];
  const secondaryPaths = [task.secondaryPath || 'pkg-step/occt-secondary.wasm.br'];
  primaryPaths.push('/' + primaryPaths[0]);
  secondaryPaths.push('/' + secondaryPaths[0]);

  const stage = (s, extra) => worker.postMessage(Object.assign({ type: 'stage', stage: s }, extra || {}));

  // 1) shared globals（Gate 0.5 ABI）
  const cap = {
    hasGlobalCtor: !!(typeof WXWebAssembly !== 'undefined' && typeof WXWebAssembly.Global === 'function'),
  };
  stage('capability', cap);
  if (!cap.hasGlobalCtor) {
    worker.postMessage({ type: 'fatal', error: 'WXWebAssembly.Global 构造器不可用 → P0.5 拆分模式不可用（转 P2.5）' });
    return;
  }
  const shared = {};
  for (const k of Object.keys(SHARED_INIT)) {
    shared[k] = new WXWebAssembly.Global({ value: 'i32', mutable: true }, SHARED_INIT[k]);
  }
  stage('shared-globals', { keys: Object.keys(shared) });

  // 2) placeholder 转发（→ 共享 table）
  // 注意：不能用 Proxy —— iOS 运行时疑似以【属性枚举】而非 [[Get]] 读取 imports 对象，
  // 导致 Proxy 上的键不可见 → "missing import function"（Android 可接受 Proxy，但为跨端一致统一用普通对象）。
  // placeholder 导入名 = 表索引（实测 1..21095）；多提供键无害。
  const PH_MAX = 21095;
  let primaryTable = null;
  let secondaryLoaded = false;
  let placeholderCalls = 0;
  const madeFns = new Set();
  const phNS = {};
  for (let i = 0; i <= PH_MAX; i++) {
    phNS[String(i)] = (function (idx) {
      return function () {
        placeholderCalls++;
        const fn = primaryTable.get(idx);
        if (madeFns.has(fn)) {
          throw new Error('placeholder ' + idx + '：table[' + idx + '] 仍为占位符（secondary 未填充）');
        }
        return fn.apply(null, arguments);
      };
    })(i);
  }
  stage('placeholder-ns', { count: PH_MAX + 1 });

  // 3) instantiateWasm 钩子：primary → secondary（先于 glue ctors）→ 放行
  let primaryInstance = null;
  const hook = (imports, successCallback) => {
    imports.shared = shared;
    imports['placeholder.deferred'] = phNS;
    instantiateByPath(primaryPaths, imports).then(async (res) => {
      primaryInstance = res.instance;
      primaryTable = primaryInstance.exports.__indirect_function_table;
      stage('primary-ready', { path: res.path, exports: Object.keys(primaryInstance.exports).length, hasTable: !!primaryTable });
      // 关键：先填充共享 table，再放行 glue 启动
      const sres = await instantiateByPath(secondaryPaths, {
        primary: primaryInstance.exports,
        shared: shared,
      });
      secondaryLoaded = true;
      stage('secondary-ready', { path: sres.path });
      successCallback(primaryInstance, null);
    }).catch((e) => {
      worker.postMessage({ type: 'fatal', error: 'split instantiate failed: ' + decodeError(null, e) });
    });
    return {};
  };

  let Module;
  try {
    Module = await createOcctWasm({ instantiateWasm: hook });
  } catch (e) {
    worker.postMessage({ type: 'fatal', error: 'createOcctWasm failed: ' + decodeError(null, e) });
    return;
  }
  const instantiateMs = Date.now() - t0;
  stage('kernel-ready', { instantiateMs, secondaryLoaded, placeholderCalls });

  // 4) 跑测试件（STEP 走 secondary / BREP 走 primary）
  const kernel = new Module.OcctKernel();
  const hasStep = typeof kernel.importStep === 'function';
  const files = (task.files || []).filter((f) => f.method !== 'importStep' || hasStep);
  const results = [];
  for (const f of files) {
    const rec = { name: f.name, method: f.method };
    const phBefore = placeholderCalls;
    try {
      const { metrics, parseMs, measureMs } = runCadFile(kernel, f.method, f.data);
      rec.parseMs = parseMs;
      rec.measureMs = measureMs;
      rec.metrics = metrics;
      rec.placeholderCalls = placeholderCalls - phBefore;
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
    placeholderCalls,
    totalParseMs: results.reduce((s, r) => s + (r.parseMs || 0), 0),
    totalMeasureMs: results.reduce((s, r) => s + (r.measureMs || 0), 0),
  };
  worker.postMessage({ type: 'done', results, summary, instantiateMs, placeholderCalls });
}

worker.onMessage(function (obj) {
  const task = obj && obj.data ? obj.data : obj;
  if (!task || task.type !== 'psplit') return;
  Promise.resolve()
    .then(() => runSplitTask(task))
    .catch((e) => {
      worker.postMessage({ type: 'fatal', error: 'runSplitTask threw: ' + decodeError(null, e) });
    });
});
