// size-guard.mjs — 分包体积守卫（原始字节口径近似 DevTools 代码包报告）
// 用法: node size-guard.mjs [--root <miniprogram 目录>]
// 判据（G1）：pkg-cad 总体积 ≤ 2MB；主包 ≤ 2MB（组合 A 时 workers/ 计入主包，pkg-workers 按最坏情况也计入主包）
import { readdirSync, statSync, readFileSync } from 'node:fs';
import { resolve, dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
function argOf(name, dflt) {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : dflt;
}
const root = resolve(here, argOf('--root', '../miniprogram'));
const LIMIT = 2 * 1024 * 1024;

function walk(dir) {
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}

function sizeOf(files) {
  return files.reduce((s, f) => s + statSync(f).size, 0);
}

const all = walk(root);
const pkgCad = all.filter((f) => f.startsWith(join(root, 'pkg-cad') + sep));
const pkgStep = all.filter((f) => f.startsWith(join(root, 'pkg-step') + sep));
const pkgWorkers = all.filter((f) => f.startsWith(join(root, 'pkg-workers') + sep));
const mainFiles = all.filter((f) => !pkgCad.includes(f) && !pkgWorkers.includes(f) && !pkgStep.includes(f));

const mainSize = sizeOf(mainFiles);
const pkgCadSize = sizeOf(pkgCad);
const pkgStepSize = sizeOf(pkgStep);
const pkgWorkersSize = sizeOf(pkgWorkers);

const fmt = (n) => (n / 1024).toFixed(1) + 'KB';

// 组合 A：workers/ 在主包；pkg-workers（若仍在目录中）按最坏情况计入主包
const mainWorstCase = mainSize + pkgWorkersSize;

console.log('主包（不含子包）    :', fmt(mainSize));
console.log('  + pkg-workers 计入:', fmt(mainWorstCase), '（组合 A 最坏情况：目录未声明时不计入则更小）');
console.log('pkg-cad 分包        :', fmt(pkgCadSize));
console.log('pkg-step 分包       :', fmt(pkgStepSize), '（STEP 侧 wasm；wasm-split 的 secondary）');
console.log('pkg-workers 目录    :', fmt(pkgWorkersSize), '（组合 B 激活时为 workers 分包）');
console.log('');

const pkgCadFiles = pkgCad
  .map((f) => [relative(root, f), statSync(f).size])
  .sort((a, b) => b[1] - a[1]);
console.log('pkg-cad 体积明细（前 12）:');
for (const [f, s] of pkgCadFiles.slice(0, 12)) console.log('  ', (s / 1024).toFixed(1).padStart(9), 'KB', f);

console.log('');
let pass = true;
if (pkgCadSize > LIMIT) { pass = false; console.log('FAIL: pkg-cad > 2MB'); }
if (pkgStepSize > LIMIT) { pass = false; console.log('FAIL: pkg-step > 2MB'); }
if (mainWorstCase > LIMIT) { pass = false; console.log('FAIL: 主包（含 pkg-workers 最坏情况）> 2MB'); }
const wasmBr = pkgCadFiles.find(([f]) => f.endsWith('occt.wasm.br'));
if (wasmBr && wasmBr[1] > 1.9 * 1024 * 1024) { pass = false; console.log('FAIL: occt.wasm.br > 1.9MB'); }
if (wasmBr) console.log('occt.wasm.br:', (wasmBr[1] / 1024).toFixed(1) + 'KB', '(G1 判据 ≤ 1.9MB)');
console.log(pass ? 'SIZE_GUARD_PASS' : 'SIZE_GUARD_FAIL');
if (!pass) process.exit(1);
