// parse-worker.js — 产品 Worker：OCCT 全在此线程（AGENTS §3.3）。
// 加载顺序（与 mvp/tools/p05-node-test.mjs、mvp/miniprogram/workers/split-run.js 一致）：
//   1) JS 创建 shared globals（Gate 0.5 ABI，初值取自主模块原始 global 定义）
//   2) 实例化 primary（glue 提供 env 导入；注入 shared 与 placeholder 转发）
//   3) 【在 glue 运行 __wasm_call_ctors 之前】实例化 secondary
//      → secondary 的 elem 段把真实函数写入共享 table
//   4) 放行 glue 启动（embind 注册）→ kernel 就绪
//   约束：worker 内无 wx API；文件字节由主线程读取后 postMessage 传入（已转移）。
const createOcctWasm = require('./lib/glue.js');

// 主模块原始 global 定义（p05-extract 实测）
const SHARED_INIT = { '%yn': 10934640, '%zn': 0 };
const PH_MAX = 21095;

let kernel = null;
let Module = null;
let wasmMemory = null; // primary 实例导出的 WebAssembly.Memory（读取 mesh 指针用）
let lastEdges = null; // 缓存最近一次解析的边元信息，供 getEdgeInfo 复用

function post(obj, transfer) {
  try { worker.postMessage(obj, transfer || []); } catch (e) { worker.postMessage(obj); }
}
function progress(stage, percent, detail) {
  post({ type: 'progress', stage, percent: percent == null ? undefined : percent, detail });
}

function decodeError(e) {
  if (e == null) return '';
  if (typeof e === 'string') return e;
  if (e && typeof e.message === 'string' && e.message) {
    return (e.name ? e.name + ': ' : '') + e.message;
  }
  try {
    if (Module && typeof Module.getExceptionMessage === 'function') {
      const info = Module.getExceptionMessage(e);
      if (info && info.length >= 2) return info[0] + ': ' + info[1];
    }
  } catch (_) {}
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
        .catch((e) => { tried.push({ path: p, error: String((e && e.message) || e) }); attempt(); });
    };
    attempt();
  });
}

// ArrayBuffer → JS 字符串（latin1；STEP/BREP 为纯 ASCII，故逐字节映射安全且无需 TextDecoder）
function abToString(buf) {
  const bytes = buf instanceof ArrayBuffer ? new Uint8Array(buf) : new Uint8Array(buf.buffer);
  const CHUNK = 0x8000;
  let s = '';
  for (let i = 0; i < bytes.length; i += CHUNK) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + CHUNK, bytes.length)));
  }
  return s;
}

function vecToArr(v) {
  const out = [];
  for (let i = 0; i < v.size(); i++) out.push(v.get(i));
  return out;
}

function safe(fn, dflt) {
  try { return fn(); } catch (_) { return dflt; }
}

// ── 两阶段实例化 ──
async function initKernel() {
  const t0 = Date.now();
  progress('capability');
  if (typeof WXWebAssembly === 'undefined' || typeof WXWebAssembly.Global !== 'function') {
    post({ type: 'fatal', error: 'WXWebAssembly.Global 不可用，wasm-split 不可用' });
    return;
  }
  // 1) shared globals
  const shared = {};
  for (const k of Object.keys(SHARED_INIT)) {
    shared[k] = new WXWebAssembly.Global({ value: 'i32', mutable: true }, SHARED_INIT[k]);
  }
  progress('shared-globals');

  // 2) placeholder 转发（→ 共享 table）。iOS 不接受 Proxy，故预填充普通对象（约束 #10）
  let primaryTable = null;
  const phNS = {};
  for (let i = 0; i <= PH_MAX; i++) {
    phNS[String(i)] = (function (idx) {
      return function () {
        const fn = primaryTable.get(idx);
        return fn.apply(null, arguments);
      };
    })(i);
  }
  progress('placeholder-ns', undefined, PH_MAX + 1);

  // 3) instantiateWasm 钩子：primary → secondary（先于 glue ctors）→ 放行
  const primaryPaths = ['pkg-cad/occt-primary.wasm.br', '/pkg-cad/occt-primary.wasm.br'];
  const secondaryPaths = ['pkg-step/occt-secondary.wasm.br', '/pkg-step/occt-secondary.wasm.br'];
  let primaryInstance = null;
  const hook = (imports, successCallback) => {
    imports.shared = shared;
    imports['placeholder.deferred'] = phNS;
    instantiateByPath(primaryPaths, imports).then(async (res) => {
      primaryInstance = res.instance;
      primaryTable = primaryInstance.exports.__indirect_function_table;
      wasmMemory = primaryInstance.exports.memory || null;
      progress('primary-ready');
      // 关键：先填充共享 table，再放行 glue 启动
      await instantiateByPath(secondaryPaths, {
        primary: primaryInstance.exports,
        shared: shared,
      });
      progress('secondary-ready');
      successCallback(primaryInstance, null);
    }).catch((e) => {
      post({ type: 'fatal', error: 'split instantiate failed: ' + decodeError(e) });
    });
    return {};
  };

  try {
    Module = await createOcctWasm({ instantiateWasm: hook });
  } catch (e) {
    post({ type: 'fatal', error: 'createOcctWasm failed: ' + decodeError(e) });
    return;
  }
  progress('kernel-ready', undefined, (Date.now() - t0) + 'ms');
  try {
    kernel = new Module.OcctKernel();
  } catch (e) {
    post({ type: 'fatal', error: 'OcctKernel 构造失败: ' + decodeError(e) });
    return;
  }
  const hasStep = typeof kernel.importStep === 'function';
  // 线格式探测：主线程据此选择 typed/buffer/plain 装载方式（模拟器通道可能 JSON 化 typed array）
  post({
    type: 'ready', instantiateMs: Date.now() - t0, hasStep,
    probe: { f32: new Float32Array([1.5, 2.5]), ab: new Uint8Array([3, 4]).buffer },
  });
}

// 自适应边采样点数：直线 2 点；曲线按长度（单位 mm）取 4~96
function edgeSampleCount(type, len) {
  if (type === 'line') return 2;
  const n = Math.ceil(len * 2);
  if (n < 4) return 4;
  if (n > 96) return 96;
  return n;
}

// 边折线总点数预算：超出则等比缩减每条边的采样数（大模型下控制内存与选边耗时）
const EDGE_POINT_BUDGET = 150000;

async function runParse(task) {
  const t0 = Date.now();
  const { id, fileName, method, data, linearDeflection, angularDeflection } = task;
  if (!kernel) { post({ type: 'error', id, message: '内核未就绪' }); return; }

  try {
    progress('decode', 5);
    // 优先用主线程直传的文本（POC 已验证）；兼容 ArrayBuffer 兜底
    const text = (typeof task.text === 'string') ? task.text : abToString(data);
    progress('parse', 15);
    const shapeId = method === 'fromBREP' ? kernel.fromBREP(text) : kernel.importStep(text);
    const parseMs = Date.now() - t0;

    progress('measure', 35);
    const shapeType = kernel.getShapeType(shapeId);
    const volume = kernel.getVolume(shapeId);
    const area = kernel.getSurfaceArea(shapeId);
    const length = kernel.getLength(shapeId);
    const bboxRaw = kernel.getBoundingBox(shapeId, false);
    const bbox = {
      min: [bboxRaw.xmin, bboxRaw.ymin, bboxRaw.zmin],
      max: [bboxRaw.xmax, bboxRaw.ymax, bboxRaw.zmax],
    };

    // ── 边采样（先于网格化，shape 仍在 arena）──
    progress('edges', 45);
    const edgeVec = kernel.getSubShapes(shapeId, 'edge');
    const edgeCount = edgeVec.size();
    const edgeMeta = [];
    const edgePts = []; // 扁平 [x,y,z,...]
    const edgeGroups = []; // [pointStart, pointCount, edgeId] per edge

    // 预扫：读取类型/长度/参数，计算期望采样数，并按预算等比缩放
    const edgesInfo = [];
    let desiredTotal = 0;
    for (let i = 0; i < edgeCount; i++) {
      const eid = edgeVec.get(i);
      const type = safe(() => kernel.curveType(eid) || 'other', 'other');
      const len = safe(() => kernel.curveLength(eid), 0);
      const closed = safe(() => kernel.curveIsClosed(eid), false);
      let first = 0, last = 1;
      try { const pr = kernel.curveParameters(eid); first = pr.get(0); last = pr.get(1); } catch (_) {}
      const segs = edgeSampleCount(type, len);
      desiredTotal += segs + 1 + (closed ? 1 : 0);
      edgesInfo.push({ eid, type, len, closed, first, last, segs });
    }
    const scale = desiredTotal > EDGE_POINT_BUDGET ? (EDGE_POINT_BUDGET / desiredTotal) : 1;

    for (let i = 0; i < edgesInfo.length; i++) {
      const e = edgesInfo[i];
      const segs = Math.max(2, Math.floor(e.segs * scale));
      const start = edgePts.length / 3;
      for (let s = 0; s <= segs; s++) {
        const t = e.first + (e.last - e.first) * s / segs;
        const p = kernel.curvePointAtParam(e.eid, t);
        edgePts.push(p.get(0), p.get(1), p.get(2));
      }
      // 闭合曲线：补回首点
      if (e.closed) {
        const p0 = kernel.curvePointAtParam(e.eid, e.first);
        edgePts.push(p0.get(0), p0.get(1), p0.get(2));
      }
      const count = edgePts.length / 3 - start;

      // 端点
      let v0 = null, v1 = null;
      try { const p0 = kernel.curvePointAtParam(e.eid, e.first); v0 = [p0.get(0), p0.get(1), p0.get(2)]; } catch (_) {}
      try { const p1 = kernel.curvePointAtParam(e.eid, e.last); v1 = [p1.get(0), p1.get(1), p1.get(2)]; } catch (_) {}

      edgeMeta.push({ index: i, id: e.eid, type: e.type, length: e.len, closed: e.closed, vertices: [v0, v1], range: [start, count] });
      edgeGroups.push(start, count, e.eid);
    }
    lastEdges = edgeMeta;

    // ── 面信息（面积/类型/hash；triStart/triCount 在网格化后按 hash 对齐 faceGroups）──
    progress('faces', 55);
    const faceVec = kernel.getSubShapes(shapeId, 'face');
    const faceCount = faceVec.size();
    const faces = [];
    const hashToFace = new Map();
    for (let i = 0; i < faceCount; i++) {
      const fid = faceVec.get(i);
      const f = {
        index: i,
        id: fid,
        area: safe(() => kernel.getSurfaceArea(fid), 0),
        surfaceType: safe(() => kernel.surfaceType(fid), 'other'),
        hash: safe(() => kernel.hashCode(fid, 2147483647), -1),
        triStart: -1,
        triCount: 0,
      };
      faces.push(f);
      if (f.hash >= 0) hashToFace.set(f.hash, f);
    }

    // ── 网格化（自动 LOD：大模型改相对挠度；三角面超限则加粗重网格化）──
    progress('tessellate', 65);
    const diag = Math.hypot(bbox.max[0] - bbox.min[0], bbox.max[1] - bbox.min[1], bbox.max[2] - bbox.min[2]) || 1;
    const MAX_TRIS = 400000;
    let useRelative = diag > 500;
    let deflect = 0.003;
    let mesh = useRelative
      ? kernel.tessellateRelative(shapeId, deflect, 0.5)
      : kernel.tessellate(shapeId, linearDeflection, angularDeflection);
    let remesh = 0;
    while (mesh.indexCount / 3 > MAX_TRIS && remesh < 2) {
      remesh++;
      deflect = Math.min(0.02, deflect * 3);
      useRelative = true;
      mesh = kernel.tessellateRelative(shapeId, deflect, 0.6);
    }
    const posPtr = mesh.getPositionsPtr();
    const norPtr = mesh.getNormalsPtr();
    const idxPtr = mesh.getIndicesPtr();
    const mem = wasmMemory ? wasmMemory.buffer : null;
    // 立即拷出（releaseAll 之前；MeshData 析构会释放底层 malloc）
    let positions, normals, indices;
    try {
      positions = new Float32Array(mem, posPtr, mesh.positionCount).slice();
    } catch (e) {
      positions = new Float32Array(0);
    }
    try {
      normals = (mesh.normalCount > 0 && norPtr)
        ? new Float32Array(mem, norPtr, mesh.normalCount).slice()
        : new Float32Array(positions.length);
    } catch (e) {
      normals = new Float32Array(positions.length);
    }
    try {
      indices = new Uint32Array(mem, idxPtr, mesh.indexCount).slice();
    } catch (e) {
      indices = new Uint32Array(0);
    }
    // 面分组（可选，用于后续面拾取）
    let faceGroups = null;
    try {
      const fgPtr = mesh.getFaceGroupsPtr();
      const fgCount = mesh.faceGroupCount;
      if (fgPtr && fgCount > 0) faceGroups = new Int32Array(mem, fgPtr, fgCount).slice();
    } catch (_) {}
    // 用 faceGroups 的 hash 回填每个 OCCT 面的三角范围（triStart/triCount 以 index 计）
    if (faceGroups && faceGroups.length) {
      for (let g = 0; g < faceGroups.length; g += 3) {
        const f = hashToFace.get(faceGroups[g + 2]);
        if (f) { f.triStart = faceGroups[g]; f.triCount = faceGroups[g + 1]; }
      }
    }

    const edgePoints = new Float32Array(edgePts);
    const edgeGroupsArr = new Int32Array(edgeGroups);

    kernel.releaseAll();

    const measures = {
      shapeType, volume, area, length,
      edgeCount, triangleCount: indices.length / 3, positionCount: positions.length / 3,
      surfaceArea: area,
    };
    const metadata = {
      parseDuration: parseMs,
      hasNormals: normals.length === positions.length,
      faceCount: faces.length,
      lod: useRelative ? ('relative/' + deflect) : ('absolute/' + linearDeflection),
      remesh,
      diag,
      edgePointBudget: scale < 1 ? ('scaled/' + scale.toFixed(3)) : 'full',
    };

    progress('done', 100);
    // 按主线程探测的线格式打包（typed 直传 / ArrayBuffer / 普通数组兜底）。
    // 注意：不使用 transfer list —— 微信 worker→main 通道未定义该语义，
    // transfer 会让 typed array 视图在克隆时变成空对象（模拟器实测）。
    const wire = task.wire || 'typed';
    const pack = (arr) => {
      if (wire === 'plain') return Array.from(arr);
      if (wire === 'buffer') return arr.buffer;
      return arr;
    };
    post({
      type: 'result',
      id,
      mesh: { positions: pack(positions), normals: pack(normals), indices: pack(indices) },
      edges: edgeMeta,
      faces,
      edgePoints: pack(edgePoints),
      edgeGroups: pack(edgeGroupsArr),
      faceGroups: faceGroups ? pack(faceGroups) : null,
      bbox,
      measures,
      metadata,
    });
  } catch (e) {
    post({ type: 'error', id, message: decodeError(e) });
  }
}

worker.onMessage(function (obj) {
  // 注意：parse 消息自带 .data 字段（文件字节），不能再用 obj.data 解包
  const task = obj;
  if (!task || !task.type) return;
  // 心跳：收到任何消息即回执（便于主线程判断 worker 是否存活）
  post({ type: 'ack', t: task.type, hasKernel: !!kernel });
  if (task.type === 'init') {
    Promise.resolve().then(initKernel).catch((e) => {
      post({ type: 'fatal', error: 'initKernel threw: ' + decodeError(e) });
    });
    return;
  }
  if (task.type === 'parse') {
    Promise.resolve().then(() => runParse(task)).catch((e) => {
      post({ type: 'error', id: task.id, message: 'runParse threw: ' + decodeError(e) });
    });
    return;
  }
  if (task.type === 'getEdgeInfo') {
    const info = lastEdges && lastEdges[task.edgeIndex];
    post({ type: 'edgeInfo', id: task.id, info: info || null });
    return;
  }
  if (task.type === 'dispose') {
    try { if (kernel) kernel.releaseAll(); } catch (_) {}
    return;
  }
});
