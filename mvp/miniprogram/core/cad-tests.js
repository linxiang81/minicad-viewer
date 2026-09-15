// G2 测试套件：解析全部 STEP/BREP 测试件 → 网格化+测量 → 与 golden.json 比对
// 协议与 mvp/tools/golden.mjs（Node 端）严格一致，两边跑同一枚 wasm + 同一批测试文件
const { envelope, relErr, maxRelErrArr } = require('./report.js');

// 测试件（由 mvp/tools/gen-tests.mjs 生成）。
// 文件后缀必须是 .json：微信 FileSystemManager 只能读取代码包内的 .json/.wasm
// （.step/.brep/.txt/.js 一律 permission denied）；内容仍是原始 STEP/BREP 文本。
const TEST_FILES = [
  { name: 'box.step', file: 'box.step.json', method: 'importStep' },
  { name: 'cylinder.step', file: 'cylinder.step.json', method: 'importStep' },
  { name: 'filletbox.step', file: 'filletbox.step.json', method: 'importStep' },
  { name: 'compound.step', file: 'compound.step.json', method: 'importStep' },
  { name: 'box.brep', file: 'box.brep.json', method: 'fromBREP' },
  { name: 'cylinder.brep', file: 'cylinder.brep.json', method: 'fromBREP' },
  { name: 'filletbox.brep', file: 'filletbox.brep.json', method: 'fromBREP' },
  { name: 'compound.brep', file: 'compound.brep.json', method: 'fromBREP' },
];

const GOLDEN_TOL = 1e-6; // 与 Node golden 的最大相对误差门槛（G2）

// 内嵌测试件（mvp/tools/gen-assets-js.mjs 生成）：优先用 require，规避真机 fs 平台差异
let EMBEDDED = null;
function getEmbedded() {
  if (EMBEDDED !== null) return EMBEDDED;
  try {
    EMBEDDED = require('../assets-data.js');
  } catch (e) {
    console.warn('[cad-tests] assets-data.js 不可用，回退 FileSystemManager:', e && e.message);
    EMBEDDED = {};
  }
  return EMBEDDED;
}

function readAsset(name) {
  // 1) 优先：内嵌数据（require；不依赖 FileSystemManager）
  const emb = getEmbedded();
  if (emb && typeof emb[name] === 'string') {
    return Promise.resolve({ data: emb[name], path: 'assets-data.js:' + name, via: 'embedded' });
  }
  // 2) 回退：FileSystemManager（带超时保护）
  return readAssetViaFs(name);
}

function readAssetViaFs(name) {
  return new Promise((resolve, reject) => {
    const fs = wx.getFileSystemManager();
    // 关键：FileSystemManager 无法读取分包内文件（permission denied），测试件必须放主包
    const candidates = ['assets/' + name, '/assets/' + name];
    let lastErr = null;
    let settled = false;
    function attempt() {
      if (settled) return;
      if (!candidates.length) {
        settled = true;
        const msg = (lastErr && (lastErr.errMsg || lastErr.message)) || ('readFile failed: ' + name);
        reject(new Error(msg));
        return;
      }
      const p = candidates.shift();
      // 真机实测：readFile 对某些路径可能既不回调 success 也不回调 fail（挂起）
      // → 超时后换下一个候选路径，全部超时则明确报错（把"卡住"变成可诊断错误）
      const timer = setTimeout(() => {
        if (settled) return;
        lastErr = { errMsg: 'readFile timeout (8s): ' + p };
        attempt();
      }, 8000);
      fs.readFile({
        filePath: p,
        encoding: 'utf8',
        success: (res) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve({ data: res.data, path: p, via: 'fs' });
        },
        fail: (e) => {
          if (settled) return;
          clearTimeout(timer);
          lastErr = e;
          attempt();
        },
      });
    }
    attempt();
  });
}

function readGolden() {
  return readAsset('golden.json').then((r) => ({ golden: JSON.parse(r.data), path: r.path }));
}

function vecToArray(v) {
  const out = [];
  for (let i = 0; i < v.size(); i++) out.push(v.get(i));
  return out;
}

// 解码 OCCT/Emscripten 抛出的异常（JS-EH 下抛出的是异常指针对象，
// 需用 Module.getExceptionMessage 解码；否则显示 [object Object]）
function decodeError(Module, e) {
  if (typeof e === 'string') return e;
  if (e && typeof e.message === 'string' && e.message) return e.name ? e.name + ': ' + e.message : e.message;
  try {
    if (Module && typeof Module.getExceptionMessage === 'function') {
      const info = Module.getExceptionMessage(e);
      if (info && info.length >= 2) return info[0] + ': ' + info[1];
    }
  } catch (e2) { /* ignore */ }
  try {
    const keys = Object.keys(e || {});
    if (keys.length) {
      const props = {};
      for (const k of keys) props[k] = String(e[k]);
      return 'thrown(' + Object.prototype.toString.call(e) + '): ' + JSON.stringify(props);
    }
  } catch (e3) { /* ignore */ }
  return Object.prototype.toString.call(e) + ' ' + String(e);
}

// 单文件解析+测量（核心协议：与 golden.mjs 完全一致）
function runCadFile(kernel, method, data, onStage) {
  const t0 = Date.now();
  if (onStage) onStage('parsing');
  const id = method === 'fromBREP' ? kernel.fromBREP(data) : kernel.importStep(data);
  const parseMs = Date.now() - t0;
  if (onStage) onStage('parsed ' + parseMs + 'ms');

  const t1 = Date.now();
  if (onStage) onStage('measuring');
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
  if (onStage) onStage('measured ' + measureMs + 'ms');

  kernel.releaseAll();
  return { metrics, parseMs, measureMs };
}

function compareWithGolden(metrics, goldenMetrics) {
  if (!goldenMetrics) return { pass: false, reason: 'golden 缺失' };
  const d = {
    volumeErr: relErr(metrics.volume, goldenMetrics.volume),
    areaErr: relErr(metrics.area, goldenMetrics.area),
    lengthErr: relErr(metrics.length, goldenMetrics.length),
    bboxErr: Math.max(
      relErr(metrics.bbox.xmin, goldenMetrics.bbox.xmin),
      relErr(metrics.bbox.ymin, goldenMetrics.bbox.ymin),
      relErr(metrics.bbox.zmin, goldenMetrics.bbox.zmin),
      relErr(metrics.bbox.xmax, goldenMetrics.bbox.xmax),
      relErr(metrics.bbox.ymax, goldenMetrics.bbox.ymax),
      relErr(metrics.bbox.zmax, goldenMetrics.bbox.zmax)
    ),
    edgeCountMatch: metrics.edgeCount === goldenMetrics.edgeCount,
    edgeLenErr: maxRelErrArr(metrics.edgeLengths, goldenMetrics.edgeLengths),
    triangleCountMatch: metrics.triangleCount === goldenMetrics.triangleCount,
    positionCountMatch: metrics.positionCount === goldenMetrics.positionCount,
  };
  d.maxErr = Math.max(d.volumeErr, d.areaErr, d.lengthErr, d.bboxErr, d.edgeLenErr);
  d.pass = d.maxErr < GOLDEN_TOL && d.edgeCountMatch && d.triangleCountMatch && d.positionCountMatch;
  return d;
}

// Module: 已实例化的 createOcctWasm 模块（含 Module.OcctKernel）
async function runAll(Module, onProgress) {
  const env = envelope('cad-g2');
  const { golden } = await readGolden();
  env.goldenSchema = golden.schema;

  // 自适应：BREP-only 构建没有 importStep → 只跑 BREP 件
  const probeKernel = new Module.OcctKernel();
  const hasStep = typeof probeKernel.importStep === 'function';
  try { probeKernel.releaseAll(); } catch (e) { /* ignore */ }
  const files = TEST_FILES.filter((f) => f.method !== 'importStep' || hasStep);
  env.buildVariant = hasStep ? 'step+brep' : 'brep-only';
  env.files = files.map((f) => f.name);

  const results = [];
  for (const f of files) {
    if (onProgress) onProgress(f.name, 'running');
    const rec = { name: f.name, method: f.method };
    try {
      if (onProgress) onProgress(f.name, 'reading');
      const asset = await readAsset(f.file);
      if (onProgress) {
        onProgress(f.name, 'read via=' + asset.via + ' ' +
          (asset.data ? Object.prototype.toString.call(asset.data) : 'null') +
          ' len=' + (asset.data ? asset.data.length : 0) + ' path=' + asset.path);
      }
      const kernel = new Module.OcctKernel();
      const { metrics, parseMs, measureMs } = runCadFile(kernel, f.method, asset.data, (s) => {
        if (onProgress) onProgress(f.name, s);
      });
      rec.parseMs = parseMs;
      rec.measureMs = measureMs;
      rec.metrics = metrics;
      rec.goldenDelta = compareWithGolden(metrics, golden.files[f.name] && golden.files[f.name].metrics);
      rec.ok = !!rec.goldenDelta.pass;
      if (golden.files[f.name] && golden.files[f.name].exactCheck) {
        rec.exactCheckSummary = golden.files[f.name].exactCheck.summary;
      }
    } catch (e) {
      rec.ok = false;
      rec.error = decodeError(Module, e);
    }
    results.push(rec);
    if (onProgress) onProgress(f.name, rec.ok ? 'pass' : 'fail');
  }
  env.results = results;
  env.finishedAt = new Date().toISOString();
  env.summary = {
    total: results.length,
    pass: results.filter((r) => r.ok).length,
    totalParseMs: results.reduce((s, r) => s + (r.parseMs || 0), 0),
    totalMeasureMs: results.reduce((s, r) => s + (r.measureMs || 0), 0),
  };
  return env;
}

module.exports = { TEST_FILES, runAll, runCadFile, compareWithGolden, readAsset, readGolden, GOLDEN_TOL, decodeError };
