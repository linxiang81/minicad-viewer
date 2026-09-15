// gen-tests.mjs — 用 stock（基线，未裁剪）occt-wasm 生成 STEP/BREP 测试件 + 解析精确值清单
// 用法: node gen-tests.mjs [--dist <occt-wasm dist 目录，默认 ../occt-trim/dist-baseline]
// 输出: ../miniprogram/pkg-cad/assets/{box,cylinder,filletbox,compound}.{step,brep} + exact.json
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
function argOf(name, dflt) {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : dflt;
}
const distDir = resolve(here, argOf('--dist', '../occt-trim/dist-baseline'));
// 测试件放主包：FileSystemManager 无法读取分包内文件（见技术报告 §5.4）
const outDir = resolve(here, '../miniprogram/assets');
mkdirSync(outDir, { recursive: true });

// 加载 stock dist（EXPORT_ES6=1 的 ESM glue）
const glueUrl = pathToFileURL(resolve(distDir, 'occt-wasm.js'));
const mod = await import(glueUrl.href);
const createOcctWasm = mod.default || mod.createOcctWasm || mod;
const wasmUrl = pathToFileURL(resolve(distDir, 'occt-wasm.wasm'));
const Module = await createOcctWasm({
  locateFile: () => wasmUrl.href,
});
const kernel = new Module.OcctKernel();

console.log('stock kernel loaded from', distDir);

// ── 构建测试几何 ──
function toVec(Module, ids) {
  const v = new Module.VectorUint32();
  for (const id of ids) v.push_back(id);
  return v;
}

// 1. 盒 10×20×30
const box = kernel.makeBox(10, 20, 30);
// 2. 圆柱 r5 h20
const cyl = kernel.makeCylinder(5, 20);
// 3. 圆角盒：全部 12 条边 r2 圆角（含曲边/圆柱面/环面）
const fbSolid = kernel.makeBox(10, 20, 30);
const fbEdges = kernel.getSubShapes(fbSolid, 'edge');
const fbEdgeIds = [];
for (let i = 0; i < fbEdges.size(); i++) fbEdgeIds.push(fbEdges.get(i));
const filletbox = kernel.fillet(fbSolid, toVec(Module, fbEdgeIds), 2);
// 4. 双实体 compound：两个不相交的盒（20 与 10 跨 x 平移）
const c1 = kernel.makeBox(10, 20, 30);
const c2raw = kernel.makeBoxFromCorners(20, 0, 0, 30, 20, 30);
const compound = kernel.makeCompound(toVec(Module, [c1, c2raw]));

const shapes = { box, cylinder: cyl, filletbox, compound };

// ── 导出 .step/.brep（文件名加 .json 后缀：微信 FileSystemManager 只能读 .json/.wasm） ──
for (const [name, id] of Object.entries(shapes)) {
  const step = kernel.exportStep(id);
  writeFileSync(resolve(outDir, name + '.step.json'), step, 'utf8');
  const brep = kernel.toBREP(id);
  writeFileSync(resolve(outDir, name + '.brep.json'), brep, 'utf8');
  console.log(name, 'step', step.length, 'bytes; brep', brep.length, 'bytes');
}

// ── 解析精确值（解析可得的字段；网格计数等交由 golden） ──
// 注意 length 语义：BRepGProp::LinearProperties 按 TopExp 遍历的"边出现次数"求和
// （盒/圆柱的每条边恰被 2 个面共享 → 出现 2 次），= 2 × 唯一边长和。
const PI = Math.PI;
const exact = {
  'box.step': boxExact(),
  'box.brep': boxExact(),
  'cylinder.step': cylExact(),
  'cylinder.brep': cylExact(),
  'compound.step': compoundExact(),
  'compound.brep': compoundExact(),
  // filletbox 与 fillet 几何无简洁解析式：只校验 golden 一致性，不做精确值校验
};
function boxExact() {
  return {
    volume: v(6000), area: v(2200), length: v(480),
    edgeCount: 12,
    edgeLengths: arr([10, 10, 10, 10, 20, 20, 20, 20, 30, 30, 30, 30]),
    bbox: { xmin: v(0), ymin: v(0), zmin: v(0), xmax: v(10), ymax: v(20), zmax: v(30) },
    tol: 1e-9,
  };
}
function cylExact() {
  return {
    volume: v(500 * PI), area: v(250 * PI), length: v(40 * PI + 40),
    edgeCount: 3,
    edgeLengths: arr([20, 10 * PI, 10 * PI]),
    bbox: { xmin: v(-5), ymin: v(-5), zmin: v(0), xmax: v(5), ymax: v(5), zmax: v(20) },
    tol: 1e-9,
  };
}
function compoundExact() {
  return {
    volume: v(12000), area: v(4400), length: v(960),
    edgeCount: 24,
    edgeLengths: arr([
      10, 10, 10, 10, 20, 20, 20, 20, 30, 30, 30, 30,
      10, 10, 10, 10, 20, 20, 20, 20, 30, 30, 30, 30,
    ].sort((a, b) => a - b)),
    bbox: { xmin: v(0), ymin: v(0), zmin: v(0), xmax: v(30), ymax: v(20), zmax: v(30) },
    tol: 1e-9,
  };
}
function v(x) { return x; }
function arr(xs) { return xs.slice().sort((a, b) => a - b); }

writeFileSync(resolve(here, 'exact.json'), JSON.stringify(exact, null, 2), 'utf8');
console.log('exact.json written (tools 目录，仅生成期使用，不入小程序包)');

kernel.releaseAll();
console.log('GEN_TESTS_DONE');
