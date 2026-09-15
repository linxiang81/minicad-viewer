// parse-worker.js — 产品 Worker：OCCT 全在此线程（AGENTS §3.3）。
// 加载顺序（与 mvp/tools/p05-node-test.mjs、mvp/miniprogram/workers/split-run.js 一致）：
//   1) JS 创建 shared globals（Gate 0.5 ABI，初值取自主模块原始 global 定义）
//   2) 实例化 primary（glue 提供 env 导入；注入 shared 与 placeholder 转发）
//   3) 【在 glue 运行 __wasm_call_ctors 之前】实例化 secondary
//      → secondary 的 elem 段把真实函数写入共享 table
//   4) 放行 glue 启动（embind 注册）→ kernel 就绪
// 约束：worker 内无 wx API；文件字节由主线程读取后 postMessage 传入（已转移）。
const createOcctWasm = require('./lib/glue.js');
const { createDiag } = require('./lib/diag');

// 主模块原始 global 定义（p05-extract 实测）
const SHARED_INIT = { '%yn': 10934640, '%zn': 0 };
const PH_MAX = 21095;

let kernel = null;
let Module = null;
let wasmMemory = null; // primary 实例导出的 WebAssembly.Memory（读取 mesh 指针用）
let lastEdges = null; // 缓存最近一次解析的边元信息（本线程内复用）

function post(obj, transfer) {
  try { worker.postMessage(obj, transfer || []); } catch (e) { worker.postMessage(obj); }
}
function progress(stage, percent, detail, id) {
  post({ type: 'progress', id: id == null ? undefined : id, stage, percent: percent == null ? undefined : percent, detail });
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

function safe(fn, dflt) {
  try { return fn(); } catch (_) { return dflt; }
}

// ── Embind 对象所有权 ──
// 实测（mvp/occt-trim 同源产物）：
//   getSubShapes → VectorUint32、curveParameters/curvePointAtParam → VectorDouble、
//   tessellate → MeshData：均为【调用方拥有】的 raw 句柄，必须显式 delete()；
//   仅 smart pointer 才有 FinalizationRegistry 自动回收，真机不保证存在该 API。
//   getBoundingBox → 普通对象（value_object），不能 delete。
// 误删/双删由 try 包裹兜底；计数用于诊断「已统计对象最终归零」。
function ownObj(list, diag, obj) {
  if (obj) { list.push(obj); if (diag) diag.track('embind'); }
  return obj;
}
// 短生命周期对象（向量/采样点）：创建后立即计入，读取后立即删除
function trackObj(diag) { if (diag) diag.track('embind'); }
function deleteObj(obj, diag) {
  if (!obj) return;
  try { if (typeof obj.delete === 'function') obj.delete(); } catch (_) {}
  if (diag) diag.untrack('embind');
}
function releaseOwned(list, diag) {
  for (let i = list.length - 1; i >= 0; i--) deleteObj(list[i], diag);
  list.length = 0;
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
  const { id, method, linearDeflection, angularDeflection } = task;
  let fileText = typeof task.text === 'string' ? task.text : null;
  let fileData = task.data;
  const diag = createDiag({ scope: 'worker', runId: 'task-' + id });
  const owned = []; // 长生命周期 Embind 句柄（edgeVec/faceVec），统一在收尾释放
  let meshRef = null; // 当前 MeshData（重网格化/收尾都需要显式 delete）

  if (!kernel) { post({ type: 'error', id, message: '内核未就绪', stage: 'init' }); return; }

  const prog = (stage, percent, detail) => {
    diag.setMemory('wasm', wasmMemory && wasmMemory.buffer);
    progress(stage, percent, detail, id);
  };

  try {
    prog('decode', 5);
    // 优先用主线程直传的文本（POC 已验证）；兼容 ArrayBuffer 兜底
    if (fileText == null) fileText = abToString(fileData);
    prog('parse', 15);
    const stImport = diag.beginStage('import');
    let shapeId;
    try {
      shapeId = method === 'fromBREP' ? kernel.fromBREP(fileText) : kernel.importStep(fileText);
      stImport.end('ok');
    } catch (e) { stImport.end('error', { message: decodeError(e) }); throw e; }
    const parseMs = Date.now() - t0;
    diag.setGeometry({ fileBytes: fileText.length });
    // 输入文本生命周期到此结束（大模型字符串可能占数 MB）
    fileText = null; fileData = null;
    if (task) { task.text = null; task.data = null; }

    prog('measure', 35);
    const stMeasure = diag.beginStage('measure');
    let shapeType, volume, area, length, bbox;
    try {
      shapeType = kernel.getShapeType(shapeId);
      volume = kernel.getVolume(shapeId);
      area = kernel.getSurfaceArea(shapeId);
      length = kernel.getLength(shapeId);
      const bboxRaw = kernel.getBoundingBox(shapeId, false); // 普通对象，无需 delete
      bbox = {
        min: [bboxRaw.xmin, bboxRaw.ymin, bboxRaw.zmin],
        max: [bboxRaw.xmax, bboxRaw.ymax, bboxRaw.zmax],
      };
      stMeasure.end('ok');
    } catch (e) { stMeasure.end('error', { message: decodeError(e) }); throw e; }

    // ── 边采样（先于网格化，shape 仍在 arena）──
    prog('edges', 45);
    const stEdges = diag.beginStage('edges');
    const edgeVec = ownObj(owned, diag, kernel.getSubShapes(shapeId, 'edge'));
    const edgeCount = edgeVec.size();

    // 预扫：读取类型/长度/参数，计算期望采样数，并按预算等比缩放
    const edgesInfo = [];
    let desiredTotal = 0;
    for (let i = 0; i < edgeCount; i++) {
      const eid = edgeVec.get(i);
      const type = safe(() => kernel.curveType(eid) || 'other', 'other');
      const len = safe(() => kernel.curveLength(eid), 0);
      const closed = safe(() => kernel.curveIsClosed(eid), false);
      let first = 0, last = 1;
      const pr = safe(() => kernel.curveParameters(eid), null);
      if (pr) {
        trackObj(diag);
        try { first = pr.get(0); last = pr.get(1); } finally { deleteObj(pr, diag); }
      }
      const segs = edgeSampleCount(type, len);
      desiredTotal += segs + 1 + (closed ? 1 : 0);
      edgesInfo.push({ eid, type, len, closed, first, last, segs });
    }
    const scale = desiredTotal > EDGE_POINT_BUDGET ? (EDGE_POINT_BUDGET / desiredTotal) : 1;

    // 先算出最终点数，直接一次分配 Float32Array（避免 edgePts 普通数组中转导致的双份数据）
    let totalPoints = 0;
    for (let i = 0; i < edgesInfo.length; i++) {
      const e = edgesInfo[i];
      e.finalSegs = Math.max(2, Math.floor(e.segs * scale));
      totalPoints += e.finalSegs + 1 + (e.closed ? 1 : 0);
    }
    const edgePos = new Float32Array(totalPoints * 3);
    const edgeGrp = new Int32Array(edgeCount * 3);
    const edgeMeta = [];
    let ptCursor = 0; // 已写入的顶点数

    for (let i = 0; i < edgesInfo.length; i++) {
      const e = edgesInfo[i];
      const segs = e.finalSegs;
      const start = ptCursor;
      for (let s = 0; s <= segs; s++) {
        const t = e.first + (e.last - e.first) * s / segs;
        // 采样失败必须上抛（不静默补零，否则几何被悄悄破坏）
        const p = kernel.curvePointAtParam(e.eid, t);
        trackObj(diag);
        try {
          edgePos[ptCursor * 3] = p.get(0);
          edgePos[ptCursor * 3 + 1] = p.get(1);
          edgePos[ptCursor * 3 + 2] = p.get(2);
        } finally { deleteObj(p, diag); }
        ptCursor++;
      }
      // 闭合曲线：补回首点
      if (e.closed) {
        const p0 = kernel.curvePointAtParam(e.eid, e.first);
        trackObj(diag);
        try {
          edgePos[ptCursor * 3] = p0.get(0);
          edgePos[ptCursor * 3 + 1] = p0.get(1);
          edgePos[ptCursor * 3 + 2] = p0.get(2);
        } finally { deleteObj(p0, diag); }
        ptCursor++;
      }
      const count = ptCursor - start;

      // 端点
      let v0 = null, v1 = null;
      const pStart = safe(() => kernel.curvePointAtParam(e.eid, e.first), null);
      if (pStart) { trackObj(diag); try { v0 = [pStart.get(0), pStart.get(1), pStart.get(2)]; } finally { deleteObj(pStart, diag); } }
      const pEnd = safe(() => kernel.curvePointAtParam(e.eid, e.last), null);
      if (pEnd) { trackObj(diag); try { v1 = [pEnd.get(0), pEnd.get(1), pEnd.get(2)]; } finally { deleteObj(pEnd, diag); } }

      edgeMeta.push({ index: i, id: e.eid, type: e.type, length: e.len, closed: e.closed, vertices: [v0, v1], range: [start, count] });
      edgeGrp[i * 3] = start; edgeGrp[i * 3 + 1] = count; edgeGrp[i * 3 + 2] = e.eid;
    }
    lastEdges = edgeMeta;
    stEdges.end('ok');
    diag.setGeometry({ edgeCount, edgePoints: totalPoints, edgePointBudget: scale < 1 ? 'scaled/' + scale.toFixed(3) : 'full' });

    // ── 面信息（面积/类型/hash；triStart/triCount 在网格化后按 hash 对齐 faceGroups）──
    prog('faces', 55);
    const stFaces = diag.beginStage('faces');
    const faceVec = ownObj(owned, diag, kernel.getSubShapes(shapeId, 'face'));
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
    stFaces.end('ok');

    // ── 网格化（自动 LOD：大模型改相对挠度；三角面超限则加粗重网格化）──
    prog('tessellate', 65);
    const diagMath = Math.hypot(bbox.max[0] - bbox.min[0], bbox.max[1] - bbox.min[1], bbox.max[2] - bbox.min[2]) || 1;
    const MAX_TRIS = 400000;
    let useRelative = diagMath > 500;
    let deflect = 0.003;
    let mesh = null;
    let remesh = 0;
    const runTessellate = (relative, linear, angular, stageName) => {
      const stT = diag.beginStage(stageName);
      try {
        const m = relative
          ? kernel.tessellateRelative(shapeId, linear, angular)
          : kernel.tessellate(shapeId, linear, angular);
        trackObj(diag);
        meshRef = m;
        stT.end('ok', { triangles: m.indexCount / 3 });
        return m;
      } catch (e) { stT.end('error', { message: decodeError(e) }); throw e; }
    };
    mesh = useRelative
      ? runTessellate(true, deflect, 0.5, 'tessellate')
      : runTessellate(false, linearDeflection, angularDeflection, 'tessellate');
    // 重网格化前先删除旧网格：避免旧网格与执行中的网格同时存活导致峰值叠加
    while (mesh.indexCount / 3 > MAX_TRIS && remesh < 2) {
      remesh++;
      deflect = Math.min(0.02, deflect * 3);
      useRelative = true;
      deleteObj(meshRef, diag);
      meshRef = null;
      mesh = runTessellate(true, deflect, 0.6, 'tessellate-' + remesh);
    }
    const posPtr = mesh.getPositionsPtr();
    const norPtr = mesh.getNormalsPtr();
    const idxPtr = mesh.getIndicesPtr();
    const meshStats = {
      positionCount: mesh.positionCount,
      normalCount: mesh.normalCount,
      indexCount: mesh.indexCount,
      faceGroupCount: mesh.faceGroupCount,
    };
    // 立即拷出（releaseAll 之前；MeshData 析构会释放底层 malloc）。
    // 每次都用【当前】memory.buffer：wasm 调用可能导致内存增长并替换底层 ArrayBuffer。
    let positions, normals, indices;
    try {
      const mem = wasmMemory ? wasmMemory.buffer : null;
      positions = new Float32Array(mem, posPtr, mesh.positionCount).slice();
    } catch (e) {
      throw new Error('mesh positions 拷贝失败（stage=tessellate）: ' + decodeError(e));
    }
    if (meshStats.normalCount > 0 && norPtr) {
      try {
        const mem = wasmMemory ? wasmMemory.buffer : null;
        normals = new Float32Array(mem, norPtr, meshStats.normalCount).slice();
      } catch (e) {
        throw new Error('mesh normals 拷贝失败（stage=tessellate）: ' + decodeError(e));
      }
    } else {
      normals = new Float32Array(positions.length);
    }
    try {
      const mem = wasmMemory ? wasmMemory.buffer : null;
      indices = new Uint32Array(mem, idxPtr, meshStats.indexCount).slice();
    } catch (e) {
      throw new Error('mesh indices 拷贝失败（stage=tessellate）: ' + decodeError(e));
    }
    // 面分组（可选，用于面拾取）；失败时记录但不静默冒充成功
    let faceGroups = null;
    try {
      const fgPtr = mesh.getFaceGroupsPtr();
      const fgCount = mesh.faceGroupCount;
      if (fgPtr && fgCount > 0) {
        const mem = wasmMemory ? wasmMemory.buffer : null;
        faceGroups = new Int32Array(mem, fgPtr, fgCount).slice();
      }
    } catch (e) {
      diag.event('faceGroups-copy-failed', { message: decodeError(e) });
    }
    // 用 faceGroups 的 hash 回填每个 OCCT 面的三角范围（triStart/triCount 以 index 计）
    if (faceGroups && faceGroups.length) {
      for (let g = 0; g < faceGroups.length; g += 3) {
        const f = hashToFace.get(faceGroups[g + 2]);
        if (f) { f.triStart = faceGroups[g]; f.triCount = faceGroups[g + 1]; }
      }
    }
    diag.setGeometry({
      faceCount,
      triangleCount: indices.length / 3,
      positionCount: positions.length / 3,
      remesh,
      lod: useRelative ? ('relative/' + deflect) : ('absolute/' + linearDeflection),
    });

    // 释放拥有对象（先删除 MeshData/向量包装对象，再释放 arena）
    deleteObj(meshRef, diag);
    meshRef = null;
    releaseOwned(owned, diag);
    const stRelease = diag.beginStage('release');
    try { kernel.releaseAll(); } catch (e) { diag.event('releaseAll-failed', { message: decodeError(e) }); }
    stRelease.end('ok');
    diag.setMemory('wasm', wasmMemory && wasmMemory.buffer);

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
      diag: diagMath,
      edgePointBudget: scale < 1 ? ('scaled/' + scale.toFixed(3)) : 'full',
    };

    prog('done', 100);
    // 按主线程探测的线格式打包（typed 直传 / ArrayBuffer / 普通数组兜底）。
    // 注意：不使用 transfer list —— 微信 worker→main 通道未定义该语义，
    // transfer 会让 typed array 视图在克隆时变成空对象（模拟器实测）。
    const wire = task.wire || 'typed';
    const pack = (arr) => {
      if (wire === 'plain') return Array.from(arr);
      if (wire === 'buffer') return arr.buffer;
      return arr;
    };
    // 数据副本统计：共享同一 ArrayBuffer 的视图只算一次
    const copyStats = diag.uniqueBuffers([
      { arr: positions }, { arr: normals }, { arr: indices },
      { arr: edgePos }, { arr: edgeGrp }, { arr: faceGroups },
    ]);
    diag.setGeometry({ copies: copyStats });
    const diagnostics = diag.toJSON();
    post({
      type: 'result',
      id,
      mesh: { positions: pack(positions), normals: pack(normals), indices: pack(indices) },
      edges: edgeMeta,
      faces,
      edgePoints: pack(edgePos),
      edgeGroups: pack(edgeGrp),
      faceGroups: faceGroups ? pack(faceGroups) : null,
      bbox,
      measures,
      metadata,
      diagnostics,
    });
  } catch (e) {
    diag.fail('worker-stage-error', decodeError(e), diag.lastStage());
    // 失败也必须收尾：释放 MeshData/拥有对象 + arena，避免留下内核对象
    deleteObj(meshRef, diag);
    meshRef = null;
    releaseOwned(owned, diag);
    try { if (kernel) kernel.releaseAll(); } catch (_) {}
    post({
      type: 'error', id,
      message: decodeError(e),
      stage: diag.lastStage(),
      diagnostics: diag.toJSON(),
    });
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
    kernel = null;
    // 关闭回执：主线程据此确认释放完成后再 terminate（带请求标识，幂等）
    post({ type: 'closed', closeId: task.closeId == null ? null : task.closeId });
    return;
  }
});
