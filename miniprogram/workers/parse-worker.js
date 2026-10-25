// parse-worker.js — 产品 Worker：OCCT 全在此线程（AGENTS §3.3）。
// 加载顺序（与 mvp/tools/p05-node-test.mjs、mvp/miniprogram/workers/split-run.js 一致）：
//   1) JS 创建 shared globals（Gate 0.5 ABI，初值取自主模块原始 global 定义）
//   2) 实例化 primary（glue 提供 env 导入；注入 shared 与 placeholder 转发）
//   3) 【在 glue 运行 __wasm_call_ctors 之前】实例化 secondary
//      → secondary 的 elem 段把真实函数写入共享 table
//   4) 放行 glue 启动（embind 注册）→ kernel 就绪
// 约束：worker 内无 wx API；文件字节由主线程读取后 postMessage 传入（已转移）。
const createOcctWasm = require('./lib/occt-wasm.js');
const { createDiag } = require('./lib/diag');

// 主模块原始 global 定义（p05-extract 实测）
const SHARED_INIT = { '%yn': 10937408, '%zn': 0 };
// 名称版 primary 的 deferred import 最大索引为 21123；留出拆分产物扩展余量。
const PH_MAX = 22000;

let kernel = null;
let Module = null;
let wasmMemory = null; // primary 实例导出的 WebAssembly.Memory（读取 mesh 指针用）
let lastEdges = null; // 缓存最近一次解析的边元信息（本线程内复用）
let placeholderCalls = 0; // placeholder JS 跳板调用计数（正常应为 0；>0 说明跨模块走了 JS 转发）
let kernelReadyWasmBytes = null; // kernel-ready 时刻的 wasm 线性内存字节数（实例化阶段占用，与后续增长区分）

// bench 探针可测的内核调用（白名单：不接受任意属性名，避免 task.call 变成任意调用入口）
// 注：标签只存在于主线程 pkg-dev/worker-tests.js（BENCH_CALLS），**这里不要再来一份** ——
// 两份清单漂移时最坏的结果是「选了 A 测了 B」。Worker 侧靠下面的「未知调用直接报错」兜底。
// getBoundingBox 每次返回一个新 embind 对象（累积 JS 堆），getShapeType 每次返回一个新字符串，
// 与返回标量的 getVolume/getLength/getSurfaceArea 不同类，读数时不要混在一起比。
// noop 不调 wasm，只跑循环骨架（每迭代 2 次 Date.now()）—— 它是 bench 的**对照基准**：
// 没有它，「iOS 慢 39×」就无法排除「慢的是循环里的 Date.now() 而不是 wasm」这个替代解释。
const BENCH_CALLS = {
  getVolume: true,
  getShapeType: true,
  getLength: true,
  getSurfaceArea: true,
  getBoundingBox: true,
  noop: true,
};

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
  // 正常路径应零调用（secondary elem 段预填 table，跨模块走 call_indirect）；
  // 计数用于诊断「JS 跳板是否被高频命中」（设备端慢/膨胀的关键证据）
  let primaryTable = null;
  const phNS = {};
  for (let i = 0; i <= PH_MAX; i++) {
    phNS[String(i)] = (function (idx) {
      return function () {
        placeholderCalls++;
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
  // 记录实例化完成后的 wasm 占用：之后任何增长都归因于解析/探针，而非实例化本身
  kernelReadyWasmBytes = wasmMemory ? wasmMemory.buffer.byteLength : null;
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

// ── 高风险同步调用前的持久化护栏（plan-IOS A3）──
// 主线程先把「即将进入某阶段」写入 storage，再回执；Worker 收到回执（或超时兜底）才进入同步调用。
// 进程若在同步调用中被杀，storage 里最后一条就是确切失败阶段。
const GUARD_ACK_MS = 1500;
const pendingGuards = new Map(); // 'id:stage' → resolve
function guardStage(id, stage) {
  return new Promise((resolve) => {
    const key = id + ':' + stage;
    let done = false;
    const finish = () => { if (!done) { done = true; pendingGuards.delete(key); resolve(); } };
    pendingGuards.set(key, finish);
    post({ type: 'stage-guard', id, stage, wasmBytes: wasmMemory ? wasmMemory.buffer.byteLength : null });
    if (typeof setTimeout === 'function') setTimeout(finish, GUARD_ACK_MS);
    else finish(); // 无定时器环境：只发护栏记录，不阻塞
  });
}

// 稳定样本标识（FNV-1a 双字混合；非 SHA-256，用于配对样本，配合文件大小使用）
function hashText(s) {
  let h1 = 0x811c9dc5 >>> 0;
  let h2 = 0x01000193 >>> 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = ((h1 ^ c) * 16777619) >>> 0;
    h2 = ((h2 + c * (i + 1)) * 16777619) >>> 0;
  }
  return 'fnv1a-' + h1.toString(16) + '-' + h2.toString(16);
}

async function runParse(task) {
  const t0 = Date.now();
  const { id, method, linearDeflection, angularDeflection } = task;
  const stopAfter = task.stopAfter || null;   // 'import'|'measure'|'edges'|'faces'|'tessellate'：诊断实验提前收尾
  const statsOnly = !!task.statsOnly;         // 只返回统计，不传大数组（实验 B4）
  // lite 档（计划 §3.3 护栏 R3）：预判超限时用户选「仍要尝试」走的自动降级档
  const profile = task.profile === 'lite' ? 'lite' : 'full';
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

  // 诊断实验提前收尾：释放全部拥有对象 + arena，回执阶段统计
  const finishEarly = async (stage, stats) => {
    deleteObj(meshRef, diag); meshRef = null;
    releaseOwned(owned, diag);
    try { if (kernel) kernel.releaseAll(); } catch (_) {}
    diag.setMemory('wasm', wasmMemory && wasmMemory.buffer);
    diag.setGeometry(stats || null);
    diag.setGeometry({ placeholderCalls });
    post({ type: 'stage-result', id, stage, stats, diagnostics: diag.toJSON() });
  };

  try {
    prog('decode', 5);
    // 优先用主线程直传的文本（POC 已验证）；兼容 ArrayBuffer 兜底
    if (fileText == null) fileText = abToString(fileData);
    const sampleHash = hashText(fileText);
    diag.setGeometry({ fileBytes: fileText.length, sampleHash });
    prog('parse', 15);
    await guardStage(id, 'import');
    const stImport = diag.beginStage('import');
    let shapeId;
    let stepNames = null;
    try {
      if (method === 'fromBREP') {
        shapeId = kernel.fromBREP(fileText);
      } else if (typeof kernel.importStepNamed === 'function') {
        const named = kernel.importStepNamed(fileText);
        shapeId = named.shapeId;
        const names = named.rootNames;
        stepNames = [];
        if (names && typeof names.size === 'function' && typeof names.get === 'function') {
          trackObj(diag);
          try { for (let i = 0; i < names.size(); i++) stepNames.push(names.get(i)); }
          finally { deleteObj(names, diag); }
        }
      } else {
        shapeId = kernel.importStep(fileText);
      }
      stImport.end('ok');
    } catch (e) { stImport.end('error', { message: decodeError(e) }); throw e; }
    const parseMs = Date.now() - t0;
    // 输入文本生命周期到此结束（大模型字符串可能占数 MB）
    fileText = null; fileData = null;
    if (task) { task.text = null; task.data = null; }
    if (stopAfter === 'import') { await finishEarly('import', { sampleHash }); return; }

    prog('measure', 35);
    await guardStage(id, 'measure');
    const stMeasure = diag.beginStage('measure');
    let shapeType, volume, area = null, length = null, bbox;
    // **表面积不在这里整形状算** —— faces 阶段已经逐面调过 getSurfaceArea，
    // 整形状再算一遍就是把同一份面积分做第二遍（对 GL13035 是 1701+1 次）。
    // §1.15 已证明 iOS 的惩罚随 wasm 工作量放大 39×，砍掉的就是最贵的那部分工作量。
    //
    // **总边长也不整形状算** —— 两重理由：
    // ① 语义：BRepGProp::LinearProperties 遍历拓扑时按「边出现次数」积分，
    //    闭合实体每条边有 2 个相邻面 ⇒ 同一条边被积分两次，数值是去重和的 2 倍。
    //    10×20×30 的方盒，去重和 4×10+4×20+4×30=240，它给 480。已改用去重求和。
    // ② 开销：既然 edges 阶段已经逐条调过 curveLength（采样本来就需要），
    //    整形状那次等于白做一遍，而且因为重复积分，实际做的是 2 倍的曲线积分。
    //
    // 体积没有等价替代（没有「逐面体积」），必须整形状算。
    //
    // lite 档拿不到逐项数据（整段跳过 edges/faces），退回整形状算法。
    //
    // ⚠️ stopAfter='measure'（诊断实验 B8）**故意不走**兜底，尽管它同样在 edges/faces
    // 之前就收尾。理由：B8 这个实验存在的**全部意义**就是量「两刀之后 measure 还剩多少」，
    // 而整形状兜底恰恰是被两刀删掉的那两刀 —— 走兜底的 B8 量到的是**整改前**的 measure，
    // 报出来的数字会让「省了多少」恒等于 0，看起来像整改无效。
    // 代价是 B8 的 area/length 为 null（回执 areaSource='unavailable'），这是设计如此，
    // 与 lite 同类；页面的信息卡按字段逐行隐藏（R-AREA 守着），不会显示「—」。
    const needWholeShapeArea = (profile === 'lite');
    try {
      shapeType = kernel.getShapeType(shapeId);
      volume = kernel.getVolume(shapeId);
      if (needWholeShapeArea) {
        area = kernel.getSurfaceArea(shapeId);
        length = kernel.getLength(shapeId);
      }
      const bboxRaw = kernel.getBoundingBox(shapeId, false); // 普通对象，无需 delete
      bbox = {
        min: [bboxRaw.xmin, bboxRaw.ymin, bboxRaw.zmin],
        max: [bboxRaw.xmax, bboxRaw.ymax, bboxRaw.zmax],
      };
      stMeasure.end('ok');
    } catch (e) { stMeasure.end('error', { message: decodeError(e) }); throw e; }
    if (stopAfter === 'measure') {
      await finishEarly('measure', { shapeType, volume, area, length, bbox, sampleHash });
      return;
    }

    // ── 边采样（先于网格化，shape 仍在 arena）──
    // lite 档整段跳过：4,461 条边约 2 万次跨界调用 + 全部折线生成，就是 edges 阶段的成本。
    // 诚实说明：lite **不**降低 importStep 的成本，而 importStep 才是主导项 ——
    // lite 只救「刚好卡在预算边界」的文件，真正让大文件可用要靠 Phase 3 砍 op 数。
    let edgeCount = 0, totalPoints = 0, scale = 1, edgePos = null, edgeGrp = null, edgeMeta = null;
    if (profile === 'lite') {
      prog('edges', 45);
      const stSkipEdges = diag.beginStage('edges');
      stSkipEdges.end('skipped', { reason: 'lite-profile' });
      diag.setGeometry({ edgeCount: 0, edgePoints: 0, edgePointBudget: 'skipped/lite' });
    } else {
      prog('edges', 45);
      await guardStage(id, 'edges');
      const stEdges = diag.beginStage('edges');
      const edgeVec = ownObj(owned, diag, kernel.getSubShapes(shapeId, 'edge'));
      edgeCount = edgeVec.size();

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
      scale = desiredTotal > EDGE_POINT_BUDGET ? (EDGE_POINT_BUDGET / desiredTotal) : 1;

      // 先算出最终点数，直接一次分配 Float32Array（避免 edgePts 普通数组中转导致的双份数据）
      for (let i = 0; i < edgesInfo.length; i++) {
        const e = edgesInfo[i];
        e.finalSegs = Math.max(2, Math.floor(e.segs * scale));
        totalPoints += e.finalSegs + 1 + (e.closed ? 1 : 0);
      }
      edgePos = new Float32Array(totalPoints * 3);
      edgeGrp = new Int32Array(edgeCount * 3);
      edgeMeta = [];
      let ptCursor = 0; // 已写入的顶点数

      for (let i = 0; i < edgesInfo.length; i++) {
        const e = edgesInfo[i];
        const segs = e.finalSegs;
        const start = ptCursor;
        let v0 = null, v1 = null;
        // 批量采样：一次 curvePointsBatch 返回打包坐标（1 VectorDouble + 1 BRepAdaptor_Curve），
        // 替代逐点 curvePointAtParam（N VectorDouble + N BRepAdaptor_Curve）。
        // 旧 wasm 产物无 curvePointsBatch → 降级逐点。
        if (typeof kernel.curvePointsBatch === 'function') {
          const pts = kernel.curvePointsBatch(e.eid, e.first, e.last, segs);
          trackObj(diag);
          try {
            for (let s = 0; s <= segs; s++) {
              const k = s * 3;
              edgePos[ptCursor * 3] = pts.get(k);
              edgePos[ptCursor * 3 + 1] = pts.get(k + 1);
              edgePos[ptCursor * 3 + 2] = pts.get(k + 2);
              ptCursor++;
            }
            v0 = [pts.get(0), pts.get(1), pts.get(2)];
            v1 = [pts.get(segs * 3), pts.get(segs * 3 + 1), pts.get(segs * 3 + 2)];
          } finally { deleteObj(pts, diag); }
        } else {
          for (let s = 0; s <= segs; s++) {
            const t = e.first + (e.last - e.first) * s / segs;
            const p = kernel.curvePointAtParam(e.eid, t);
            trackObj(diag);
            try {
              edgePos[ptCursor * 3] = p.get(0);
              edgePos[ptCursor * 3 + 1] = p.get(1);
              edgePos[ptCursor * 3 + 2] = p.get(2);
            } finally { deleteObj(p, diag); }
            ptCursor++;
          }
          const pStart = safe(() => kernel.curvePointAtParam(e.eid, e.first), null);
          if (pStart) { trackObj(diag); try { v0 = [pStart.get(0), pStart.get(1), pStart.get(2)]; } finally { deleteObj(pStart, diag); } }
          const pEnd = safe(() => kernel.curvePointAtParam(e.eid, e.last), null);
          if (pEnd) { trackObj(diag); try { v1 = [pEnd.get(0), pEnd.get(1), pEnd.get(2)]; } finally { deleteObj(pEnd, diag); } }
        }
        // 闭合曲线：补回首点
        if (e.closed) {
          edgePos[ptCursor * 3] = edgePos[start * 3];
          edgePos[ptCursor * 3 + 1] = edgePos[start * 3 + 1];
          edgePos[ptCursor * 3 + 2] = edgePos[start * 3 + 2];
          ptCursor++;
        }
        const count = ptCursor - start;

        edgeMeta.push({ index: i, id: e.eid, type: e.type, length: e.len, closed: e.closed, vertices: [v0, v1], range: [start, count] });
        edgeGrp[i * 3] = start; edgeGrp[i * 3 + 1] = count; edgeGrp[i * 3 + 2] = e.eid;
      }
      lastEdges = edgeMeta;
      stEdges.end('ok');
      diag.setGeometry({ edgeCount, edgePoints: totalPoints, edgePointBudget: scale < 1 ? 'scaled/' + scale.toFixed(3) : 'full' });
    }
    if (stopAfter === 'edges') { await finishEarly('edges', { edgeCount, samplePoints: totalPoints, sampleHash }); return; }

    // 总边长 = 逐边长度之和（edges 阶段为了采样已经逐条调过 kernel.curveLength，这里白捡）。
    // 与整形状 BRepGProp::LinearProperties 的差别是**语义**而非精度：后者按「边出现次数」
    // 积分，闭合实体的每条边被算两次（10×20×30 的方盒：去重和 240，它给 480）。
    // 取去重和，因为「总边长」对用户而言就是每条边加一次。
    // 注：curveLength 走的是 safe(..., 0) —— 单条边求长失败时记 0，与该阶段既有的
    // 逐边容错行为一致（失败边不参与采样）；整形状调用则会整条失败。
    if (length == null && edgeMeta && edgeMeta.length) {
      let sumLen = 0;
      for (let i = 0; i < edgeMeta.length; i++) sumLen += (edgeMeta[i].length || 0);
      length = sumLen;
    }

    // ── 面信息（面积/类型/hash；triStart/triCount 在网格化后按 hash 对齐 faceGroups）──
    // lite 档跳过：面拾取在 lite 下整体关闭（无面即无高亮目标），不是「显示不出来」而是设计如此。
    let faceCount = 0;
    const faces = [];
    const hashToFace = new Map();
    const rootNames = stepNames;
    if (profile === 'lite') {
      prog('faces', 55);
      const stSkipFaces = diag.beginStage('faces');
      stSkipFaces.end('skipped', { reason: 'lite-profile' });
      diag.setGeometry({ faceCount: 0 });
    } else {
      prog('faces', 55);
      await guardStage(id, 'faces');
      const stFaces = diag.beginStage('faces');
      const faceVec = ownObj(owned, diag, kernel.getSubShapes(shapeId, 'face'));
      faceCount = faceVec.size();
      const faceIdsForNames = [];
      for (let i = 0; i < faceCount; i++) {
        const fid = faceVec.get(i);
        faceIdsForNames.push(fid);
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
      if (rootNames && typeof kernel.getShapeRootData === 'function' && edgeMeta) {
        let roots = null;
        const faceIds = new Module.VectorUint32();
        const edgeIds = new Module.VectorUint32();
        trackObj(diag); trackObj(diag);
        try {
          for (let i = 0; i < faceIdsForNames.length; i++) faceIds.push_back(faceIdsForNames[i]);
          for (let i = 0; i < edgeMeta.length; i++) edgeIds.push_back(edgeMeta[i].id);
          roots = kernel.getShapeRootData(shapeId, faceIds, edgeIds);
          const validName = (index) => Number.isInteger(index) && index >= 0 && index < rootNames.length && rootNames[index];
          const faceRoots = roots.faceRoots, edgeRoots = roots.edgeRoots;
          if (faceRoots && faceRoots.size() === faceCount) {
            for (let i = 0; i < faceCount; i++) if (validName(faceRoots.get(i))) faces[i].name = rootNames[faceRoots.get(i)];
          }
          if (edgeRoots && edgeRoots.size() === edgeMeta.length) {
            for (let i = 0; i < edgeMeta.length; i++) if (validName(edgeRoots.get(i))) edgeMeta[i].name = rootNames[edgeRoots.get(i)];
          }
        } catch (_) {
          // 未唯一匹配的 root 不设置名称，Viewer 会显示原序号。
        } finally {
          if (roots) {
            deleteObj(roots.faceRoots, diag);
            deleteObj(roots.edgeRoots, diag);
          }
          deleteObj(faceIds, diag);
          deleteObj(edgeIds, diag);
        }
      }
      stFaces.end('ok');
    }
    if (stopAfter === 'faces') { await finishEarly('faces', { edgeCount, faceCount, sampleHash }); return; }

    // 总表面积 = 逐面面积之和（faces 阶段已经逐面调过 kernel.getSurfaceArea）。
    // 对闭合实体，面的两两交集只有边（零面积），故各面面积之和即整形状表面积。
    if (area == null && faces.length) {
      let sumArea = 0;
      for (let i = 0; i < faces.length; i++) sumArea += (faces[i].area || 0);
      area = sumArea;
    }

    // ── 网格化（自动 LOD：大模型改相对挠度；三角面超限则加粗重网格化）──
    prog('tessellate', 65);
    const diagMath = Math.hypot(bbox.max[0] - bbox.min[0], bbox.max[1] - bbox.min[1], bbox.max[2] - bbox.min[2]) || 1;
    // lite 档固定用相对挠度并从较粗的起点开始：相对挠度与模型尺寸无关，是 lite 唯一能保证的开销削减
    const MAX_TRIS = profile === 'lite' ? 120000 : 400000;
    let useRelative = profile === 'lite' ? true : diagMath > 500;
    let deflect = profile === 'lite' ? 0.008 : 0.003;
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
    await guardStage(id, 'tessellate');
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
      await guardStage(id, 'tessellate');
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
    if (stopAfter === 'tessellate') {
      await finishEarly('tessellate', {
        edgeCount, faceCount, triangleCount: indices.length / 3, positionCount: positions.length / 3,
        copiedBytes: positions.byteLength + normals.byteLength + indices.byteLength + (faceGroups ? faceGroups.byteLength : 0),
        wasmBytes: wasmMemory ? wasmMemory.buffer.byteLength : null,
        sampleHash,
      });
      return;
    }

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
      // area / length 的来源：整形状 GProp 还是逐项求和。
      // 读诊断时据此判断这两个数可不可信 —— lite 档两者都拿不到（null）。
      areaSource: area == null ? 'unavailable' : (needWholeShapeArea ? 'whole-shape' : 'sum-of-faces'),
      lengthSource: length == null ? 'unavailable' : (needWholeShapeArea ? 'whole-shape' : 'sum-of-edges'),
      // lite 标记：viewer 据此整体关闭边/面拾取入口（不留「点了没反应」的按钮）
      lite: profile === 'lite',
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
    diag.setGeometry({ copies: copyStats, placeholderCalls });
    const diagnostics = diag.toJSON();
    // statsOnly（实验 B4）：拷出已计入成本，但只回传统计，不跨线程传大数组
    const packOrBytes = (arr) => (statsOnly ? { bytes: arr.byteLength, length: arr.length } : pack(arr));
    post({
      type: 'result',
      id,
      statsOnly,
      mesh: statsOnly
        ? { positionBytes: positions.byteLength, normalBytes: normals.byteLength, indexBytes: indices.byteLength }
        : { positions: pack(positions), normals: pack(normals), indices: pack(indices) },
      edges: (statsOnly || profile === 'lite') ? null : edgeMeta,
      faces: (statsOnly || profile === 'lite') ? null : faces,
      edgePoints: edgePos ? packOrBytes(edgePos) : null,
      edgeGroups: edgeGrp ? packOrBytes(edgeGrp) : null,
      faceGroups: faceGroups ? packOrBytes(faceGroups) : null,
      bbox,
      measures,
      metadata,
      diagnostics,
    });
  } catch (e) {
    diag.fail('worker-stage-error', decodeError(e), diag.lastStage());
    // 失败时刻的 wasm 容量与跳板计数随错误一起上报（截断扫描据此量化）
    diag.setMemory('wasm', wasmMemory && wasmMemory.buffer);
    diag.setGeometry({ placeholderCalls });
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
  if (task.type === 'bench-probe') {
    // 吞吐探针：固定时长纯计算，回执 ops/s —— 判 H3（iOS 解释器吞吐是否是真凶）与 H6（心跳在主线程侧采集）。
    // 与 spin-probe 同一循环体（getVolume 纯计算），但改为按【时长】停止并回执吞吐：
    // 两端机型单次调用耗时不可比，可比的是 ops·s⁻¹（不同手机各跑一次即可算比值）。
    // 零显式分配、零形状注册 —— 刻意与 churn 探针分离「执行模型」与「分配量」
    // （getBoundingBox/getShapeType 会在 embind 侧产出对象/字符串，见 BENCH_CALLS 注释）
    //
    // call：可切换被测内核调用。用来判别「iOS 上所有 embind 调用都慢」还是「只有 GProp 那类慢」——
    // 1.STEP 实测 measure（5 个调用）比值 28.8×，与 bench 纯 getVolume 的 38.7× 同量级，
    // 但无法区分这 38.7× 是「调用开销」还是「GProp 浮点积分本身」。
    // getBoundingBox 会返回 embind 对象（每次迭代泄漏一个），与其余「零分配」的调用不同类，单独看。
    try {
      const ms = Math.max(500, Math.min(60000, task.ms || 3000));
      // 未知调用直接报错，不静默回退到 getVolume：主线程的选择器与本白名单是两处独立清单，
      // 一旦漂移，静默回退会让「我选了形状类型」却测了体积 —— 测错东西但不报错最难查。
      if (task.call && !BENCH_CALLS[task.call]) {
        post({ type: 'error', id: task.id, stage: 'bench-probe', message: '未知被测调用：' + task.call });
        return;
      }
      const call = task.call || 'getVolume';
      // 计时器精度自检：连续两次 Date.now() 差值为 0 说明计时器被降频/粗化，
      // 此时 elapsedMs 系统性偏小 → ops/s 会被高估。必须与 ops/s 一起解读，不可单独引用。
      let zeroDiffs = 0;
      let minDiff = Infinity;
      const SAMPLES = 400;
      for (let i = 0; i < SAMPLES; i++) {
        const a = Date.now();
        const b = Date.now();
        const d = b - a;
        if (d === 0) zeroDiffs++;
        else if (d < minDiff) minDiff = d;
      }
      const tImp = Date.now();
      let shapeId = null;
      try { shapeId = kernel.importStep(task.text); } catch (e) { shapeId = null; }
      if (shapeId == null) {
        post({ type: 'error', id: task.id, stage: 'bench-probe', message: 'bench 前置 import 失败' });
        return;
      }
      const importMs = Date.now() - tImp;
      const invoke = call === 'getBoundingBox'
        ? function () { return kernel.getBoundingBox(shapeId, false); }
        : call === 'noop'
          // 对照组：故意什么都不做，只让循环骨架与两次 Date.now() 转起来。
          // 前置 importStep 照常执行（importMs 保留），使各档之间只有「循环体」这一个变量。
          ? function () { /* 对照组：不碰 wasm */ }
          : function () { return kernel[call](shapeId); };
      const benchDiag = createDiag({ scope: 'worker', runId: 'bench-' + task.id });
      const t0 = Date.now();
      let it = 0, lastReport = 0, lastCp = 0;
      // 运行内吞吐曲线：每 250 ms 记一个「累计 μs/op」点。
      // 1s/3s/10s 三档的盲区是 iOS 10 秒只跑 275 次 —— 跨档看不出分层编译，
      // 因为每档都是各自独立进程的稳态值。曲线则能看出**同一次运行内**吞吐有没有爬升。
      const checkpoints = [];
      while (Date.now() - t0 < ms) {
        invoke();
        it++;
        const el = Date.now() - t0;
        if (el - lastCp >= 250) {
          lastCp = el;
          checkpoints.push({ it, ms: el, usPerOp: Math.round((el * 1000 / it) * 10) / 10 });
        }
        if (el - lastReport >= 2000) { lastReport = el; post({ type: 'progress', id: task.id, stage: 'bench:' + Math.round(el / 1000) + 's' }); }
      }
      const elapsedMs = Date.now() - t0;
      // 末点必记：循环退出后不再走上面的采样分支，最后一段没有点就没有曲线末端。
      if (it > 0) checkpoints.push({ it, ms: elapsedMs, usPerOp: Math.round((elapsedMs * 1000 / it) * 10) / 10 });
      try { kernel.releaseAll(); } catch (_) {}
      const bench = {
        ms,
        call,
        elapsedMs,
        iterations: it,
        opsPerSec: elapsedMs > 0 ? (it * 1000 / elapsedMs) : null,
        avgUsPerOp: it > 0 ? (elapsedMs * 1000 / it) : null,
        timerZeroDiffRatio: zeroDiffs / SAMPLES,
        timerResolutionMs: minDiff === Infinity ? null : minDiff,
        importMs,
        kernelReadyWasmBytes,
        wasmBytes: wasmMemory ? wasmMemory.buffer.byteLength : null,
        sampleHash: hashText(task.text || ''),
        checkpoints,
      };
      benchDiag.setGeometry({ placeholderCalls });
      benchDiag.setMemory('wasm', wasmMemory && wasmMemory.buffer);
      benchDiag.setBench(bench);
      post({ type: 'stage-result', id: task.id, stage: 'bench-ok', stats: bench, diagnostics: benchDiag.toJSON() });
    } catch (e) {
      post({ type: 'error', id: task.id, stage: 'bench-probe', message: decodeError(e) });
    }
    return;
  }
  if (task.type === 'spin-probe') {
    // G3 实验：纯 wasm 计算（几乎不分配）持续 N 秒 —— 区分「时长/Watchdog」与「分配次数/原生泄漏」
    try {
      let shapeId = null;
      try { shapeId = kernel.importStep(task.text); } catch (e) { shapeId = null; }
      if (shapeId == null) {
        post({ type: 'error', id: task.id, stage: 'spin-probe', message: 'spin 前置 import 失败' });
        return;
      }
      const seconds = Math.max(1, Math.min(120, task.seconds || 20));
      const t0 = Date.now();
      let it = 0, lastReport = 0;
      while (Date.now() - t0 < seconds * 1000) {
        kernel.getVolume(shapeId); // 纯计算，无显式分配
        it++;
        const el = Date.now() - t0;
        if (el - lastReport >= 2000) { lastReport = el; post({ type: 'progress', id: task.id, stage: 'spin:' + Math.round(el / 1000) + 's', wasmBytes: wasmMemory ? wasmMemory.buffer.byteLength : null }); }
      }
      try { kernel.releaseAll(); } catch (_) {}
      post({ type: 'stage-result', id: task.id, stage: 'spin-ok', stats: { seconds, iterations: it, ms: Date.now() - t0 } });
    } catch (e) {
      post({ type: 'error', id: task.id, stage: 'spin-probe', message: decodeError(e) });
    }
    return;
  }
  if (task.type === 'churn-probe') {
    // vector.delete() 不释放 getSubShapes 注册的 arena 句柄；保留模式仅用于对照旧探针。
    const mode = task.mode === 'retain' ? 'retain' : 'release';
    const stats = { mode, iterations: 0, sampleHash: hashText(task.text || ''), checkpoints: [],
      nativeProcessBytes: null, allocatorLiveBytes: null, allocatorFreeBytes: null, allocatorLargestFreeBlock: null };
    const t0 = Date.now();
    const snapshot = () => ({ iterations: stats.iterations, ms: Date.now() - t0,
      wasmBytes: wasmMemory ? wasmMemory.buffer.byteLength : null, shapeCount: kernel.getShapeCount() });
    try {
      const shapeId = kernel.importStep(task.text);
      const total = Math.max(1000, Math.min(2000000, task.iterations || 200000));
      // timeBudgetMs：按【时长】停止（两端可比）。不传时行为与旧探针完全一致（按迭代数）。
      // 固定 200,000 次在两端的含义完全不同：慢的一端远达不到，快的一端几毫秒就跑完。
      const timeBudgetMs = task.timeBudgetMs ? Math.max(1000, Math.min(300000, task.timeBudgetMs)) : null;
      stats.timeBudgetMs = timeBudgetMs;
      const interval = Math.max(8192, Math.ceil(total / 32));
      stats.before = snapshot();
      const checkpoint = () => {
        const point = snapshot();
        stats.checkpoints.push(point);
        post({ type: 'progress', id: task.id, stage: 'churn:' + stats.iterations,
          mode, iterations: point.iterations, elapsedMs: point.ms,
          shapeCount: point.shapeCount, wasmBytes: point.wasmBytes, total });
        if (mode === 'release' && point.shapeCount !== stats.before.shapeCount) {
          throw new Error('子形状未完全释放，终止诊断');
        }
      };
      checkpoint();
      let lastTickAt = 0;
      for (let i = 0; i < total; i++) {
        const v = kernel.getSubShapes(shapeId, 'edge');
        try {
          const n = v.size();
          if (mode === 'release') for (let j = 0; j < n; j++) kernel.release(v.get(j));
        } finally { v.delete(); }
        stats.iterations = i + 1;
        const el = Date.now() - t0;
        // 时长预算下额外按 2s 打点：进程若在中途被杀，轨迹要停在「最后达到的时长」
        const byTime = timeBudgetMs != null && el - lastTickAt >= 2000;
        if (stats.iterations % interval === 0 || byTime || stats.iterations === total) {
          lastTickAt = el;
          checkpoint();
        }
        if (timeBudgetMs != null && el >= timeBudgetMs) { stats.stoppedBy = 'time'; break; }
      }
      stats.beforeReleaseAll = snapshot();
      kernel.releaseAll();
      stats.afterReleaseAll = snapshot();
      stats.ms = Date.now() - t0;
      if (stats.afterReleaseAll.shapeCount !== 0) throw new Error('内核形状未清空，终止诊断');
      post({ type: 'stage-result', id: task.id, stage: 'churn-ok', stats,
        wasmBytes: stats.afterReleaseAll.wasmBytes, shapeCount: stats.afterReleaseAll.shapeCount, mode });
    } catch (e) {
      stats.ms = Date.now() - t0;
      try { stats.failure = snapshot(); } catch (_) {}
      try { kernel.releaseAll(); } catch (_) {}
      post({ type: 'error', id: task.id, stage: 'churn-probe', message: decodeError(e), stats, mode,
        wasmBytes: stats.failure ? stats.failure.wasmBytes : null,
        shapeCount: stats.failure ? stats.failure.shapeCount : null });
    }
    return;
  }
  if (task.type === 'grow-probe') {
    // D1 实验：绕过 OCCT 直接增长线性内存（此时旧 HEAP 视图失效，探针后必须终止本 Worker）。
    // 每步 touch 新页并把 grow:<N>MB 报给主线程持久化 —— 若进程在此死亡，轨迹停在最后达到的 MB。
    try {
      const stepPages = 2048; // 32MB
      const targetMB = Math.max(48, Math.min(1024, task.targetMB || 256));
      let touched = wasmMemory.buffer.byteLength;
      let mb = touched / 1048576;
      while (mb < targetMB) {
        wasmMemory.grow(stepPages);
        const b = new Uint8Array(wasmMemory.buffer);
        for (let p = touched; p < b.length; p += 65536) b[p] = 1; // 每页写 1 字节使其驻留
        touched = b.length;
        mb = touched / 1048576;
        post({ type: 'progress', id: task.id, stage: 'grow:' + Math.round(mb) + 'MB', wasmBytes: wasmMemory ? wasmMemory.buffer.byteLength : null });
      }
      post({ type: 'stage-result', id: task.id, stage: 'grow-ok', stats: { mb: Math.round(mb) }, diagnostics: (() => {
        const d = createDiag({ scope: 'worker', runId: 'grow-' + task.id });
        d.setMemory('wasm', wasmMemory.buffer);
        return d.toJSON();
      })() });
    } catch (e) {
      post({ type: 'error', id: task.id, stage: 'grow-probe', message: 'grow 失败 @' + (wasmMemory.buffer.byteLength / 1048576).toFixed(0) + 'MB: ' + decodeError(e) });
    }
    return;
  }
  if (task.type === 'stage-guard-ack') {
    // 主线程已持久化「即将进入某阶段」→ 放行同步调用
    const f = pendingGuards.get(task.id + ':' + task.stage);
    if (f) f();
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
