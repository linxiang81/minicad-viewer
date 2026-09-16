// product-size.mjs — 产品分包体积守卫
//   主包 ≤ 2048KB；pkg-cad ≤ 2048KB；pkg-step ≤ 2048KB；pkg-dwg ≤ 2048KB；
//   preloadRule 只含 pkg-cad，故预下载总量 = pkg-cad（≤ 2048KB，约束 #9）。
// 用法: node tools/product-size.mjs
import { readdirSync, statSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const ROOT = resolve(process.cwd(), 'miniprogram');
const LIMIT = 2048 * 1024;

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, out);
    else out.push({ path: p, size: st.size });
  }
  return out;
}

const all = walk(ROOT);
const inPkg = (f, pkg) => relative(ROOT, f).replace(/\\/g, '/').startsWith(pkg + '/');
const sum = (arr) => arr.reduce((s, f) => s + f.size, 0);

const pkgCad = all.filter((f) => inPkg(f.path, 'pkg-cad'));
const pkgStep = all.filter((f) => inPkg(f.path, 'pkg-step'));
const pkgDwg = all.filter((f) => inPkg(f.path, 'pkg-dwg'));
const main = all.filter((f) => !inPkg(f.path, 'pkg-cad') && !inPkg(f.path, 'pkg-step') && !inPkg(f.path, 'pkg-dwg'));

const kb = (n) => (n / 1024).toFixed(1) + ' KB';
const pct = (n) => ((n / LIMIT) * 100).toFixed(1) + '%';

let pass = true;
const report = (label, bytes) => {
  const ok = bytes <= LIMIT;
  if (!ok) pass = false;
  console.log(`${label.padEnd(12)} ${kb(bytes).padStart(10)}  / 2048 KB  (${pct(bytes)})  ${ok ? 'OK' : 'OVER!'}`);
};

console.log('=== 数模快读 分包体积 ===');
report('主包', sum(main));
report('pkg-cad', sum(pkgCad));
report('pkg-step', sum(pkgStep));
report('pkg-dwg', sum(pkgDwg));

// 预下载总量：preloadRule 只预下载 pkg-cad（约束 #9：同一规则总和 ≤ 2MB）
report('预下载合计', sum(pkgCad));

// pkg-dwg 内的 wasm.br 单文件守卫（LibreDWG 实测 738KB，余量到 1.9MB）
for (const f of pkgDwg.filter((x) => x.path.endsWith('.wasm.br'))) {
  const cap = 1.9 * 1024 * 1024;
  const ok = f.size <= cap;
  if (!ok) pass = false;
  console.log(`${'pkg-dwg wasm'.padEnd(12)} ${kb(f.size).padStart(10)}  / 1945 KB  (${pct(f.size)})  ${ok ? 'OK' : 'OVER!'}`);
}

// 断言 app.json 的 preloadRule 只含 pkg-cad
try {
  const app = JSON.parse(readFileSync(join(ROOT, 'app.json'), 'utf8'));
  const rule = app.preloadRule && app.preloadRule['pages/welcome/index'];
  const pkgs = (rule && rule.packages) || [];
  const onlyCad = pkgs.length === 1 && pkgs[0] === 'pkg-cad';
  if (!onlyCad) { pass = false; console.log('✗ preloadRule 必须只含 pkg-cad，当前:', JSON.stringify(pkgs)); }
  else console.log('preloadRule  : 仅 pkg-cad ✓');
} catch (e) {
  pass = false;
  console.log('✗ 读取 app.json 失败:', e.message);
}

console.log('\n明细（主包 Top 6）:');
main.sort((a, b) => b.size - a.size).slice(0, 6).forEach((f) =>
  console.log(`  ${kb(f.size).padStart(10)}  ${relative(ROOT, f.path).replace(/\\/g, '/')}`));

console.log(pass ? '\nSIZE_GUARD_PASS' : '\nSIZE_GUARD_FAIL');
process.exit(pass ? 0 : 1);
