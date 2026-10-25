// product-size.mjs — 产品分包体积守卫
//   ① 主包(业务文件) ≤ 1536 KB —— 仓库内部红线
//   ② **上传整包** ≤ 1,500,000 B（1.5e6）—— 这才是 DevTools「代码质量 → 主包大小
//      （应小于 1.5M）」那条检查的真实口径与真实阈值
//   ③ 各分包 ≤ 2048 KB（微信「单个代码包 2M」硬限）
//   ④ 同一 preloadRule 的分包总和 ≤ 2048 KB（约束 #9）
//
// ⚠️ 为什么必须有口径②（2026-10-25 用 DevTools 导出的 analyse-data.json 实测得出）：
//   DevTools 同时显示「主包 1.09MB」与「主包大小未通过」——**不是数据矛盾，是两个口径**：
//   ① 「代码依赖分析」图：worker 分包**单独成块**（packageType="subpackage"），
//      不计入它显示的「主包」（packageType==null，1,143,309 B = 1.0903 MiB）；
//   ② 「代码质量 → 主包大小」：判的是**上传时的整包**。依据是导出数据里
//      MainPackage:app.json 的 deps 列表**包含 workers/**（app.json 的 workers 字段
//      引用它）⇒ worker 分包被算进「主包」。
//   ⇒ 上传整包 = 主包业务 + worker 分包 + project*.config.json
//                = 1,143,309 + 424,513 + 1,723 = 1,569,545 B
//
//   ⚠️ worker 分包**不减小上传包总量**，只改变下载时机
//   （主包+workers 的字节数与 workers 留在主包时完全相同）。
//   所以「为了主包好看把 worker 挪进分包」对上传体积毫无帮助 ——
//   真正减小上传包的只有：去内容（gzip/裁剪）、或把东西挪进**普通分包**
//   （普通分包才是真正的独立下载单元）。
//
// 用法: node tools/product-size.mjs
import { readdirSync, statSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';

const ROOT = resolve(process.cwd(), 'miniprogram');

const MAIN_LIMIT = 1536 * 1024;  // 仓库内部红线（主包业务文件）
const UPLOAD_LIMIT = 1.5 * 1e6;  // DevTools「主包大小（应小于 1.5M）」的真实阈值
//   ⚠️ 单位陷阱：DevTools **显示**大小用 ÷1048576（已用 pkg-cad 1,833,177B 显示
//   1.75MB、pkg-step 899KB、pkg-dwg 741KB、workers 415KB 逐一验证），但「1.5M」
//   这条红线对应的字节数是 1.5×1000000 —— 若按 1.5MiB 算，所有候选口径都会
//   「通过」，与实际显示的「未通过」矛盾。⇒ 守住 1.5e6 才是真的守住那条线。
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
//   ⇒ workers 目录整个打成 worker 分包。**不占主包，但计入上传整包**。
//   这里必须一并读出来，否则主包统计会把它算进去（2026-10-25 漏读导致
//   主包虚高 5.4KB，且 workers/lib/occt-wasm.js 明明已不在主包却仍出现在明细里）。
function readPkgInfo() {
  try {
    const app = JSON.parse(readFileSync(join(ROOT, 'app.json'), 'utf8'));
    const list = app.subPackages || app.subpackages || [];
    const roots = list.map((p) => p.root).filter(Boolean);
    const w = app.workers;
    const workerRoot = (w && typeof w === 'object' && w.isSubpackage === true) ? w.path : null;
    return { app, roots, workerRoot };
  } catch (e) {
    console.log('✗ 读取 app.json 失败:', e.message);
    return { app: {}, roots: [], workerRoot: null };
  }
}

const all = walk(ROOT);
const rel = (f) => relative(ROOT, f.path).replace(/\\/g, '/');
const { app, roots, workerRoot } = readPkgInfo();
const inPkg = (f, root) => rel(f).startsWith(root + '/');

const sum = (arr) => arr.reduce((s, f) => s + f.size, 0);
// gzip 后字节数 ≈ 实际上传代码包大小（近似：忽略微信自己的打包格式差异）
const gzipSize = (arr) => gzipSync(Buffer.concat(arr.map((f) => readFileSync(f.path)))).length;

const main = all.filter((f) => !roots.some((r) => inPkg(f, r)) && !(workerRoot && inPkg(f, workerRoot)));
const pkgs = roots.map((root) => ({ root, files: all.filter((f) => inPkg(f, root)) }));
const workerFiles = workerRoot ? all.filter((f) => inPkg(f, workerRoot)) : [];
// project*.config.json 会被打进代码包（不是源码，但确实占上传体积）
const cfgFiles = all.filter((f) => /^project\.[^/]*\.json$/.test(rel(f)));
// 上传整包：主包 + worker 分包 + config（普通分包是独立下载单元，不在此列）
const uploadFiles = main.concat(workerFiles, cfgFiles);

const kb = (n) => (n / 1024).toFixed(1) + ' KB';
const mib = (n) => (n / 1024 / 1024).toFixed(3) + ' MiB';
const pct = (n, limit) => ((n / limit) * 100).toFixed(1) + '%';

let pass = true;
const report = (label, bytes, limit) => {
  const ok = bytes <= limit;
  if (!ok) pass = false;
  console.log(`${label.padEnd(14)} ${kb(bytes).padStart(10)}  / ${kb(limit).padStart(9)}  (${pct(bytes, limit)})  ${ok ? 'OK' : 'OVER!'}`);
};

console.log('=== 数模快读 分包体积 ===');
console.log(`主包(业务)上限 ${kb(MAIN_LIMIT)}（仓库内部红线）；上传整包上限 ${mib(UPLOAD_LIMIT)}（DevTools「主包大小」口径）；分包上限 ${kb(PKG_LIMIT)}（微信单包硬限）`);
report('主包(业务)', sum(main), MAIN_LIMIT);
report('上传整包', sum(uploadFiles), UPLOAD_LIMIT);
for (const p of pkgs) report(p.root, sum(p.files), PKG_LIMIT);
if (workerRoot) report('worker分包', sum(workerFiles), PKG_LIMIT);

// 实际可下载体积（gzip 后 ≈ 上传代码包）—— 与上面的原始字节口径并列展示，避免误读
const uploadGz = gzipSize(uploadFiles);
console.log(`上传整包 gzip  ${kb(uploadGz).padStart(10)}  （≈实际上传包；微信硬限 ${kb(PKG_LIMIT)}）`);
console.log(`  构成：主包 ${kb(sum(main))} + worker分包 ${kb(sum(workerFiles))} + project*.config.json ${kb(sum(cfgFiles))}`);

// 约束 #9：同一 preloadRule 的所有分包总和 ≤ 2MB，工具打包时校验。
// 这里主动算一遍，免得等打包报错才发现。
try {
  const rules = app.preloadRule || {};
  for (const [page, rule] of Object.entries(rules)) {
    const names = (rule && rule.packages) || [];
    const byName = new Map(pkgs.map((p) => [p.root, p]));
    const total = names.reduce((s, n) => s + (byName.has(n) ? sum(byName.get(n).files) : 0), 0);
    const ok = total <= PKG_LIMIT;
    if (!ok) pass = false;
    console.log(`preloadRule[${page}] ${names.join(',') || '(无)'} = ${kb(total)} / ${kb(PKG_LIMIT)}  ${ok ? 'OK' : 'OVER!'}`);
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
    console.log(`${'pkg-dwg wasm'.padEnd(14)} ${kb(f.size).padStart(10)}  / 1945 KB  (${pct(f.size, cap)})  ${ok ? 'OK' : 'OVER!'}`);
  }
}

console.log('\n明细（主包 Top 6）:');
main.sort((a, b) => b.size - a.size).slice(0, 6).forEach((f) =>
  console.log(`  ${kb(f.size).padStart(10)}  ${rel(f)}`));

console.log(pass ? '\nSIZE_GUARD_PASS' : '\nSIZE_GUARD_FAIL');
process.exit(pass ? 0 : 1);
