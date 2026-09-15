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
  };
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
    importStep() { call('importStep'); return 1; },
    fromBREP() { call('fromBREP'); return 1; },
    getShapeType() { return 'solid'; },
    getVolume() { return 6000; },
    getSurfaceArea() { return 2200; },
    getLength() { return 480; },
    getBoundingBox() { return { xmin: 0, ymin: 0, zmin: 0, xmax: 10, ymax: 20, zmax: 30 }; },
    getSubShapes(id, kind) {
      call('getSubShapes');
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
    releaseAll() { state.releaseAll++; },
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
  postMessage(o) { messages.push(o); },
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
  const gluePath = require.resolve(path.join(MP, 'workers/lib/glue.js'));
  require.cache[gluePath] = {
    id: gluePath, filename: gluePath, loaded: true, children: [], paths: [],
    exports: async function fakeFactory(arg) {
      await new Promise((resolve) => { arg.instantiateWasm({}, (inst) => resolve(inst)); });
      return { OcctKernel: FakeKernelCtor };
    },
  };
  delete require.cache[require.resolve(path.join(MP, 'workers/parse-worker.js'))];
  require(path.join(MP, 'workers/parse-worker.js'));
  ok('worker 注册 onMessage', typeof workerOnMessage === 'function');

  workerOnMessage({ type: 'init' });
  await waitFor(() => messages.find((m) => m.type === 'ready'));
  ok('init 完成并 ready', !!messages.find((m) => m.type === 'ready'));

  function sendParse(id) { workerOnMessage({ type: 'parse', id, method: 'fromBREP', text: 'ISO-10303-21;', wire: 'typed', linearDeflection: 0.1, angularDeflection: 0.5 }); }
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

  // 异常/重网格化/拷贝失败用例：重建 worker，用记录全部实例的 glue 替身
  const kernels = [];
  const gluePath2 = require.resolve(path.join(MP, 'workers/lib/glue.js'));
  require.cache[gluePath2] = {
    id: gluePath2, filename: gluePath2, loaded: true, children: [], paths: [],
    exports: async function fakeFactory(arg) {
      await new Promise((resolve) => { arg.instantiateWasm({}, (inst) => resolve(inst)); });
      return {
        OcctKernel: function () {
          const k = makeKernel();
          kernels.push(k);
          return k.kernel;
        },
      };
    },
  };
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
      emit(obj) { w.listeners.forEach((fn) => { try { fn(obj); } catch (e) {} }); },
    };
    return w;
  }

  // 成功：ready → parse result → close(回执)
  {
    const fw = makeFakeWorker();
    fw.autoRespond = (msg, w) => {
      if (msg.type === 'init') setTimeout(() => w.emit({ type: 'ready', probe: { f32: [1.5, 2.5], ab: new ArrayBuffer(2) } }), 1);
      if (msg.type === 'parse') setTimeout(() => w.emit({ type: 'result', id: msg.id, edges: [{ index: 0, length: 1 }], diagnostics: { objects: { live: {} } } }), 1);
      if (msg.type === 'dispose') setTimeout(() => w.emit({ type: 'closed', closeId: msg.closeId }), 1);
    };
    global.wx = { createWorker: () => fw };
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
    global.wx = { createWorker: () => fw };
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
    global.wx = { createWorker: () => fw };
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
    global.wx = { createWorker: () => fw };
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

  // 关闭后迟到消息忽略 + 进度监听清理
  {
    const fw = makeFakeWorker();
    fw.autoRespond = (msg, w) => {
      if (msg.type === 'init') setTimeout(() => w.emit({ type: 'ready', probe: { f32: [1.5, 2.5], ab: new ArrayBuffer(2) } }), 1);
      if (msg.type === 'dispose') setTimeout(() => w.emit({ type: 'closed', closeId: msg.closeId }), 1);
    };
    global.wx = { createWorker: () => fw };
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
    global.wx = { createWorker: () => fw };
    const bridge = createBridge();
    let rejected = null;
    try { await bridge.ensureReady(); } catch (e) { rejected = e; }
    ok('fatal → 拒绝初始化并归类', !!rejected && rejected.category === 'missing_import', rejected && rejected.category);
    ok('fatal 后 Worker 终止', fw.terminated);
  }

  console.log(`\nLIFECYCLE ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => { console.error('FATAL:', e && e.stack || e); process.exit(1); });
