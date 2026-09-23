// alloc-profile.mjs — 分配计数画像（Phase 2 热点定位）。
// 加载 tools/occt-alloc/build.sh 产出的插桩 wasm（.tmp/alloc-inst/），
// 按产品 Worker 同样的阶段序列跑样本，输出：
//   1) 每阶段精确分配次数/字节（malloc 族 + Standard::Allocate 两层）；
//   2) 按 1/64 抽样的 wasm 栈 → 组件分桶（内层=直接分配者 / 外层=驱动者）。
// 用法: node tools/alloc-profile.mjs [--file <sample.stp] [--dist .tmp/alloc-inst] [--top 30]
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, '..');
const argv = process.argv.slice(2);
const argOf = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
const FILE = argOf('--file', 'C:/Users/linxi/Desktop/06L.stp');
const DIST = resolve(ROOT, argOf('--dist', '.tmp/alloc-inst'));
const TOP = Number(argOf('--top', '30'));

if (!existsSync(resolve(DIST, 'occt-wasm.wasm'))) {
  console.error('缺少插桩产物：先运行 wsl -d Ubuntu -- bash -l tools/occt-alloc/build.sh');
  process.exit(1);
}
if (!existsSync(FILE)) { console.error('样本不存在：' + FILE); process.exit(1); }

// ── 极简 wasm name 段解析（函数索引 → 名字）──
function parseNameSection(bytes) {
  let p = 8; // magic + version
  const end = bytes.length;
  const leb = () => { let r = 0, s = 0, b; do { b = bytes[p++]; r |= (b & 0x7f) << s; s += 7; } while (b & 0x80); return r >>> 0; };
  while (p < end) {
    const id = bytes[p++];
    const size = leb();
    const secStart = p;
    if (id === 0) {
      const nameLen = leb();
      const secName = String.fromCharCode(...bytes.subarray(p, p + nameLen));
      p += nameLen;
      if (secName === 'name') {
        const names = {};
        const secEnd = secStart + size;
        while (p < secEnd) {
          const sub = bytes[p++];
          const subSize = leb();
          const subEnd = p + subSize;
          if (sub === 1) { // function names
            const count = leb();
            for (let i = 0; i < count && p < subEnd; i++) {
              const idx = leb();
              const nl = leb();
              names[idx] = String.fromCharCode(...bytes.subarray(p, p + nl));
              p += nl;
            }
          }
          p = subEnd;
        }
        return names;
      }
    }
    p = secStart + size;
  }
  return {};
}

const wasmBytes = readFileSync(resolve(DIST, 'occt-wasm.wasm'));
console.log(`wasm: ${basename(DIST)}/occt-wasm.wasm (${(wasmBytes.length / 1048576).toFixed(1)} MB)`);
const funcNames = parseNameSection(wasmBytes);
console.log(`name 段函数名: ${Object.keys(funcNames).length}`);

const hook = (imports, successCallback) => {
  WebAssembly.instantiate(wasmBytes, imports).then((res) => {
    successCallback(res.instance, res.module);
  }, (e) => { console.error('instantiate failed:', e); process.exit(2); });
  return {};
};
const Module = await require(resolve(DIST, 'occt-wasm.js'))({ instantiateWasm: hook });
const kernel = new Module.OcctKernel();
// glue 把 wasm 导出挂在 Module['_'+name]：__ac_total → ___ac_total
const A = {
  reset: () => Module.___ac_reset(),
  total: () => Module.___ac_total(),
  bytes: () => Module.___ac_bytes(),
  std: () => Module.___ac_std(),
  stdBytes: () => Module.___ac_std_bytes(),
};

const SAMPLE_EVERY = 64;
const buf = readFileSync(FILE);
const text = buf.toString('latin1');
console.log(`样本: ${basename(FILE)} ${buf.length} B`);

// ── 组件分桶（顺序敏感：内层优先匹配；子串在 mangled 名中原样保留）──
const COMPONENTS = [
  ['step-reader', ['StepData', 'StepFile', 'StepRead', 'RWStep', 'StepTo', 'StepBasic', 'StepGeom', 'StepShape', 'StepRepr', 'StepAP214', 'StepDefine', 'StepElement', 'StepRoot', 'StepKinemat', 'Interface', 'HeaderSection', 'UnitsMethods', 'Step']],
  ['strings', ['TCollection']],
  ['ncollection', ['NCollection', 'TColStd', 'TColgp', 'TColGeom', 'TColSequen', 'TCol', 'TData', 'TShort', 'TStandard']],
  ['mesh', ['BRepMesh', 'Poly_', 'Poly_', 'BRepTopAdaptor', 'BRepAdaptor', 'IntCurvesFace', 'BRepClass', 'BRepTopAdaptor']],
  ['topology', ['TopoDS', 'TopExp', 'TopAbs', 'TopLoc', 'TopTools', 'Topo', 'BRepLib', 'BRepAlgo', 'BRepBuilder', 'BRep_Tool', 'BRep']],
  ['geom', ['Geom2d', 'GeomFill', 'GeomConvert', 'Geom_', 'Geom', 'gp_', 'GC_', 'Convert', 'AdvApprox', 'AppBlend', 'BSplCLib', 'PLib', 'BSpl']],
  ['standard-base', ['Standard_', 'Standard', 'Message_', 'Quantity', 'Units_']],
  ['embind/kernel', ['OcctKernel', 'embind', 'emscripten_', 'bindings', 'kernel', 'occt_kernel']],
  ['runtime/libc++', ['_ZNSt', '_Znwm', '_Znam', '__cxa', 'malloc', 'memalign', 'dlmalloc', 'emmalloc', '__wasm', 'allocate']],
];
function classify(name) {
  if (!name) return null;
  for (const [comp, pats] of COMPONENTS) {
    for (const pat of pats) if (name.indexOf(pat) >= 0) return comp;
  }
  return null;
}
// 跳过分配机械帧（wrapper / __real / Standard::Allocate 本体 / operator new 通道）
const isMachinery = (name) => !name
  || name.indexOf('__wrap_') === 0
  || name.indexOf('__real') === 0
  || name.indexOf('__ac_') === 0
  || name.indexOf('Standard8Allocate') >= 0
  || name.indexOf('Standard8AllocateOptimal') >= 0
  || /operator new/.test(name)
  || name.indexOf('Standard_MMgrRaw') >= 0
  || name.indexOf('Standard15Standard_MMgr') >= 0;

// 一个 malloc 族样本是否来自 OCCT 路径（栈含 Standard::Allocate / MMgrRaw）？
const hasOCCTAllocatorFrame = (frames) => frames.some((nm) =>
  nm.indexOf('Standard8Allocate') >= 0 || nm.indexOf('MMgrRaw') >= 0 || nm.indexOf('Standard15Standard_MMgr') >= 0);

// 阶段化快照：把 globalThis.__AC__.samples 的增量与精确计数一起收
const ac = () => globalThis.__AC__ || { samples: [] };
let sampleBase = 0;
function snapshot(stage) {
  const samples = ac().samples.slice(sampleBase);
  sampleBase = ac().samples.length;
  return {
    stage,
    total: A.total(),
    bytes: A.bytes(),
    std: A.std(),
    stdBytes: A.stdBytes(),
    samples,
  };
}

// 分两层归因，避免重复计数：
//   layer 1（Standard::Allocate 抽样）→ OCCT 组件，scale ×64 ≈ std 事件；
//   layer 0（malloc 抽样）→ 栈中无 OCCT 分配器帧者归「非 OCCT」，scale ×64 ≈ malloc 族事件 - std。
function attribute(snap) {
  const occt = {};      // OCCT 组件桶（直接分配者：跳机械帧后第一个组件帧）
  const driver = {};    // 驱动者（自外向内第一个组件帧，仅 layer 1）
  const nonocct = {};   // 非 OCCT（runtime/libc++/embind），仅 layer 0 无 OCCT 分配器帧
  for (const s of snap.samples) {
    const frames = s.frames.map((i) => funcNames[i] || ('#' + i));
    if (s.layer === 1) {
      let hit = null;
      for (let i = 0; i < frames.length; i++) {
        if (isMachinery(frames[i])) continue;
        const c = classify(frames[i]);
        if (c) { hit = c; break; }
      }
      const k = hit || 'unattributed';
      occt[k] = occt[k] || { n: 0, bytes: 0 };
      occt[k].n += 1; occt[k].bytes += s.size;
      let drv = null;
      for (let i = frames.length - 1; i >= 0; i--) { const c = classify(frames[i]); if (c) { drv = c; break; } }
      const dk = drv || 'unattributed';
      driver[dk] = driver[dk] || { n: 0 };
      driver[dk].n += 1;
    } else if (!hasOCCTAllocatorFrame(frames)) {
      let hit = null;
      for (let i = 0; i < frames.length; i++) {
        if (isMachinery(frames[i])) continue;
        const c = classify(frames[i]);
        if (c) { hit = c; break; }
      }
      const k = hit || 'runtime/other';
      nonocct[k] = nonocct[k] || { n: 0, bytes: 0 };
      nonocct[k].n += 1; nonocct[k].bytes += s.size;
    }
  }
  return { occt, driver, nonocct };
}

function printStage(snap) {
  const est = (v) => v * SAMPLE_EVERY;
  console.log(`\n━━━ ${snap.stage} ━━━`);
  console.log(`  malloc 族事件(精确) = ${snap.total}  字节 = ${snap.bytes}`);
  console.log(`  Standard::Allocate(精确) = ${snap.std}  字节 = ${snap.stdBytes}   → 非 OCCT(运行时/libc++/embind) ≈ ${snap.total - snap.std}`);
  const { occt, driver, nonocct } = attribute(snap);
  const occtRows = Object.entries(occt).map(([k, v]) => ({ k, est: est(v.n), estBytes: est(v.bytes) })).sort((a, b) => b.est - a.est);
  console.log('  OCCT 组件（layer1 抽样×64，应≈std）:');
  for (const r of occtRows) console.log(`    ${r.k.padEnd(18)} ~${String(r.est).padStart(8)} 次   ~${(r.estBytes / 1048576).toFixed(2)} MB`);
  const noRows = Object.entries(nonocct).map(([k, v]) => ({ k, est: est(v.n) })).sort((a, b) => b.est - a.est);
  if (noRows.length) {
    console.log('  非 OCCT（layer0 无分配器帧×64）:');
    for (const r of noRows) console.log(`    ${r.k.padEnd(18)} ~${String(r.est).padStart(8)} 次`);
  }
  const drvRows = Object.entries(driver).map(([k, v]) => ({ k, est: est(v.n) })).sort((a, b) => b.est - a.est);
  console.log('  驱动者（外层帧×64）:');
  for (const r of drvRows) console.log(`    ${r.k.padEnd(18)} ~${String(r.est).padStart(8)} 次`);
  return { occt, driver, nonocct };
}

// ── 阶段序列（与产品 parse-worker / large-step-node-test 一致）──
A.reset();
globalThis.__AC__ = { samples: [] };
sampleBase = 0;
const report = { file: basename(FILE), bytes: buf.length, stages: [] };

let snap;
let shapeId = 0;
// B) importStep
{
  const t = Date.now();
  shapeId = kernel.importStep(text);
  console.log(`\n[B-import] ${Date.now() - t}ms shapeId=${shapeId}`);
  snap = snapshot('B-import');
  report.stages.push({ stage: 'B-import', total: snap.total, std: snap.std, samples: snap.samples, ...printStage(snap) });
}

// C) measure
{
  const t = Date.now();
  const shapeType = kernel.getShapeType(shapeId);
  const volume = kernel.getVolume(shapeId);
  const area = kernel.getSurfaceArea(shapeId);
  const length = kernel.getLength(shapeId);
  kernel.getBoundingBox(shapeId, false);
  console.log(`\n[C-measure] ${Date.now() - t}ms`);
  console.log(`       shapeType=${shapeType} volume=${volume} area=${area} length=${length}`);
  snap = snapshot('C-measure');
  report.stages.push({ stage: 'C-measure', total: snap.total, std: snap.std, samples: snap.samples, shapeType, volume, area, length, ...printStage(snap) });
}

// D) edges（产品预算算法）
{
  const t = Date.now();
  const EDGE_POINT_BUDGET = 150000;
  const release = (o) => { try { o.delete(); } catch (e) {} };
  const ev = kernel.getSubShapes(shapeId, 'edge');
  const n = ev.size();
  const infos = [];
  let desired = 0;
  for (let i = 0; i < n; i++) {
    const eid = ev.get(i);
    let type = 'other', len = 0, closed = false, first = 0, last = 1;
    try { type = kernel.curveType(eid) || 'other'; } catch (e) {}
    try { len = kernel.curveLength(eid); } catch (e) {}
    try { closed = kernel.curveIsClosed(eid); } catch (e) {}
    let pr = null;
    try { pr = kernel.curveParameters(eid); } catch (e) { pr = null; }
    if (pr) { try { first = pr.get(0); last = pr.get(1); } finally { release(pr); } }
    const segs = type === 'line' ? 2 : Math.min(96, Math.max(4, Math.ceil(len * 2)));
    desired += segs + 1 + (closed ? 1 : 0);
    infos.push({ eid, type, len, closed, first, last, segs });
  }
  const scale = desired > EDGE_POINT_BUDGET ? EDGE_POINT_BUDGET / desired : 1;
  let points = 0;
  for (const e of infos) { e.finalSegs = Math.max(2, Math.floor(e.segs * scale)); points += e.finalSegs + 1 + (e.closed ? 1 : 0); }
  // 批量采样：每条边一次 curvePointsBatch 调用（1 vector + 1 BRepAdaptor_Curve），
  // 替代逐点 curvePointAtParam（N vectors + N BRepAdaptor_Curve）
  const useBatch = typeof kernel.curvePointsBatch === 'function';
  for (const e of infos) {
    if (useBatch) {
      const pts = kernel.curvePointsBatch(e.eid, e.first, e.last, e.finalSegs);
      void pts;
    } else {
      for (let s = 0; s <= e.finalSegs; s++) {
        const tt = e.first + (e.last - e.first) * s / e.finalSegs;
        const p = kernel.curvePointAtParam(e.eid, tt);
        try { p.get(0); } finally { release(p); }
      }
    }
    if (e.closed) { const p = kernel.curvePointAtParam(e.eid, e.first); try { p.get(0); } finally { release(p); } }
  }
  release(ev);
  console.log(`\n[D-edges] ${Date.now() - t}ms edges=${n} 采样点=${points} scale=${scale.toFixed(3)} batch=${useBatch}`);
  snap = snapshot('D-edges');
  report.stages.push({ stage: 'D-edges', total: snap.total, std: snap.std, samples: snap.samples, edgeCount: n, points, ...printStage(snap) });
}

// E) tessellate
{
  const t = Date.now();
  const bb = kernel.getBoundingBox(shapeId, false);
  const diagMath = Math.hypot(bb.xmax - bb.xmin, bb.ymax - bb.ymin, bb.zmax - bb.zmin) || 1;
  const useRelative = diagMath > 500;
  let deflect = 0.003;
  const MAX_TRIS = 400000;
  let remesh = 0;
  let mesh = useRelative ? kernel.tessellateRelative(shapeId, deflect, 0.5) : kernel.tessellate(shapeId, 0.1, 0.5);
  while (mesh.indexCount / 3 > MAX_TRIS && remesh < 2) {
    remesh++; deflect = Math.min(0.02, deflect * 3);
    mesh.delete();
    mesh = kernel.tessellateRelative(shapeId, deflect, 0.6);
  }
  const tris = mesh.indexCount / 3;
  mesh.delete();
  console.log(`\n[E-tessellate] ${Date.now() - t}ms remesh=${remesh} tris=${tris}`);
  snap = snapshot('E-tessellate');
  report.stages.push({ stage: 'E-tessellate', total: snap.total, std: snap.std, samples: snap.samples, tris, ...printStage(snap) });
}

// releaseAll
kernel.releaseAll();
snap = snapshot('F-releaseAll');
report.stages.push({ stage: 'F-releaseAll', total: snap.total, std: snap.std, samples: snap.samples, ...printStage(snap) });

// 汇总（每阶段增量 = 本阶段 total - 上一阶段 total；首阶段 delta = total）
let prevTotal = 0;
const grand = report.stages.reduce((a, s) => {
  const delta = s.total - prevTotal; prevTotal = s.total;
  return {
    import: a.import + (s.stage === 'B-import' ? delta : 0),
    measure: a.measure + (s.stage === 'C-measure' ? delta : 0),
    edges: a.edges + (s.stage === 'D-edges' ? delta : 0),
    all: a.all + delta,
  };
}, { import: 0, measure: 0, edges: 0, all: 0 });
console.log(`\n━━━ 汇总（每阶段增量） ━━━`);
console.log(`  import 阶段分配 = ${grand.import}`);
console.log(`  measure 阶段分配 = ${grand.measure}`);
console.log(`  边采样阶段分配 = ${grand.edges}`);
console.log(`  import + 边采样 = ${grand.import + grand.edges}   （验收目标 ≤ 50000）`);
console.log(`  全流程(含测量/网格化/释放) = ${grand.all}`);

// Top 热点函数（layer 1 抽样 × 阶段 × 内层组件帧；只统计 OCCT 路径）
{
  const all = [];
  for (const st of report.stages) {
    for (const s of (st.samples || [])) {
      if (s.layer !== 1) continue;
      for (let i = 0; i < s.frames.length; i++) {
        const nm = funcNames[s.frames[i]] || ('#' + s.frames[i]);
        if (isMachinery(nm)) continue;
        const c = classify(nm);
        if (c) { all.push({ stage: st.stage, comp: c, fn: nm }); break; }
      }
    }
  }
  const byFn = {};
  for (const x of all) { const k = x.stage + ' | ' + x.fn; byFn[k] = (byFn[k] || 0) + 1; }
  console.log(`\nTop ${TOP} 热点函数（layer1 抽样，OCCT 内层帧，计数×64）:`);
  for (const [k, v] of Object.entries(byFn).sort((a, b) => b[1] - a[1]).slice(0, TOP)) {
    console.log(`  ~${String(v * SAMPLE_EVERY).padStart(8)}  ${k}`);
  }
}
console.log('ALLOC_PROFILE_DONE');
