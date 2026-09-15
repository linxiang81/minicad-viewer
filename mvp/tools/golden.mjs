// golden.mjs — Node 加载裁剪版 wasm 跑全部测试件 → golden.json
// 同时（可选）加载 stock 基线 dist 做"裁剪保真"交叉校验，并对 exact.json 里的解析精确值做校验。
// 用法: node golden.mjs --dist <裁剪 dist 目录> [--baseline <stock dist 目录>] [--assets <测试件目录>]
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
function argOf(name, dflt) {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : dflt;
}
const distDir = resolve(here, argOf('--dist', '../occt-trim/dist-trim'));
const baselineDir = argOf('--baseline') ? resolve(here, argOf('--baseline')) : null;
const assetsDir = resolve(here, argOf('--assets', '../miniprogram/assets'));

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

async function loadKernelFactory(dir) {
  const gluePath = resolve(dir, 'occt-wasm.js');
  const wasmPath = resolve(dir, 'occt-wasm.wasm');
  const wasmBytes = readFileSync(wasmPath);
  const src = readFileSync(gluePath, 'utf8');
  // 统一用 instantiateWasm 钩子（与小程序侧一致）：绕过 glue 的 locateFile/scriptDirectory，
  // 直接以 Node 标准 WebAssembly 实例化读入的 wasm 字节
  const hook = (imports, successCallback) => {
    WebAssembly.instantiate(wasmBytes, imports).then((res) => {
      successCallback(res.instance, res.module);
    });
    return {};
  };
  if (/export\s+default/.test(src)) {
    const mod = await import(pathToFileURL(gluePath).href);
    const factory = mod.default || mod.createOcctWasm || mod;
    return () => factory({ instantiateWasm: hook });
  }
  // EXPORT_ES6=0 的 CommonJS glue
  const factory = require(gluePath);
  return () => factory({ instantiateWasm: hook });
}

function vecToArray(v) {
  const out = [];
  for (let i = 0; i < v.size(); i++) out.push(v.get(i));
  return out;
}

// 与 miniprogram core/cad-tests.js 完全一致的度量协议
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

function exactCheck(metrics, ex) {
  if (!ex) return { summary: { checked: false, reason: '无解析精确值（如 filletbox）' } };
  const fields = {};
  const num = (k, actual) => {
    fields[k] = { expected: ex[k], actual, relErr: relErr(actual, ex[k]), pass: relErr(actual, ex[k]) < ex.tol };
  };
  num('volume', metrics.volume);
  num('area', metrics.area);
  num('length', metrics.length);
  fields.edgeCount = { expected: ex.edgeCount, actual: metrics.edgeCount, pass: metrics.edgeCount === ex.edgeCount };
  fields.edgeLengths = {
    expected: ex.edgeLengths,
    actual: metrics.edgeLengths,
    maxRelErr: metrics.edgeLengths.length === ex.edgeLengths.length
      ? Math.max(...metrics.edgeLengths.map((v, i) => relErr(v, ex.edgeLengths[i])))
      : Infinity,
  };
  fields.edgeLengths.pass = metrics.edgeLengths.length === ex.edgeLengths.length && fields.edgeLengths.maxRelErr < ex.tol;
  const b = metrics.bbox;
  fields.bbox = { expected: ex.bbox, actual: b, maxRelErr: Math.max(
    relErr(b.xmin, ex.bbox.xmin), relErr(b.ymin, ex.bbox.ymin), relErr(b.zmin, ex.bbox.zmin),
    relErr(b.xmax, ex.bbox.xmax), relErr(b.ymax, ex.bbox.ymax), relErr(b.zmax, ex.bbox.zmax)
  ) };
  fields.bbox.pass = fields.bbox.maxRelErr < ex.tol;
  const allPass = Object.values(fields).every((f) => f.pass);
  return { fields, summary: { checked: true, pass: allPass } };
}

const exact = JSON.parse(readFileSync(resolve(here, 'exact.json'), 'utf8'));

// ── 裁剪版（golden 主体） ──
const mkTrim = await loadKernelFactory(distDir);
const ModuleTrim = await mkTrim();
const golden = {
  schema: 'minicad-golden-v1',
  generatedAt: new Date().toISOString(),
  generatedBy: 'mvp/tools/golden.mjs',
  dist: distDir,
  files: {},
};
for (const f of TEST_FILES) {
  const data = readFileSync(resolve(assetsDir, f.file), 'utf8');
  const kernel = new ModuleTrim.OcctKernel();
  const { metrics, parseMs, measureMs } = runCadFile(kernel, f.method, data);
  golden.files[f.name] = {
    metrics,
    parseMs,
    measureMs,
    exactCheck: exactCheck(metrics, exact[f.name]),
  };
  console.log(f.name, 'volume=' + metrics.volume.toFixed(9), 'tri=' + metrics.triangleCount,
    'exact=' + (golden.files[f.name].exactCheck.summary.checked
      ? (golden.files[f.name].exactCheck.summary.pass ? 'PASS' : 'FAIL')
      : 'n/a'));
}

// ── 裁剪保真：stock 基线交叉校验（可选） ──
let fidelity = null;
if (baselineDir) {
  const mkBase = await loadKernelFactory(baselineDir);
  const ModuleBase = await mkBase();
  fidelity = { compared: 'trimmed vs stock(baseline)', files: {}, pass: true };
  for (const f of TEST_FILES) {
    const data = readFileSync(resolve(assetsDir, f.file), 'utf8');
    const kernel = new ModuleBase.OcctKernel();
    const { metrics } = runCadFile(kernel, f.method, data);
    const g = golden.files[f.name].metrics;
    const d = {
      volumeErr: relErr(metrics.volume, g.volume),
      areaErr: relErr(metrics.area, g.area),
      lengthErr: relErr(metrics.length, g.length),
      edgeLenErr: metrics.edgeLengths.length === g.edgeLengths.length
        ? Math.max(...metrics.edgeLengths.map((v, i) => relErr(v, g.edgeLengths[i])))
        : Infinity,
      triangleCountMatch: metrics.triangleCount === g.triangleCount,
      positionCountMatch: metrics.positionCount === g.positionCount,
      edgeCountMatch: metrics.edgeCount === g.edgeCount,
    };
    d.pass = Math.max(d.volumeErr, d.areaErr, d.lengthErr, d.edgeLenErr) < 1e-12 &&
      d.triangleCountMatch && d.positionCountMatch && d.edgeCountMatch;
    if (!d.pass) fidelity.pass = false;
    fidelity.files[f.name] = d;
    console.log('  [fidelity]', f.name, d.pass ? 'PASS' : 'FAIL', 'maxErr=' + Math.max(d.volumeErr, d.areaErr, d.lengthErr, d.edgeLenErr).toExponential(2));
  }
}
golden.fidelity = fidelity;

// 全部精确值校验必须通过，否则退出非零（G2 的"vs 解析精确值"判据在生成期把关）
const exactAllPass = Object.values(golden.files).every((f) => !f.exactCheck.summary.checked || f.exactCheck.summary.pass);

const outPath = resolve(assetsDir, 'golden.json');
writeFileSync(outPath, JSON.stringify(golden, null, 1), 'utf8');
console.log('golden.json written:', outPath);
console.log('exact checks all pass:', exactAllPass);
console.log('GOLDEN_DONE' + (exactAllPass ? '' : ' (EXACT_CHECK_FAILED)'));
if (!exactAllPass) process.exit(1);
