// product-size.mjs — 产品分包体积守卫
//   主包 ≤ 1536KB；各分包 ≤ 2048KB（微信「单个代码包 2M」硬限）；
//   preloadRule 每条规则内的分包总和 ≤ 2048KB（约束 #9）。
//
// 口径说明（重要，勿混淆）：
//   本工具统计的是**磁盘原始字节**。微信限制的是**编译压缩后**的上传代码包，
//   两者不是一回事 —— 主包原始 1791KB，gzip 后只有约 498KB。
//   1536KB 是**仓库内部自设的红线**（比平台硬限更严），用来防止主包无节制膨胀；
//   不是在逼近微信的物理上限。工具同时打印 gzip 后字节数，让两个口径都可见。
//
// 用法: node tools/product-size.mjs
import { readdirSync, statSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';

const ROOT = resolve(process.cwd(), 'miniprogram');

const MAIN_LIMIT = 1536 * 1024;  // 仓库内部红线
const PKG_LIMIT = 2048 * 1024;   // 微信「单个代码包 2M」硬限

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, out);
    else out.push({ path: p, size: st.size });
  }
  return out;
}

// 从 app.json 读分包根目录 —— 不硬编码，避免新增分包时忘了把它移出主包统计。
//
// ⚠️ worker 分包不在 subpackages 里，而是单独的 workers 字段：
//   "workers": {"path":"workers","isSubpackage":true}
//   ⇒ workers 目录整个打成 worker 分包，**不占主包**。这里必须一并读出来，
//   否则主包统计会把它算进去（2026-10-25 实测：漏读导致主包虚高 5.4KB，
//   且 workers/lib/occt-wasm.js 明明已不在主包却仍出现在明细里）。
function readPkgRoots() {
  try {
    const app = JSON.parse(readFileSync(join(ROOT, 'app.json'), 'utf8'));
    const list = app.subPackages || app.subpackages || [];
    const roots = list.map((p) => p.root).filter(Boolean);
    // worker 分包：workers 字段是对象形态且 isSubpackage 为 true 时，其 path 目录独立成包
    const w = app.workers;
    if (w && typeof w === 'object' && w.isSubpackage === true && w.path) {
      roots.push(w.path);
    }
    return roots;
  } catch (e) {
    console.log('✗ 读取 app.json 失败:', e.message);
    return [];
  }
}

const all = walk(ROOT);
const rel = (f) => relative(ROOT, f.path).replace(/\\/g, '/');
const pkgRoots = readPkgRoots();
const inPkg = (f, root) => rel(f).startsWith(root + '/');

const sum = (arr) => arr.reduce((s, f) => s + f.size, 0);
// gzip 后字节数 ≈ 实际上传代码包大小（近似：忽略微信自己的打包格式差异）
const gzipSize = (arr) => gzipSync(Buffer.concat(arr.map((f) => readFileSync(f.path)))).length;

const main = all.filter((f) => !pkgRoots.some((r) => inPkg(f, r)));
const pkgs = pkgRoots.map((root) => ({
  root,
  files: all.filter((f) => inPkg(f, root)),
}));

const kb = (n) => (n / 1024).toFixed(1) + ' KB';
const pct = (n, limit) => ((n / limit) * 100).toFixed(1) + '%';

let pass = true;
const report = (label, bytes, limit) => {
  const ok = bytes <= limit;
  if (!ok) pass = false;
  const limitKb = limit / 1024;
  console.log(`${label.padEnd(12)} ${kb(bytes).padStart(10)}  / ${limitKb} KB  (${pct(bytes, limit)})  ${ok ? 'OK' : 'OVER!'}`);
};

console.log('=== 数模快读 分包体积 ===');
console.log(`主包上限 ${MAIN_LIMIT / 1024} KB（仓库内部红线）；分包上限 ${PKG_LIMIT / 1024} KB（微信单包硬限）`);
report('主包', sum(main), MAIN_LIMIT);
for (const p of pkgs) report(p.root, sum(p.files), PKG_LIMIT);

// 实际可下载体积（gzip 后 ≈ 上传代码包）—— 与上面的原始字节口径并列展示，避免误读
const mainGz = gzipSize(main);
console.log(`主包 gzip 后  ${kb(mainGz).padStart(10)}  （≈实际上传包；微信硬限 ${PKG_LIMIT / 1024} KB）`);

// 约束 #9：同一 preloadRule 的所有分包总和 ≤ 2MB，工具打包时校验。
// 这里主动算一遍，免得等打包报错才发现。
try {
  const app = JSON.parse(readFileSync(join(ROOT, 'app.json'), 'utf8'));
  const rules = app.preloadRule || {};
  for (const [page, rule] of Object.entries(rules)) {
    const names = (rule && rule.packages) || [];
    const byName = new Map(pkgs.map((p) => [p.root, p]));
    const total = names.reduce((s, n) => s + (byName.has(n) ? sum(byName.get(n).files) : 0), 0);
    const ok = total <= PKG_LIMIT;
    if (!ok) pass = false;
    console.log(`preloadRule[${page}] ${names.join(',') || '(无)'} = ${kb(total)} / ${PKG_LIMIT / 1024} KB  ${ok ? 'OK' : 'OVER!'}`);
  }
} catch (e) {
  pass = false;
  console.log('✗ 读取 app.json 失败:', e.message);
}

// pkg-dwg 内的 wasm.br 单文件守卫（LibreDWG 实测 738KB，余量到 1.9MB）
const dwg = pkgs.find((p) => p.root === 'pkg-dwg');
if (dwg) {
  for (const f of dwg.files.filter((x) => x.path.endsWith('.wasm.br'))) {
    const cap = 1.9 * 1024 * 1024;
    const ok = f.size <= cap;
    if (!ok) pass = false;
    console.log(`${'pkg-dwg wasm'.padEnd(12)} ${kb(f.size).padStart(10)}  / 1945 KB  (${pct(f.size, cap)})  ${ok ? 'OK' : 'OVER!'}`);
  }
}

console.log('\n明细（主包 Top 6）:');
main.sort((a, b) => b.size - a.size).slice(0, 6).forEach((f) =>
  console.log(`  ${kb(f.size).padStart(10)}  ${rel(f)}`));

console.log(pass ? '\nSIZE_GUARD_PASS' : '\nSIZE_GUARD_FAIL');
process.exit(pass ? 0 : 1);
