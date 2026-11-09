// knife-node.mjs — 量化「两刀从 measure 阶段砍掉了多少 wasm 工作量」（PC/JIT 侧）。
//
// 为什么需要它：真机上 GL13035 的 `import` 单独就超了解析预算（§1.8/§1.18，标准 Worker 时代的观测），
// 整改后的 `measure` 毫秒数在真机上取不到。但「砍掉了多少**工作量**」是**算法属性、
// 与设备无关**的量，可以在 PC/JIT 上直接量出来，回答「刀有没有砍在要害上」。
//
// 量的是什么：整改前 measure = getShapeType + getVolume + **整形状 getSurfaceArea**
//                            + **整形状 getLength** + getBoundingBox
//              整改后 measure = getShapeType + getVolume + getBoundingBox
//                            （area/length 改为复用 edges/faces 阶段已算好的逐项值，
//                              边际成本只有 JS 侧一次加法）
// ⇒ removedMs = 两个整形状调用的耗时。
//
// 判读纪律（重要）：
//   这里给出的是**被移除的工作量**（PC/JIT 毫秒），**不是** iOS 上的节省毫秒。
//   §1.15 已证明 iOS 的惩罚按调用类型不同（getVolume 约 39×、importStep 约 9×），
//   且随工作量放大 ⇒ **占比可以参考，毫秒不可搬运**。
//
// 用法：
//   node tools\knife-node.mjs                          # 只跑仓库内样本 box.step
//   node tools\knife-node.mjs C:\path\1.STEP C:\path\GL13035.step
//
// 自证：box.step 的 sumLen=240 / wholeLen=480 / sumArea=2200 必须逐位复现，
// 否则夹具本身不可信 —— 断言不成立时以非零码退出。
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, '..');
const EXT = resolve(ROOT, 'mvp/occt-trim/dist-split-ext');

const primaryWasm = readFileSync(resolve(EXT, 'primary-ext.strip.wasm'));
const secondaryWasm = readFileSync(resolve(EXT, 'secondary-ext.strip.wasm'));

// ── 与 bench-node.mjs / p05-node-test.mjs 同一套两阶段加载（AGENTS §3.2 顺序不可动）──
const shared = {
  '%yn': new WebAssembly.Global({ value: 'i32', mutable: true }, 10935840),
  '%zn': new WebAssembly.Global({ value: 'i32', mutable: true }, 0),
};
let primaryTable = null;
let placeholderCalls = 0;
const placeholderNS = new Proxy({}, {
  get(_t, prop) {
    const idx = Number(prop);
    return (...args) => { placeholderCalls++; return primaryTable.get(idx)(...args); };
  },
});
const hook = (imports, successCallback) => {
  imports.shared = shared;
  imports['placeholder.deferred'] = placeholderNS;
  WebAssembly.instantiate(primaryWasm, imports).then(async (res) => {
    primaryTable = res.instance.exports.__indirect_function_table;
    if (!primaryTable) throw new Error('primary 未导出 __indirect_function_table');
    await WebAssembly.instantiate(secondaryWasm, { primary: res.instance.exports, shared });
    successCallback(res.instance, res.module);
  });
  return {};
};
const glueSrc = readFileSync(resolve(EXT, 'occt-wasm.js'), 'utf8');
let factory;
if (/export\s+default/.test(glueSrc)) {
  const mod = await import(pathToFileURL(resolve(EXT, 'occt-wasm.js')).href);
  factory = mod.default || mod.createOcctWasm || mod;
} else {
  factory = require(resolve(EXT, 'occt-wasm.js'));
}
const Module = await factory({ instantiateWasm: hook });
const kernel = new Module.OcctKernel();

// Embind 句柄必须显式 delete，否则 JS 堆持续增长（真机不保证 FinalizationRegistry）。
const del = (o) => { try { if (o && typeof o.delete === 'function') o.delete(); } catch (e) {} };
const timed = (fn) => { const t = Date.now(); const v = fn(); return { v, ms: Date.now() - t }; };

// 自证基线：10×20×30 方盒。去重边长 4×10+4×20+4×30=240；整形状 LinearProperties
// 按「边出现次数」积分，闭合实体每条边算两次 ⇒ 480。表面积逐面和 = 整形状 = 2200。
const SELF_CHECK = { sumLen: 240, wholeLen: 480, sumArea: 2200 };

const samples = process.argv.length > 2
  ? process.argv.slice(2).map((p) => ({ name: p.split(/[\\/]/).pop(), text: readFileSync(p, 'utf8') }))
  : [{ name: 'box.step', text: require(resolve(ROOT, 'miniprogram/assets/samples.js'))['box.step'].text }];

const rows = [];
for (const s of samples) {
  const r = { name: s.name, bytes: Buffer.byteLength(s.text, 'utf8') };
  const imp = timed(() => kernel.importStep(s.text));
  const sid = imp.v;
  r.importMs = imp.ms;

  r.getShapeType = timed(() => kernel.getShapeType(sid)).ms;
  r.getVolume = timed(() => kernel.getVolume(sid)).ms;
  r.getBoundingBox = timed(() => kernel.getBoundingBox(sid, false)).ms;

  // edges 阶段本来就要付的：逐条 curveLength（采样需要）
  const ev = kernel.getSubShapes(sid, 'edge');
  r.edgeCount = ev.size();
  let sumLen = 0;
  r.perEdgeCurveLength = timed(() => {
    for (let i = 0; i < r.edgeCount; i++) sumLen += kernel.curveLength(ev.get(i)) || 0;
  }).ms;
  del(ev);
  r.sumLen = sumLen;

  // faces 阶段本来就要付的：逐面 getSurfaceArea（面拾取/面元数据需要）
  const fv = kernel.getSubShapes(sid, 'face');
  r.faceCount = fv.size();
  let sumArea = 0;
  r.perFaceSurfaceArea = timed(() => {
    for (let i = 0; i < r.faceCount; i++) sumArea += kernel.getSurfaceArea(fv.get(i)) || 0;
  }).ms;
  del(fv);
  r.sumArea = sumArea;

  // ★ 两刀砍掉的就是这两个整形状调用
  const wa = timed(() => kernel.getSurfaceArea(sid));
  r.wholeArea = wa.v;
  r.wholeSurfaceAreaMs = wa.ms;
  const wl = timed(() => kernel.getLength(sid));
  r.wholeLen = wl.v;
  r.wholeLengthMs = wl.ms;

  r.postKnifeMeasureMs = r.getShapeType + r.getVolume + r.getBoundingBox;
  r.preKnifeMeasureMs = r.postKnifeMeasureMs + r.wholeSurfaceAreaMs + r.wholeLengthMs;
  r.removedMs = r.preKnifeMeasureMs - r.postKnifeMeasureMs;
  r.removedRatio = r.preKnifeMeasureMs > 0 ? r.removedMs / r.preKnifeMeasureMs : null;
  // 整形状 ÷ 逐项：边长应 ≈2（重复计数），面积应 =1（等价但重复）
  r.lenRatio = r.sumLen > 0 ? r.wholeLen / r.sumLen : null;
  r.areaRatio = r.sumArea > 0 ? r.wholeArea / r.sumArea : null;

  if (r.edgeCount === 12 && r.faceCount === 6) {
    r.selfCheck = {
      sumLen: r.sumLen === SELF_CHECK.sumLen,
      wholeLen: r.wholeLen === SELF_CHECK.wholeLen,
      sumArea: Math.abs(r.sumArea - SELF_CHECK.sumArea) < 1e-6,
    };
  }
  rows.push(r);
}

const out = {
  platform: 'node/JIT (PC)',
  note: 'removedMs = 两刀从 measure 阶段移除的整形状 GProp 工作量（PC/JIT 毫秒）。'
      + 'iOS 的放大倍数未知（§1.15 惩罚按调用类型不同），**占比可参考、毫秒不可搬运**。'
      + 'perEdgeCurveLength / perFaceSurfaceArea 是 edges/faces 阶段**本来就要付**的，'
      + '故整改的边际成本只有 JS 侧求和。',
  selfCheckBaseline: SELF_CHECK,
  placeholderCalls,
  rows,
};
console.log(JSON.stringify(out, null, 2));
console.log('\nKNIFE_NODE_OK');

const checked = rows.filter((r) => r.selfCheck);
const bad = checked.filter((r) => !Object.values(r.selfCheck).every(Boolean));
if (checked.length && bad.length) {
  console.error('\nKNIFE_NODE_SELFCHECK_FAILED: ' + JSON.stringify(bad));
  process.exit(1);
}
