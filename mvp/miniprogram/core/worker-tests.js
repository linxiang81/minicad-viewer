// G3 Worker 组合验证：主线程读文件字节 → postMessage → worker 内 WXWebAssembly 实例化+解析 → 回传结果
const { envelope } = require('./report.js');
const { TEST_FILES, readAsset, readGolden } = require('./cad-tests.js');

// 组合 A：主包 workers/parse.js（app.json workers 为字符串形式）
// 组合 B：pkg-workers/parse.js（app.json workers 为 {path,isSubpackage} 对象形式，2.27.3+）
const COMBOS = {
  comboA: {
    id: 'comboA',
    title: '组合 A：主包 worker + 跨包 wasm（pkg-cad）',
    workerPath: 'workers/parse.js',
    wasmPaths: ['pkg-cad/occt.wasm.br', '/pkg-cad/occt.wasm.br'],
  },
  comboB: {
    id: 'comboB',
    title: '组合 B：workers 分包（pkg-workers）+ 跨包 wasm（pkg-cad）',
    workerPath: 'pkg-workers/parse.js',
    wasmPaths: ['pkg-cad/occt.wasm.br', '/pkg-cad/occt.wasm.br'],
  },
};

function runCombo(combo, opts) {
  const timeoutMs = (opts && opts.timeoutMs) || 120000;
  return new Promise(async (resolve, reject) => {
    const env = envelope('worker-g3');
    env.combo = { id: combo.id, title: combo.title, workerPath: combo.workerPath, wasmPaths: combo.wasmPaths };

    let files;
    let goldenMetrics;
    let workerObj;
    const timer = setTimeout(() => {
      env.timeout = true;
      env.error = 'timeout after ' + timeoutMs + 'ms';
      try { workerObj && workerObj.terminate(); } catch (e) { /* ignore */ }
      resolve(env);
    }, timeoutMs);

    try {
      // 主线程读文件 + golden（worker 内无 wx API）
      const reads = await Promise.all(TEST_FILES.map((f) => readAsset(f.file)));
      files = TEST_FILES.map((f, i) => ({ name: f.name, method: f.method, data: reads[i].data }));
      const g = await readGolden();
      goldenMetrics = {};
      Object.keys(g.golden.files).forEach((k) => { goldenMetrics[k] = g.golden.files[k].metrics; });
      env.assetPath = reads[0].path;

      workerObj = wx.createWorker(combo.workerPath);
      const t0 = Date.now();

      workerObj.onMessage(function (msg) {
        const m = msg && msg.data !== undefined ? msg.data : msg;
        if (m.type === 'stage') {
          env.stages = env.stages || [];
          env.stages.push(m);
          if (opts && opts.onStage) opts.onStage(m);
        } else if (m.type === 'progress') {
          env.results = env.results || [];
          if (opts && opts.onProgress) opts.onProgress(m.name, m.ok);
        } else if (m.type === 'done') {
          clearTimeout(timer);
          env.results = m.results;
          env.summary = m.summary;
          env.totalMs = Date.now() - t0;
          env.ok = m.summary && m.summary.total === m.summary.pass;
          workerObj.terminate();
          resolve(env);
        } else if (m.type === 'fatal') {
          clearTimeout(timer);
          env.error = m.error;
          env.totalMs = Date.now() - t0;
          env.stages = env.stages || [];
          env.ok = false;
          try { workerObj.terminate(); } catch (e) { /* ignore */ }
          resolve(env);
        }
      });

      workerObj.postMessage({
        type: 'run',
        wasmPaths: combo.wasmPaths,
        files,
        goldenMetrics,
      });
    } catch (e) {
      clearTimeout(timer);
      env.error = (e && e.errMsg) ? e.errMsg : String((e && e.message) || e);
      try { workerObj && workerObj.terminate(); } catch (e2) { /* ignore */ }
      resolve(env);
    }
  });
}

// 注意：不要用"创建 worker 试探"探测 workers 配置形态 ——
// 以非当前配置的路径调用 wx.createWorker 在真机上有风险（Android 实测疑似异常）。
// 改为不探测，由 UI 提示"同一时刻只有一种组合可用"。
function detectWorkersForm() {
  return Promise.resolve('unknown（默认组合 A：主包 workers/）');
}

// ── Gate 0：Cross-WASM 状态共享（wasm-split 前置判决点） ──
// primary 在 pkg-cad，secondary 在 pkg-step；worker 以 primary.exports 作为 imports 实例化 secondary
const SPLIT_PATHS = {
  primaryPath: 'pkg-cad/split-primary.wasm',
  secondaryPath: 'pkg-step/split-secondary.wasm',
};

// 结果落盘：Gate 0 可能触发原生崩溃/worker 卡死，逐项落盘可保留已完成项
const GATE0_KEY = 'minicad_gate0_result';
function persistGate0(env) {
  try { wx.setStorageSync(GATE0_KEY, env); } catch (e) { /* ignore */ }
}
function restoreGate0() {
  try { return wx.getStorageSync(GATE0_KEY) || null; } catch (e) { return null; }
}

function runGate0(combo, opts) {
  const timeoutMs = (opts && opts.timeoutMs) || 35000;
  return new Promise((resolve) => {
    const env = envelope('worker-gate0');
    env.gate = 'Gate0 Cross-WASM state sharing';
    env.combo = { id: combo.id, workerPath: combo.workerPath };
    env.splitPaths = SPLIT_PATHS;
    env.steps = [];
    let workerObj = null;
    let done = false;
    const finish = (patch) => {
      if (done) return;
      done = true;
      Object.assign(env, patch);
      persistGate0(env);
      try { workerObj && workerObj.terminate(); } catch (e) { /* ignore */ }
      resolve(env);
    };
    const timer = setTimeout(() => {
      env.timeout = true;
      env.error = (env.steps.length === 0)
        ? 'timeout after ' + timeoutMs + 'ms，且 worker 未回传任何步骤' +
          ' —— 最常见原因是 worker 路径与 app.json 不一致（用 tools/switch-combo.mjs 切换后重新编译），' +
          '其次是 worker 原生崩溃'
        : 'timeout after ' + timeoutMs + 'ms（worker 可能已原生崩溃）';
      finish({});
    }, timeoutMs);

    try {
      workerObj = wx.createWorker(combo.workerPath);
      workerObj.onMessage(function (msg) {
        const m = msg && msg.data !== undefined ? msg.data : msg;
        if (m.type === 'gate0-step') {
          env.steps.push({ name: m.name, ok: m.ok, detail: m.detail });
          persistGate0(env); // 逐项落盘（崩溃保护）
          if (opts && opts.onStep) opts.onStep(m);
        } else if (m.type === 'gate0-done') {
          clearTimeout(timer);
          finish({ pass: !!m.pass, steps: m.steps || env.steps });
        } else if (m.type === 'gate0-fatal') {
          clearTimeout(timer);
          finish({ pass: false, error: m.error, steps: (m.steps && m.steps.length) ? m.steps : env.steps });
        }
      });
      workerObj.postMessage({
        type: 'splitGate0',
        primaryPath: SPLIT_PATHS.primaryPath,
        secondaryPath: SPLIT_PATHS.secondaryPath,
      });
    } catch (e) {
      clearTimeout(timer);
      finish({ error: String((e && e.message) || e) });
    }
  });
}

// ── Gate 0.5：JS 创建共享 Global（指引 §5；wasm-split 的另一种 ABI） ──
// primary 在 pkg-cad，secondary 在 pkg-step；两侧都从 JS 创建的同一个 Global 导入。
const GATE05_PATHS = {
  primaryBase: 'pkg-cad/g-primary',
  secondaryBase: 'pkg-step/g-secondary',
  variants: [
    { suffix: '.wasm', label: 'raw .wasm' },
    { suffix: '.wasm.br', label: '.wasm.br' },
  ],
};

const GATE05_KEY = 'minicad_gate05_result';
function persistGate05(env) {
  try { wx.setStorageSync(GATE05_KEY, env); } catch (e) { /* ignore */ }
}
function restoreGate05() {
  try { return wx.getStorageSync(GATE05_KEY) || null; } catch (e) { return null; }
}

function runGate05(combo, opts) {
  const timeoutMs = (opts && opts.timeoutMs) || 35000;
  return new Promise((resolve) => {
    const env = envelope('worker-gate05');
    env.gate = 'Gate0.5 JS-created shared Global';
    env.combo = { id: combo.id, workerPath: combo.workerPath };
    env.paths = GATE05_PATHS;
    env.steps = [];
    let workerObj = null;
    let done = false;
    const finish = (patch) => {
      if (done) return;
      done = true;
      Object.assign(env, patch);
      persistGate05(env);
      try { workerObj && workerObj.terminate(); } catch (e) { /* ignore */ }
      resolve(env);
    };
    const timer = setTimeout(() => {
      env.timeout = true;
      env.error = (env.steps.length === 0)
        ? 'timeout after ' + timeoutMs + 'ms，且 worker 未回传任何步骤 —— 最常见原因是 worker 路径与 app.json 不一致（用 tools/switch-combo.mjs 切换后重新编译），其次是 worker 原生崩溃'
        : 'timeout after ' + timeoutMs + 'ms（worker 可能已原生崩溃）';
      finish({});
    }, timeoutMs);

    try {
      workerObj = wx.createWorker(combo.workerPath);
      workerObj.onMessage(function (msg) {
        const m = msg && msg.data !== undefined ? msg.data : msg;
        if (m.type === 'gate05-capability') {
          env.capability = m.capability;
          persistGate05(env);
          if (opts && opts.onCapability) opts.onCapability(m.capability);
        } else if (m.type === 'gate05-step') {
          env.steps.push({ name: m.name, ok: m.ok, detail: m.detail });
          persistGate05(env);
          if (opts && opts.onStep) opts.onStep(m);
        } else if (m.type === 'gate05-done') {
          clearTimeout(timer);
          finish({ pass: !!m.pass, steps: m.steps || env.steps, capability: m.capability || env.capability });
        } else if (m.type === 'gate05-fatal') {
          clearTimeout(timer);
          finish({ pass: false, error: m.error, steps: (m.steps && m.steps.length) ? m.steps : env.steps });
        }
      });
      workerObj.postMessage({
        type: 'gate05',
        primaryBase: GATE05_PATHS.primaryBase,
        secondaryBase: GATE05_PATHS.secondaryBase,
        variants: GATE05_PATHS.variants,
      });
    } catch (e) {
      clearTimeout(timer);
      finish({ error: String((e && e.message) || e) });
    }
  });
}

// ── P0.5 拆分模式：primary(pkg-cad) + secondary(pkg-step) + JS 创建 shared globals ──
const SPLIT_DIST = {
  primaryPath: 'pkg-cad/occt-primary.wasm.br',
  secondaryPath: 'pkg-step/occt-secondary.wasm.br',
  workerPath: 'workers/split-run.js',
};

function runSplit(opts) {
  const timeoutMs = (opts && opts.timeoutMs) || 120000;
  return new Promise(async (resolve) => {
    const env = envelope('worker-p05-split');
    env.mode = 'P0.5 split (primary=BREP core / secondary=STEP closure)';
    env.paths = SPLIT_DIST;
    let workerObj = null;
    let done = false;
    const finish = (patch) => {
      if (done) return;
      done = true;
      Object.assign(env, patch);
      try { workerObj && workerObj.terminate(); } catch (e) { /* ignore */ }
      resolve(env);
    };
    const timer = setTimeout(() => {
      env.timeout = true;
      env.error = 'timeout after ' + timeoutMs + 'ms';
      finish({});
    }, timeoutMs);

    try {
      const reads = await Promise.all(TEST_FILES.map((f) => readAsset(f.file)));
      const files = TEST_FILES.map((f, i) => ({ name: f.name, method: f.method, data: reads[i].data }));
      const g = await readGolden();
      const goldenMetrics = {};
      Object.keys(g.golden.files).forEach((k) => { goldenMetrics[k] = g.golden.files[k].metrics; });

      workerObj = wx.createWorker(SPLIT_DIST.workerPath);
      workerObj.onMessage(function (msg) {
        const m = msg && msg.data !== undefined ? msg.data : msg;
        if (m.type === 'stage') {
          env.stages = env.stages || [];
          env.stages.push(m);
          if (opts && opts.onStage) opts.onStage(m);
        } else if (m.type === 'progress') {
          if (opts && opts.onProgress) opts.onProgress(m.name, m.ok);
        } else if (m.type === 'done') {
          clearTimeout(timer);
          finish({ results: m.results, summary: m.summary, instantiateMs: m.instantiateMs, placeholderCalls: m.placeholderCalls });
        } else if (m.type === 'fatal') {
          clearTimeout(timer);
          finish({ error: m.error });
        }
      });
      workerObj.postMessage({
        type: 'psplit',
        primaryPath: SPLIT_DIST.primaryPath,
        secondaryPath: SPLIT_DIST.secondaryPath,
        files: files,
        goldenMetrics: goldenMetrics,
      });
    } catch (e) {
      clearTimeout(timer);
      finish({ error: String((e && e.message) || e) });
    }
  });
}

module.exports = { COMBOS, runCombo, detectWorkersForm, runGate0, runGate05, runSplit, SPLIT_PATHS, GATE05_PATHS, SPLIT_DIST, restoreGate0, restoreGate05 };
