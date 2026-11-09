// worker-lifecycle-test.cjs — 用可控的 Worker / Embind 替身验证资源生命周期协议。
// 不加载真实 wasm（真实集成测试见 tools/wasm-leak-test.mjs 与 DevTools 自动化）。
// 用法: node tools/worker-lifecycle-test.cjs
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const MP = path.join(ROOT, 'miniprogram');

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  PASS ' + name); }
  else { fail++; console.log('  FAIL ' + name + (extra !== undefined ? ' :: ' + JSON.stringify(extra) : '')); }
}
function waitFor(pred, ms) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const iv = setInterval(() => {
      let v = null;
      try { v = pred(); } catch (e) { v = null; }
      if (v) { clearInterval(iv); resolve(v); }
      else if (Date.now() - t0 > (ms || 3000)) { clearInterval(iv); reject(new Error('waitFor timeout')); }
    }, 4);
  });
}

// ══════════════════════════════════════════════════════════════
// 1) parse-worker：Embind 对象所有权与异常收尾
// ══════════════════════════════════════════════════════════════
const mem = new WebAssembly.Memory({ initial: 4 });
{
  const f = new Float32Array(mem.buffer, 0, 9);
  for (let i = 0; i < 9; i++) f[i] = i + 0.5;
  const n = new Float32Array(mem.buffer, 36, 9);
  for (let i = 0; i < 9; i++) n[i] = 1;
  const idx = new Uint32Array(mem.buffer, 72, 3);
  idx[0] = 0; idx[1] = 1; idx[2] = 2;
}

function makeKernel() {
  const state = {
    created: [], deleted: [], events: [], errors: [], calls: {},
    releaseAll: 0, failMethod: null, failAfter: -1, meshPlan: [3], meshCalls: 0, badPosPtr: false,
    busyLoops: 0, spinAcc: 0,
  };
  // 让单次调用可控地变慢：替身默认太快，长时预算类探针的夹具会「跑满迭代上限但没到时长」，
  // 于是测到的是次数语义而不是时长语义（判据空转）。
  function busy() {
    const n = state.busyLoops;
    if (!n) return;
    for (let b = 0; b < n; b++) state.spinAcc = (state.spinAcc + b) | 0;
  }
  function call(m) {
    state.calls[m] = (state.calls[m] || 0) + 1;
    if (state.failMethod === m && state.calls[m] === state.failAfter) throw new Error('injected failure in ' + m);
  }
  function owned(kind, proto) {
    const obj = Object.assign({}, proto);
    state.created.push(kind); state.events.push('create:' + kind);
    obj.delete = function () {
      if (obj.__deleted) { state.errors.push('double-delete:' + kind); throw new Error('double delete ' + kind); }
      obj.__deleted = true; state.deleted.push(kind); state.events.push('delete:' + kind);
    };
    return obj;
  }
  function vec(vals) { return owned('vector', { size: () => vals.length, get: (i) => vals[i] }); }
  function mesh() {
    state.meshCalls++;
    const idxCount = state.meshPlan[Math.min(state.meshCalls - 1, state.meshPlan.length - 1)];
    return owned('mesh', {
      positionCount: 9, normalCount: 9, indexCount: idxCount, faceGroupCount: 0,
      getPositionsPtr: () => (state.badPosPtr ? (1 << 20) : 0),
      getNormalsPtr: () => 36,
      getIndicesPtr: () => 72,
      getFaceGroupsPtr: () => 0,
    });
  }
  const kernel = {
    importStep() { call('importStep'); state.shapeCount = 1; return 1; },
    fromBREP() { call('fromBREP'); return 1; },
    getShapeType() { return 'solid'; },
    getVolume() { return 6000; },
    getSurfaceArea() { return 2200; },
    getLength() { return 480; },
    getBoundingBox() { return { xmin: 0, ymin: 0, zmin: 0, xmax: 10, ymax: 20, zmax: 30 }; },
    getSubShapes(id, kind) {
      call('getSubShapes');
      busy();
      state.shapeCount = (state.shapeCount || 0) + (kind === 'edge' ? 2 : 1);
      if (kind === 'edge') return owned('edges', { size: () => 2, get: (i) => 10 + i });
      return owned('faces', { size: () => 1, get: () => 20 });
    },
    curveType() { return 'circle'; },
    curveLength() { return 10; },
    curveIsClosed() { return false; },
    curveParameters() { call('curveParameters'); return vec([0, 1]); },
    curvePointAtParam(eid, t) { call('curvePointAtParam'); return vec([t, t, t]); },
    surfaceType() { return 'plane'; },
    hashCode() { return 7; },
    tessellate() { call('tessellate'); return mesh(); },
    tessellateRelative() { call('tessellateRelative'); return mesh(); },
    release() { call('release'); state.shapeCount--; },
    getShapeCount() { return state.shapeCount || 0; },
    releaseAll() { state.releaseAll++; state.shapeCount = 0; },
  };
  return { kernel, state };
}

let KERNEL = null;
function FakeKernelCtor() {
  const k = makeKernel();
  KERNEL = k;
  return k.kernel;
}

const messages = [];
let workerOnMessage = null;
global.worker = {
  onMessage(fn) { workerOnMessage = fn; },
  postMessage(o) {
    messages.push(o);
    // 模拟主线程的护栏回执：收到 stage-guard 立即 ack（避免测试等待 1.5s 兜底）
    if (o && o.type === 'stage-guard') {
      setTimeout(() => {
        if (workerOnMessage) workerOnMessage({ type: 'stage-guard-ack', id: o.id, stage: o.stage });
      }, 0);
    }
  },
};
global.WXWebAssembly = {
  Global: function Global(desc, val) { this.value = val; },
  instantiate: async function (p) {
    if (String(p).indexOf('secondary') >= 0) return { instance: { exports: {} } };
    return { instance: { exports: { __indirect_function_table: { get: () => function () {} }, memory: mem } } };
  },
};

(async () => {
  console.log('== parse-worker lifecycle ==');
  // 注入 glue 替身（跳过真实 wasm 实例化，但让 initKernel 设置 wasmMemory）
  //
  // ⚠️ 替身必须盖住 parse-worker **实际** require 的那个模块。
  // 7acf336（命名版 primary）起 worker 改用 './lib/occt-wasm.js'，而替身仍钉在
  // glue.js 上 —— 替身静默失效，真 wasm 路径被触发，ready 永远不来，
  // 表现为最前面那句「worker 注册 onMessage」之后的 waitFor timeout。
  // 症状离病因很远，所以这里把两条路径都盖住：换哪个文件名都不会再悄悄失效。
  const GLUE_MODULES = ['workers/lib/occt-wasm.js', 'workers/lib/glue.js'];
  function installGlueStub(exports) {
    for (const rel of GLUE_MODULES) {
      let p;
      try { p = require.resolve(path.join(MP, rel)); } catch (_) { continue; } // 文件不存在就跳过
      require.cache[p] = { id: p, filename: p, loaded: true, children: [], paths: [], exports };
    }
  }
  installGlueStub(async function fakeFactory(arg) {
    await new Promise((resolve) => { arg.instantiateWasm({}, (inst) => resolve(inst)); });
    return { OcctKernel: FakeKernelCtor };
  });
  delete require.cache[require.resolve(path.join(MP, 'workers/parse-worker.js'))];
  require(path.join(MP, 'workers/parse-worker.js'));
  ok('worker 注册 onMessage', typeof workerOnMessage === 'function');

  workerOnMessage({ type: 'init' });
  await waitFor(() => messages.find((m) => m.type === 'ready'));
  ok('init 完成并 ready', !!messages.find((m) => m.type === 'ready'));

  function sendParse(id, extra) {
    const task = { type: 'parse', id, method: 'fromBREP', text: 'ISO-10303-21;', wire: 'typed', linearDeflection: 0.1, angularDeflection: 0.5 };
    if (extra) Object.assign(task, extra);
    workerOnMessage(task);
  }
  function reset() { messages.length = 0; }

  // 成功路径
  reset();
  KERNEL.state.meshPlan = [3];
  sendParse(1);
  const result = await waitFor(() => messages.find((m) => m.type === 'result'));
  ok('成功解析返回 result', result.id === 1);
  ok('mesh 数据长度正确', result.mesh.positions.length === 9 && result.mesh.indices.length === 3, {
    p: result.mesh.positions.length, i: result.mesh.indices.length,
  });
  ok('拥有对象全部释放', KERNEL.state.created.length === KERNEL.state.deleted.length && KERNEL.state.deleted.length > 0, {
    created: KERNEL.state.created.length, deleted: KERNEL.state.deleted.length,
  });
  ok('无双重删除', KERNEL.state.errors.length === 0, KERNEL.state.errors);
  ok('成功路径执行 releaseAll', KERNEL.state.releaseAll >= 1);
  ok('诊断含对象计数且存活归零', (() => {
    const d = result.diagnostics;
    if (!d || !d.objects) return false;
    const live = Object.values(d.objects.live).reduce((a, b) => a + b, 0);
    return live === 0;
  })(), result.diagnostics && result.diagnostics.objects);
  ok('诊断含样本哈希', typeof result.diagnostics.geometry.sampleHash === 'string'
    && result.diagnostics.geometry.sampleHash.indexOf('fnv1a-') === 0, result.diagnostics.geometry);
  ok('诊断含跳板计数', result.diagnostics.geometry.placeholderCalls === 0, result.diagnostics.geometry);
  ok('护栏覆盖全部同步 OCCT 阶段', (() => {
    const guards = messages.filter((m) => m.type === 'stage-guard').map((m) => m.stage);
    return ['import', 'measure', 'edges', 'faces', 'tessellate'].every((s) => guards.indexOf(s) >= 0);
  })(), messages.filter((m) => m.type === 'stage-guard'));

  // stopAfter 提前收尾（诊断实验 B2）
  reset();
  sendParse(11, { stopAfter: 'import' });
  const early = await waitFor(() => messages.find((m) => m.type === 'stage-result'));
  ok('stopAfter=import → stage-result', early.stage === 'import' && !!early.stats, early.stage);
  ok('stopAfter 后拥有对象全部释放', KERNEL.state.created.length === KERNEL.state.deleted.length, {
    created: KERNEL.state.created.length, deleted: KERNEL.state.deleted.length,
  });

  // statsOnly（诊断实验 B4）：只回统计，不传大数组
  reset();
  sendParse(12, { statsOnly: true });
  const statsResult = await waitFor(() => messages.find((m) => m.type === 'result'));
  ok('statsOnly 结果不带大数组', statsResult.statsOnly === true
    && statsResult.mesh.positionBytes === 36 && statsResult.mesh.indexBytes === 12
    && statsResult.mesh.positions === undefined && statsResult.edges === null, statsResult.mesh);
  ok('statsOnly 拥有对象全部释放', KERNEL.state.created.length === KERNEL.state.deleted.length);

  // 异常/重网格化/拷贝失败用例：重建 worker，用记录全部实例的 glue 替身
  const kernels = [];
  installGlueStub(async function fakeFactory(arg) {
    await new Promise((resolve) => { arg.instantiateWasm({}, (inst) => resolve(inst)); });
    return {
      OcctKernel: function () {
        const k = makeKernel();
        kernels.push(k);
        return k.kernel;
      },
    };
  });
  delete require.cache[require.resolve(path.join(MP, 'workers/parse-worker.js'))];
  messages.length = 0;
  require(path.join(MP, 'workers/parse-worker.js'));
  workerOnMessage({ type: 'init' });
  await waitFor(() => messages.find((m) => m.type === 'ready'));
  const K = kernels[kernels.length - 1];

  // 采样失败
  reset();
  K.state.failMethod = 'curvePointAtParam';
  K.state.failAfter = 3;
  sendParse(2);
  const err1 = await waitFor(() => messages.find((m) => m.type === 'error'));
  ok('采样异常 → error 且带 stage', !!err1.stage, { stage: err1.stage });
  ok('采样异常后拥有对象全部释放', K.state.created.length === K.state.deleted.length, {
    created: K.state.created.length, deleted: K.state.deleted.length,
  });
  ok('采样异常后无双重删除', K.state.errors.length === 0, K.state.errors);
  ok('采样异常后执行 releaseAll', K.state.releaseAll >= 1);

  // 重网格化：旧网格先删，新网格后建
  reset();
  K.state.failMethod = null;
  K.state.meshPlan = [1200003, 3];
  K.state.events.length = 0;
  K.state.created.length = 0; K.state.deleted.length = 0;
  sendParse(3);
  const result3 = await waitFor(() => messages.find((m) => m.type === 'result' || m.type === 'error'));
  ok('重网格化成功返回 result', result3.type === 'result');
  const meshCreates = K.state.events.filter((e) => e === 'create:mesh');
  const firstMeshDelete = K.state.events.indexOf('delete:mesh');
  const secondMeshCreate = K.state.events.lastIndexOf('create:mesh');
  ok('重网格化创建 2 个网格', meshCreates.length === 2, meshCreates.length);
  ok('旧网格在新网格创建前释放', firstMeshDelete >= 0 && firstMeshDelete < secondMeshCreate, {
    firstMeshDelete, secondMeshCreate, events: K.state.events,
  });
  ok('重网格化后拥有对象全部释放', K.state.created.length === K.state.deleted.length, {
    created: K.state.created.length, deleted: K.state.deleted.length,
  });

  // 网格拷贝失败：必须报错而非静默返回空数组
  reset();
  K.state.meshPlan = [3];
  K.state.badPosPtr = true;
  sendParse(4);
  const err4 = await waitFor(() => messages.find((m) => m.type === 'error' || m.type === 'result'));
  ok('网格指针越界 → 报错（不静默成功）', err4.type === 'error' && /positions/.test(err4.message), err4.type);
  ok('拷贝失败后拥有对象全部释放', K.state.created.length === K.state.deleted.length, {
    created: K.state.created.length, deleted: K.state.deleted.length,
  });
  K.state.badPosPtr = false;

  // churn 探针（D3）：小形状上循环分配/释放
  reset();
  workerOnMessage({ type: 'churn-probe', id: 31, text: 'ISO-10303-21;', iterations: 2000 });
  const churnRes = await waitFor(() => messages.find((m) => m.type === 'stage-result' || (m.type === 'error' && m.stage === 'churn-probe')));
  ok('churn-probe → churn-ok', churnRes.type === 'stage-result' && churnRes.stage === 'churn-ok' && churnRes.stats.iterations === 2000, churnRes);
  ok('churn 完整释放句柄：每个检查点仅留根形状', churnRes.stats.mode === 'release'
    && churnRes.stats.checkpoints.every((p) => p.shapeCount === 1) && churnRes.stats.afterReleaseAll.shapeCount === 0, churnRes.stats);
  ok('churn 不把循环数当 malloc 次数或原生内存', churnRes.stats.nativeProcessBytes === null && churnRes.stats.allocatorLiveBytes === null);
  ok('churn 进度上报', messages.some((m) => m.type === 'progress' && /^churn:\d+$/.test(m.stage)),
    messages.filter((m) => m.type === 'progress').map((m) => m.stage).slice(-3));

  reset();
  workerOnMessage({ type: 'churn-probe', id: 33, text: 'ISO-10303-21;', iterations: 2000, mode: 'retain' });
  const retained = await waitFor(() => messages.find((m) => m.type === 'stage-result'));
  ok('旧探针对照保留句柄，最终仍清空', retained.stats.beforeReleaseAll.shapeCount === 4001 && retained.stats.afterReleaseAll.shapeCount === 0, retained.stats);

  reset();
  K.state.failMethod = 'release'; K.state.failAfter = (K.state.calls.release || 0) + 1;
  const deletedBefore = K.state.deleted.length;
  workerOnMessage({ type: 'churn-probe', id: 34, text: 'ISO-10303-21;', iterations: 1000 });
  const failedChurn = await waitFor(() => messages.find((m) => m.type === 'error'));
  ok('句柄释放异常时 vector 仍删除、arena 清空、报告保留', K.state.deleted.length === deletedBefore + 1
    && K.kernel.getShapeCount() === 0 && failedChurn.stats.failure.shapeCount === 3, failedChurn);
  K.state.failMethod = null;

  // churn 按时长停止（timeBudgetMs）：与 spin 同时长对照，区分「时间性终止」与「分配次数」。
  // 必须让时长预算先于迭代上限生效：替身 200 万次仅需 ~0.5s，故用 busyLoops 把单次调用拖慢。
  reset();
  K.state.busyLoops = 2000;
  workerOnMessage({ type: 'churn-probe', id: 36, text: 'ISO-10303-21;', iterations: 2000000, mode: 'release', timeBudgetMs: 1000 });
  const churnTimed = await waitFor(() => messages.find((m) => m.type === 'stage-result' || (m.type === 'error' && m.stage === 'churn-probe')), 30000);
  K.state.busyLoops = 0;
  ok('churn-by-time 按时长停止并回执 stoppedBy=time',
    churnTimed.type === 'stage-result' && churnTimed.stats.stoppedBy === 'time'
    && churnTimed.stats.timeBudgetMs === 1000, churnTimed.stats);
  ok('churn-by-time 未跑满迭代上限（证明是时长而非次数终止）',
    churnTimed.type === 'stage-result' && churnTimed.stats.iterations < 2000000, churnTimed.stats && churnTimed.stats.iterations);
  ok('churn-by-time 时长模式仍逐 2s/检查点打点（进程中途被杀时轨迹停在最后时长）',
    churnTimed.type === 'stage-result' && churnTimed.stats.checkpoints.length >= 2, churnTimed.stats && churnTimed.stats.checkpoints.length);

  // 不传 timeBudgetMs 时保持旧的按迭代数语义（回归安全：P1 协议依赖 mem-churn 行为不变）
  reset();
  workerOnMessage({ type: 'churn-probe', id: 37, text: 'ISO-10303-21;', iterations: 2000, mode: 'release' });
  const churnLegacy = await waitFor(() => messages.find((m) => m.type === 'stage-result' || (m.type === 'error' && m.stage === 'churn-probe')), 20000);
  ok('churn 不传 timeBudgetMs → 无 stoppedBy，按迭代数跑满（回归安全）',
    churnLegacy.type === 'stage-result' && churnLegacy.stats.iterations === 2000
    && churnLegacy.stats.timeBudgetMs === null && churnLegacy.stats.stoppedBy === undefined, churnLegacy.stats);

  // spin 探针（G3）：纯计算持续 N 秒
  reset();
  workerOnMessage({ type: 'spin-probe', id: 32, text: 'ISO-10303-21;', seconds: 1 });
  const spinRes = await waitFor(() => messages.find((m) => m.type === 'stage-result' || (m.type === 'error' && m.stage === 'spin-probe')), 10000);
  ok('spin-probe → spin-ok', spinRes.type === 'stage-result' && spinRes.stage === 'spin-ok' && spinRes.stats.iterations > 0, spinRes);

  // bench 探针：固定时长纯计算 → ops/s（判 H3）+ 主线程心跳在桥侧（判 H6）
  // 用 2500ms：进度按 2s 打点，时长短于 2s 的探针不会产生任何进度行（那是对的，不是缺陷）
  reset();
  workerOnMessage({ type: 'bench-probe', id: 35, text: 'ISO-10303-21;', ms: 2500 });
  const benchRes = await waitFor(() => messages.find((m) => m.type === 'stage-result' || (m.type === 'error' && m.stage === 'bench-probe')), 10000);
  ok('bench-probe → bench-ok', benchRes.type === 'stage-result' && benchRes.stage === 'bench-ok' && benchRes.stats.iterations > 0, benchRes);
  ok('bench 回执 ops/s 与平均单次耗时（两端可比量）',
    typeof benchRes.stats.opsPerSec === 'number' && benchRes.stats.opsPerSec > 0
    && typeof benchRes.stats.avgUsPerOp === 'number' && benchRes.stats.avgUsPerOp > 0, benchRes.stats);
  ok('bench 计时器精度自检字段齐备（ops/s 需与之一起解读）',
    typeof benchRes.stats.timerZeroDiffRatio === 'number' && benchRes.stats.timerZeroDiffRatio >= 0
    && benchRes.stats.timerZeroDiffRatio <= 1, benchRes.stats);
  ok('bench 记录 kernel-ready 时刻 wasm 字节数（区分实例化占用与解析增长）',
    typeof benchRes.stats.kernelReadyWasmBytes === 'number' && benchRes.stats.kernelReadyWasmBytes > 0, benchRes.stats);
  ok('bench 进度按 bench:<N>s 上报（进程中途被杀时轨迹停在最后时长）',
    messages.some((m) => m.type === 'progress' && /^bench:\d+s$/.test(m.stage)),
    messages.filter((m) => m.type === 'progress').map((m) => m.stage));
  ok('bench 回执不含主线程心跳字段（心跳只能由桥侧合并）',
    !benchRes.stats.heartbeat, Object.keys(benchRes.stats || {}));
  ok('bench diagnostics 带 bench 字段',
    !!(benchRes.diagnostics && benchRes.diagnostics.bench && benchRes.diagnostics.bench.opsPerSec > 0),
    benchRes.diagnostics && benchRes.diagnostics.bench);

  // grow 探针（D1）：绕过 OCCT 直接增长线性内存
  reset();
  workerOnMessage({ type: 'grow-probe', id: 30, targetMB: 1 });
  const growRes = await waitFor(() => messages.find((m) => m.type === 'stage-result' || (m.type === 'error' && m.stage === 'grow-probe')));
  ok('grow-probe → grow-ok', growRes.type === 'stage-result' && growRes.stage === 'grow-ok' && growRes.stats.mb >= 48, growRes);
  ok('grow 进度逐级上报', messages.some((m) => m.type === 'progress' && /^grow:\d+MB$/.test(m.stage)),
    messages.filter((m) => m.type === 'progress').map((m) => m.stage));

  // dispose 回执
  reset();
  workerOnMessage({ type: 'dispose', closeId: 99 });
  const closed = messages.find((m) => m.type === 'closed');
  ok('dispose 回执带 closeId', !!closed && closed.closeId === 99, closed);

  // ══════════════════════════════════════════════════════════════
  // 2) worker-bridge：状态机 / 关闭 / 超时 / 迟到消息
  // ══════════════════════════════════════════════════════════════
  console.log('== bridge lifecycle ==');
  delete require.cache[require.resolve(path.join(MP, 'core/worker-bridge.js'))];
  const { createBridge } = require(path.join(MP, 'core/worker-bridge.js'));

  function makeFakeWorker() {
    const w = {
      listeners: [], posted: [], terminated: false,
      onMessage(fn) { w.listeners.push(fn); },
      postMessage(msg) { if (w.throwOn) throw new Error('postMessage failed'); w.posted.push(msg); if (w.autoRespond) w.autoRespond(msg, w); },
      terminate() { w.terminated = true; },
      emit(obj) { w.listeners.forEach((fn) => { try { fn(obj); } catch (e) { console.error('!!! onMessage 抛出（否则表现为「探针永不 settle」的静默挂起）:', (e && e.stack) || e); } }); },
    };
    return w;
  }

  // worker 分包（AGENTS 约束 #14）：createWorker 之前必须先 preDownloadSubpackage。
  // 替身里缺这一项 ⇒ core/worker-pkg.js 直接 reject ⇒ 本段每个 ensureReady 都会炸，
  // 于是整段「bridge lifecycle」连同护栏 R4 全部**静默失效**（断言跑不到 = 假绿）。
  const withWorkerPkg = (wx) => Object.assign({
    preDownloadSubpackage: (o) => { if (o && o.success) o.success({}); },
  }, wx);

  // 成功：ready → parse result → close(回执)
  {
    const fw = makeFakeWorker();
    fw.autoRespond = (msg, w) => {
      if (msg.type === 'init') setTimeout(() => w.emit({ type: 'ready', probe: { f32: [1.5, 2.5], ab: new ArrayBuffer(2) } }), 1);
      if (msg.type === 'parse') setTimeout(() => w.emit({ type: 'result', id: msg.id, edges: [{ index: 0, length: 1 }], diagnostics: { objects: { live: {} } } }), 1);
      if (msg.type === 'dispose') setTimeout(() => w.emit({ type: 'closed', closeId: msg.closeId }), 1);
    };
    global.wx = withWorkerPkg({ createWorker: () => fw });
    const bridge = createBridge();
    const ms = await bridge.ensureReady();
    ok('ensureReady 解析并探测 wire=typed', bridge.isReady() && bridge.getWire() === 'typed', { state: bridge.getState(), wire: bridge.getWire() });
    const res = await bridge.parse({ method: 'fromBREP', text: 'x' });
    ok('parse 返回结果', res && res.edges && res.edges.length === 1);
    ok('结果后缓存 edges 可供 getEdgeInfo', (await bridge.getEdgeInfo(0)).length === 1);
    ok('诊断已透传', !!bridge.getDiagnostics());
    await bridge.close();
    ok('close 后状态 closed 且已 terminate', bridge.getState() === 'closed' && fw.terminated, { state: bridge.getState(), term: fw.terminated });
    await bridge.close();
    ok('重复 close 安全', bridge.getState() === 'closed');
  }

  // 关闭拒绝未完成任务
  {
    const fw = makeFakeWorker();
    fw.autoRespond = (msg, w) => { if (msg.type === 'init') setTimeout(() => w.emit({ type: 'ready', probe: { f32: [1.5, 2.5], ab: new ArrayBuffer(2) } }), 1); };
    global.wx = withWorkerPkg({ createWorker: () => fw });
    const bridge = createBridge();
    await bridge.ensureReady();
    const p = bridge.parse({ method: 'fromBREP', text: 'x' });
    p.catch(() => {});
    await new Promise((r) => setTimeout(r, 5));
    await bridge.close();
    let rejected = null;
    try { await p; } catch (e) { rejected = e.message; }
    ok('close 拒绝未完成任务', rejected === '任务已取消', rejected);
  }

  // 发送失败
  {
    const fw = makeFakeWorker();
    fw.autoRespond = (msg, w) => { if (msg.type === 'init') setTimeout(() => w.emit({ type: 'ready', probe: { f32: [1.5, 2.5], ab: new ArrayBuffer(2) } }), 1); };
    fw.throwOn = false;
    global.wx = withWorkerPkg({ createWorker: () => fw });
    const bridge = createBridge();
    await bridge.ensureReady();
    fw.autoRespond = null;
    fw.throwOn = true;
    let rejected = null;
    try { await bridge.parse({ method: 'fromBREP', text: 'x' }); } catch (e) { rejected = e.message; }
    ok('发送失败 → 拒绝任务', /发送解析任务失败/.test(rejected || ''), rejected);
  }

  // 解析超时（压缩 setTimeout 延迟以快速验证收尾路径）
  {
    const fw = makeFakeWorker();
    fw.autoRespond = (msg, w) => { if (msg.type === 'init') setTimeout(() => w.emit({ type: 'ready', probe: { f32: [1.5, 2.5], ab: new ArrayBuffer(2) } }), 1); };
    global.wx = withWorkerPkg({ createWorker: () => fw });
    const bridge = createBridge();
    await bridge.ensureReady();
    const realSetTimeout = global.setTimeout;
    global.setTimeout = (fn, ms, ...rest) => realSetTimeout(fn, ms >= 1000 ? 10 : ms, ...rest);
    let rejected = null;
    try { await bridge.parse({ method: 'fromBREP', text: 'x' }); } catch (e) { rejected = e.message; }
    global.setTimeout = realSetTimeout;
    ok('解析超时 → 拒绝并终止 Worker', /解析超时/.test(rejected || '') && bridge.getState() === 'closed' && fw.terminated, {
      rejected, state: bridge.getState(), term: fw.terminated,
    });
  }

  // 护栏 R4：解析超时按平台取值 —— 让「我们自己的超时」先于系统杀进程触发
  {
    const runTimeoutCase = async (platform) => {
      const fw = makeFakeWorker();
      fw.autoRespond = (msg, w) => { if (msg.type === 'init') setTimeout(() => w.emit({ type: 'ready', probe: { f32: [1.5, 2.5], ab: new ArrayBuffer(2) } }), 1); };
      global.wx = withWorkerPkg({
        createWorker: () => fw,
        getDeviceInfo: () => ({ model: 'test', platform, system: 'sys' }),
        getAccountInfoSync: () => ({ miniProgram: { envVersion: 'develop' } }),
      });
      const bridge = createBridge();
      await bridge.ensureReady();
      // 记录实际配置的超时值，同时把真实等待压到 1ms 免得测试干等
      const realST = global.setTimeout;
      const delays = [];
      global.setTimeout = (f, ms, ...rest) => { delays.push(ms); return realST(f, 1, ...rest); };
      let rejected = null;
      try { await bridge.parse({ method: 'fromBREP', text: 'x' }); } catch (e) { rejected = e; }
      global.setTimeout = realST;
      return { delays, rejected, state: bridge.getState(), term: fw.terminated };
    };
    const ios = await runTimeoutCase('ios');
    const android = await runTimeoutCase('android');
    const devtools = await runTimeoutCase('devtools');
    ok('R4 iOS 解析超时 = 90s（与 Android 对齐）', ios.delays.indexOf(90000) >= 0, ios.delays);
    ok('R4 Android 解析超时 = 90s', android.delays.indexOf(90000) >= 0, android.delays);
    ok('R4 devtools/未知平台保留 120s 原值', devtools.delays.indexOf(120000) >= 0, devtools.delays);
    ok('R4 两端取值相等（旧的 25s 档已作废）',
      ios.delays.indexOf(25000) < 0 && android.delays.indexOf(25000) < 0
      && devtools.delays.indexOf(25000) < 0,
      { ios: ios.delays, android: android.delays, devtools: devtools.delays });
    ok('R4 iOS 不取 devtools 默认档（120s 只留给平台未知）', ios.delays.indexOf(120000) < 0, ios.delays);
    ok('R4 超时以可 catch 的错误码中止并终止 Worker（而非进程消失）',
      ios.rejected && /PARSE_BUDGET_EXCEEDED/.test(ios.rejected.message)
      && /解析超时/.test(ios.rejected.message) && ios.state === 'closed' && ios.term, ios.rejected && ios.rejected.message);
  }

  // 关闭后迟到消息忽略 + 进度监听清理
  {
    const fw = makeFakeWorker();
    fw.autoRespond = (msg, w) => {
      if (msg.type === 'init') setTimeout(() => w.emit({ type: 'ready', probe: { f32: [1.5, 2.5], ab: new ArrayBuffer(2) } }), 1);
      if (msg.type === 'dispose') setTimeout(() => w.emit({ type: 'closed', closeId: msg.closeId }), 1);
    };
    global.wx = withWorkerPkg({ createWorker: () => fw });
    const bridge = createBridge();
    await bridge.ensureReady();
    let progressHits = 0;
    bridge.onProgress(() => { progressHits++; });
    await bridge.close();
    fw.emit({ type: 'result', id: 12345 });
    fw.emit({ type: 'progress', stage: 'parse' });
    ok('关闭后迟到 result/progress 被忽略', progressHits === 0, progressHits);
  }

  // 初始化失败（fatal）→ 关闭且拒绝
  {
    const fw = makeFakeWorker();
    fw.autoRespond = (msg, w) => { if (msg.type === 'init') setTimeout(() => w.emit({ type: 'fatal', error: 'split instantiate failed: missing import function' }), 1); };
    global.wx = withWorkerPkg({ createWorker: () => fw });
    const bridge = createBridge();
    let rejected = null;
    try { await bridge.ensureReady(); } catch (e) { rejected = e; }
    ok('fatal → 拒绝初始化并归类', !!rejected && rejected.category === 'missing_import', rejected && rejected.category);
    ok('fatal 后 Worker 终止', fw.terminated);
  }

  // 阶段护栏：桥必须回执 ack（持久化失败也不能阻塞 Worker）
  {
    const fw = makeFakeWorker();
    fw.autoRespond = (msg, w) => { if (msg.type === 'init') setTimeout(() => w.emit({ type: 'ready', probe: { f32: [1.5, 2.5], ab: new ArrayBuffer(2) } }), 1); };
    global.wx = withWorkerPkg({ createWorker: () => fw });
    const bridge = createBridge();
    await bridge.ensureReady();
    fw.emit({ type: 'stage-guard', id: 1, stage: 'import', wasmBytes: 123 });
    await new Promise((r) => setTimeout(r, 10));
    const ack = fw.posted.find((m) => m.type === 'stage-guard-ack');
    ok('stage-guard 回执 ack', !!ack && ack.id === 1 && ack.stage === 'import', ack);
    await bridge.close();
  }

  // stage-result（诊断实验提前收尾）按结果完成解析任务
  {
    const fw = makeFakeWorker();
    fw.autoRespond = (msg, w) => {
      if (msg.type === 'init') setTimeout(() => w.emit({ type: 'ready', probe: { f32: [1.5, 2.5], ab: new ArrayBuffer(2) } }), 1);
      if (msg.type === 'parse') setTimeout(() => w.emit({ type: 'stage-result', id: msg.id, stage: 'import', stats: { sampleHash: 'x' } }), 1);
    };
    global.wx = withWorkerPkg({ createWorker: () => fw });
    const bridge = createBridge();
    await bridge.ensureReady();
    const r = await bridge.parse({ method: 'fromBREP', text: 'x', stopAfter: 'import' });
    ok('stage-result 完成解析任务', r.type === 'stage-result' && r.stage === 'import', r && r.type);
    await bridge.close();
  }

  // growProbe（D1）：桥发送探针并解析 stage-result
  {
    const fw = makeFakeWorker();
    fw.autoRespond = (msg, w) => {
      if (msg.type === 'init') setTimeout(() => w.emit({ type: 'ready', probe: { f32: [1.5, 2.5], ab: new ArrayBuffer(2) } }), 1);
      if (msg.type === 'grow-probe') setTimeout(() => {
        w.emit({ type: 'progress', id: msg.id, stage: 'grow:64MB' });
        w.emit({ type: 'stage-result', id: msg.id, stage: 'grow-ok', stats: { mb: 64 } });
      }, 1);
    };
    global.wx = withWorkerPkg({ createWorker: () => fw });
    const bridge = createBridge();
    await bridge.ensureReady();
    const r = await bridge.growProbe(256);
    const sent = fw.posted.find((m) => m.type === 'grow-probe');
    ok('growProbe 发送目标容量', !!sent && sent.targetMB === 256, sent);
    ok('growProbe 完成', r.stage === 'grow-ok' && r.stats && r.stats.mb === 64, r);
    await bridge.close();
  }

  // 错误轨迹携带 wasm 容量（真机进程死亡前的唯一内存证据）
  {
    const store = new Map();
    const fw = makeFakeWorker();
    fw.autoRespond = (msg, w) => { if (msg.type === 'init') setTimeout(() => w.emit({ type: 'ready', probe: { f32: [1.5, 2.5], ab: new ArrayBuffer(2) } }), 1); };
    global.wx = withWorkerPkg({
      createWorker: () => fw,
      getStorageSync: (k) => (store.has(k) ? store.get(k) : ''),
      setStorageSync: (k, v) => { store.set(k, v); },
      removeStorageSync: (k) => { store.delete(k); },
    });
    const diagCore = require(path.join(MP, 'core/diag.js'));
    diagCore.clearTrail();
    const bridge = createBridge();
    await bridge.ensureReady();
    const pr = bridge.parse({ method: 'fromBREP', text: 'x' });
    pr.catch(() => {});
    fw.emit({ type: 'progress', id: 1, stage: 'churn:8192', mode: 'release', iterations: 8192,
      elapsedMs: 3000, shapeCount: 1, wasmBytes: 33554432 });
    const checkpoint = diagCore.readTrail().find((x) => x.stage === 'churn:8192');
    ok('探针进度持久化容量、形状数、次数、耗时与模式', checkpoint && checkpoint.shapeCount === 1
      && checkpoint.iterations === 8192 && checkpoint.elapsedMs === 3000 && checkpoint.wasmBytes === 33554432
      && checkpoint.mode === 'release', checkpoint);
    fw.emit({ type: 'error', id: 1, stage: 'import', message: 'boom', diagnostics: { memory: { bytes: 123456 }, geometry: { placeholderCalls: 7654321 } } });
    let rejected = null;
    try { await pr; } catch (e) { rejected = e.message; }
    await bridge.close();
    const trail2 = diagCore.readTrail();
    const hit = trail2.find((x) => x.kind === 'error' && x.wasmBytes === 123456);
    const hit2 = trail2.find((x) => x.kind === 'error' && x.placeholderCalls === 7654321);
    ok('错误轨迹携带 wasm 容量', !!hit && rejected === 'boom', { hit, rejected });
    ok('错误轨迹携带跳板计数', !!hit2, hit2);
    diagCore.clearTrail();
    delete global.wx;
  }

  // churnProbe（D3）：桥发送探针并解析 stage-result
  {
    const fw = makeFakeWorker();
    fw.autoRespond = (msg, w) => {
      if (msg.type === 'init') setTimeout(() => w.emit({ type: 'ready', probe: { f32: [1.5, 2.5], ab: new ArrayBuffer(2) } }), 1);
      if (msg.type === 'churn-probe') setTimeout(() => {
        w.emit({ type: 'progress', id: msg.id, stage: 'churn:1000' });
        w.emit({ type: 'stage-result', id: msg.id, stage: 'churn-ok', stats: { iterations: msg.iterations } });
      }, 1);
    };
    global.wx = withWorkerPkg({ createWorker: () => fw });
    const bridge = createBridge();
    await bridge.ensureReady();
    const r = await bridge.churnProbe('x', 5000);
    const sent = fw.posted.find((m) => m.type === 'churn-probe');
    ok('churnProbe 默认完整释放', !!sent && sent.iterations === 5000 && sent.mode === 'release', sent);
    ok('churnProbe 完成', r.stage === 'churn-ok' && r.stats.iterations === 5000, r);
    await bridge.close();
  }

  // spinProbe（G3）：桥发送探针并解析 stage-result
  {
    const fw = makeFakeWorker();
    fw.autoRespond = (msg, w) => {
      if (msg.type === 'init') setTimeout(() => w.emit({ type: 'ready', probe: { f32: [1.5, 2.5], ab: new ArrayBuffer(2) } }), 1);
      if (msg.type === 'spin-probe') setTimeout(() => {
        w.emit({ type: 'progress', id: msg.id, stage: 'spin:2s' });
        w.emit({ type: 'stage-result', id: msg.id, stage: 'spin-ok', stats: { seconds: msg.seconds, iterations: 42 } });
      }, 1);
    };
    global.wx = withWorkerPkg({ createWorker: () => fw });
    const bridge = createBridge();
    await bridge.ensureReady();
    const r = await bridge.spinProbe('x', 3);
    const sent = fw.posted.find((m) => m.type === 'spin-probe');
    ok('spinProbe 发送参数', !!sent && sent.seconds === 3, sent);
    ok('spinProbe 完成', r.stage === 'spin-ok' && r.stats.iterations === 42, r);
    await bridge.close();
  }

  // ══════════════════════════════════════════════════════════════
  // 3) benchProbe + 主线程心跳：判 H6（iOS 上 Worker 是否真并行）
  // ══════════════════════════════════════════════════════════════
  // 记录活跃 interval 数量：心跳定时器若泄漏到下一次探针，maxGapMs 就成了假证据。
  function trackIntervals() {
    const realSI = global.setInterval, realCI = global.clearInterval;
    const live = new Set();
    global.setInterval = (fn, ms, ...rest) => { const h = realSI(fn, ms, ...rest); live.add(h); return h; };
    global.clearInterval = (h) => { live.delete(h); return realCI(h); };
    return {
      count: () => live.size,
      restore: () => { global.setInterval = realSI; global.clearInterval = realCI; },
    };
  }

  // (a) 正常路径：Worker 跑够时长 → 心跳应有打点，maxGapMs 反映打点间隔
  {
    const tr = trackIntervals();
    try {
      const fw = makeFakeWorker();
      fw.autoRespond = (msg, w) => {
        if (msg.type === 'init') setTimeout(() => w.emit({ type: 'ready', probe: { f32: [1.5, 2.5], ab: new ArrayBuffer(2) } }), 1);
        // 300ms > 心跳间隔 200ms：必然至少打到 1 次点
        if (msg.type === 'bench-probe') setTimeout(() => {
          w.emit({ type: 'stage-result', id: msg.id, stage: 'bench-ok',
            stats: { ms: msg.ms, elapsedMs: msg.ms, iterations: 300, opsPerSec: 1000, avgUsPerOp: 1000, timerZeroDiffRatio: 0, timerResolutionMs: 1, kernelReadyWasmBytes: 33554432, wasmBytes: 33554432 },
            diagnostics: { bench: { opsPerSec: 1000, avgUsPerOp: 1000 } } });
        }, 300);
      };
      global.wx = withWorkerPkg({ createWorker: () => fw });
      const bridge = createBridge();
      await bridge.ensureReady();
      const r = await bridge.benchProbe('x', 300);
      const sent = fw.posted.find((m) => m.type === 'bench-probe');
      ok('benchProbe 发送 bench-probe 与时长', !!sent && sent.ms === 300, sent);
      ok('心跳回执 ticks≥1 且 maxGapMs≥心跳间隔（Worker 真并行时的形态）',
        !!r.heartbeat && r.heartbeat.ticks >= 1 && r.heartbeat.maxGapMs >= 200, r.heartbeat);
      ok('心跳 durationMs 覆盖整个探针时长', r.heartbeat && r.heartbeat.durationMs >= 300, r.heartbeat);
      ok('心跳合并进 diagnostics.bench（进程被杀后只剩持久化轨迹这一条证据）',
        r.diagnostics && r.diagnostics.bench && r.diagnostics.bench.heartbeat
        && r.diagnostics.bench.heartbeat.maxGapMs === r.heartbeat.maxGapMs
        && r.diagnostics.bench.opsPerSec === 1000, r.diagnostics && r.diagnostics.bench);
      ok('探针结束后心跳定时器已清理（无泄漏）', tr.count() === 0, tr.count());
      await bridge.close();
    } finally { tr.restore(); }
  }

  // (b) 冻结形态：Worker 同步回执（模拟主线程被同线程任务冻结）→ ticks=0，maxGapMs 仍须报出时长
  {
    const fw = makeFakeWorker();
    fw.autoRespond = (msg, w) => {
      if (msg.type === 'init') setTimeout(() => w.emit({ type: 'ready', probe: { f32: [1.5, 2.5], ab: new ArrayBuffer(2) } }), 1);
      if (msg.type === 'bench-probe') w.emit({ type: 'stage-result', id: msg.id, stage: 'bench-ok', stats: { ms: 300, elapsedMs: 300, iterations: 1, opsPerSec: 3 }, diagnostics: { bench: { opsPerSec: 3 } } });
    };
    global.wx = withWorkerPkg({ createWorker: () => fw });
    const bridge = createBridge();
    await bridge.ensureReady();
    const r = await bridge.benchProbe('x', 300);
    // 一次 tick 都没打到时 maxGapMs 必须来自「起点→终点」空档，否则 H6 会被读成「心跳正常」
    ok('零打点时 maxGapMs 仍反映真实空档（H6 冻结形态可被区分）',
      r.heartbeat && r.heartbeat.ticks === 0 && r.heartbeat.maxGapMs >= 0, r.heartbeat);
    await bridge.close();
  }

  // (c) 任务报错：心跳必须被清理（否则会污染下一次 bench）
  {
    const tr = trackIntervals();
    try {
      const fw = makeFakeWorker();
      fw.autoRespond = (msg, w) => {
        if (msg.type === 'init') setTimeout(() => w.emit({ type: 'ready', probe: { f32: [1.5, 2.5], ab: new ArrayBuffer(2) } }), 1);
        if (msg.type === 'bench-probe') setTimeout(() => w.emit({ type: 'error', id: msg.id, stage: 'bench-probe', message: 'bench boom' }), 260);
      };
      global.wx = withWorkerPkg({ createWorker: () => fw });
      const bridge = createBridge();
      await bridge.ensureReady();
      let rejected = null;
      try { await bridge.benchProbe('x', 300); } catch (e) { rejected = e; }
      ok('benchProbe 报错路径拒绝任务', rejected && rejected.message === 'bench boom', rejected && rejected.message);
      ok('报错后心跳定时器已清理', tr.count() === 0, tr.count());
      ok('报错也带心跳证据（冻结后被取消的场景）', !!(rejected && rejected.heartbeat), rejected && rejected.heartbeat);
      await bridge.close();
    } finally { tr.restore(); }
  }

  // (d) close 取消在途探针：心跳必须被清理，且不得泄漏到下一次 bench
  {
    const tr = trackIntervals();
    try {
      const fw = makeFakeWorker();
      fw.autoRespond = (msg, w) => { if (msg.type === 'init') setTimeout(() => w.emit({ type: 'ready', probe: { f32: [1.5, 2.5], ab: new ArrayBuffer(2) } }), 1); };
      global.wx = withWorkerPkg({ createWorker: () => fw });
      const bridge = createBridge();
      await bridge.ensureReady();
      const p = bridge.benchProbe('x', 3000);
      p.catch(() => {});
      await new Promise((r) => setTimeout(r, 20));
      await bridge.close();
      ok('close 取消在途探针后无心跳泄漏', tr.count() === 0, tr.count());
      // 再来一次探针：若上一次的心跳还在跑，这里的 ticks 会被虚高
      const fw2 = makeFakeWorker();
      fw2.autoRespond = (msg, w) => {
        if (msg.type === 'init') setTimeout(() => w.emit({ type: 'ready', probe: { f32: [1.5, 2.5], ab: new ArrayBuffer(2) } }), 1);
        if (msg.type === 'bench-probe') w.emit({ type: 'stage-result', id: msg.id, stage: 'bench-ok', stats: { opsPerSec: 5 }, diagnostics: { bench: { opsPerSec: 5 } } });
      };
      global.wx = withWorkerPkg({ createWorker: () => fw2 });
      const bridge2 = createBridge();
      await bridge2.ensureReady();
      const r2 = await bridge2.benchProbe('x', 300);
      ok('第二次 bench 的 ticks 不被上一次污染', r2.heartbeat && r2.heartbeat.ticks === 0, r2.heartbeat);
      await bridge2.close();
    } finally { tr.restore(); }
  }

  // 护栏 R3：lite 档的任务参数映射（bridge 侧）
  {
    const fw = makeFakeWorker();
    fw.autoRespond = (msg, w) => {
      if (msg.type === 'init') setTimeout(() => w.emit({ type: 'ready', probe: { f32: [1.5, 2.5], ab: new ArrayBuffer(2) } }), 1);
      if (msg.type === 'parse') setTimeout(() => w.emit({ type: 'result', id: msg.id, edges: null, diagnostics: { bench: null } }), 1);
    };
    global.wx = withWorkerPkg({ createWorker: () => fw });
    const bridge = createBridge();
    await bridge.ensureReady();
    await bridge.parse({ method: 'importStep', text: 'x', profile: 'lite' });
    const liteMsg = fw.posted.find((m) => m.type === 'parse');
    ok('R3 lite 档把 profile 传给 Worker', liteMsg && liteMsg.profile === 'lite', liteMsg);
    ok('R3 lite 档不带 stopAfter（避免与降级逻辑冲突）', liteMsg && liteMsg.stopAfter === undefined, liteMsg && liteMsg.stopAfter);
    await bridge.parse({ method: 'importStep', text: 'x' });
    const fullMsg = fw.posted.filter((m) => m.type === 'parse')[1];
    ok('R3 默认档不带 profile（full 路径与既有行为一致）', fullMsg && fullMsg.profile === undefined, fullMsg && fullMsg.profile);
    await bridge.close();
  }

  // 护栏 R3：lite 档的 Worker 行为（跳过 edges/faces、降网格档、保留测量）
  // 上面 dispose 用例已把 kernel 置空，这里重建一份再跑（沿用文件内既有重建模式）
  {
    delete require.cache[require.resolve(path.join(MP, 'workers/parse-worker.js'))];
    messages.length = 0;
    require(path.join(MP, 'workers/parse-worker.js'));
    workerOnMessage({ type: 'init' });
    await waitFor(() => messages.find((m) => m.type === 'ready'));
    const KL = kernels[kernels.length - 1];
    reset();
    workerOnMessage({ type: 'parse', id: 40, method: 'fromBREP', text: 'ISO-10303-21;', profile: 'lite' });
    const liteRes = await waitFor(() => messages.find((m) => m.type === 'result' || m.type === 'error'), 20000);
    ok('R3 lite 解析成功', liteRes.type === 'result', liteRes && liteRes.message);
    if (liteRes.type === 'result') {
      ok('R3 lite 不返回边/面数据且不传大数组',
        liteRes.edges === null && liteRes.faces === null
        && liteRes.edgePoints === null && liteRes.edgeGroups === null, {
          edges: liteRes.edges, faces: liteRes.faces, ep: liteRes.edgePoints,
        });
      ok('R3 lite 标记写进 metadata（viewer 据此隐藏拾取入口）', liteRes.metadata && liteRes.metadata.lite === true, liteRes.metadata);
      ok('R3 lite 测量与渲染保留（三角形>0、体积/面积/长度有效）',
        liteRes.measures && liteRes.measures.triangleCount > 0
        && typeof liteRes.measures.volume === 'number' && typeof liteRes.measures.area === 'number'
        && typeof liteRes.measures.length === 'number', liteRes.measures);
      ok('R3 lite 网格用相对挠度粗起点', /relative\/0\.008/.test(liteRes.metadata.lod), liteRes.metadata.lod);
      ok('R3 lite edges/faces 阶段记为 skipped（不是失败）',
        liteRes.diagnostics && liteRes.diagnostics.stages
        && liteRes.diagnostics.stages.filter((s) => s.name === 'edges' || s.name === 'faces')
          .every((s) => s.status === 'skipped'),
        liteRes.diagnostics && liteRes.diagnostics.stages);
      ok('R3 lite 跳过边/面采样（getSubShapes 只在网格化外被调用 0 次）',
        (KL.state.calls.getSubShapes || 0) === 0, KL.state.calls);
      ok('R3 lite 仍走完整释放（arena 清空）', KL.kernel.getShapeCount() === 0, KL.kernel.getShapeCount());
    }
  }

  // full 档回归：lite 改造不得改变既有结果
  {
    reset();
    workerOnMessage({ type: 'parse', id: 41, method: 'fromBREP', text: 'ISO-10303-21;' });
    const fullRes = await waitFor(() => messages.find((m) => m.type === 'result' || m.type === 'error'), 20000);
    ok('R3 full 档仍返回边/面（回归安全）',
      fullRes.type === 'result' && Array.isArray(fullRes.edges) && fullRes.edges.length > 0
      && Array.isArray(fullRes.faces) && fullRes.faces.length > 0
      && fullRes.metadata.lite === false, {
        type: fullRes.type, edges: fullRes.edges && fullRes.edges.length, lite: fullRes.metadata && fullRes.metadata.lite,
      });
  }

  console.log(`\nLIFECYCLE ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => { console.error('FATAL:', e && e.stack || e); process.exit(1); });
