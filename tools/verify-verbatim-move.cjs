// 一次性核对工具：A 项「逐字搬运」是否真的逐字。
// 做法：把基线提交里的页面每个 __ 方法体取出，与 dev module 里的同名函数体比对，
// 唯一的允许差异是 this → ctx、this.__x() → __x(ctx)（页面成员改成 ctx 传参）。
// 其它任何差异都报出来。
//
// 基线固定为 7acf336（架构深化实施计划落地前的最后一个提交），不是 master 分支——
// master 会前移，拿它当基线会让本脚本在某个提交之后悄悄失去意义。
// 用法: node tools/verify-verbatim-move.cjs
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');

const BASELINE = '7acf336';

const master = execFileSync('git', ['show', BASELINE + ':miniprogram/pages/viewer/index.js'], {
  cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
}).split('\n');

function grab(lines, re, endRe) {
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (re.test(lines[i])) {
      for (let j = i; j < lines.length; j++) {
        if (endRe.test(lines[j])) { out.push(lines.slice(i, j + 1)); break; }
      }
      break;
    }
  }
  return out.length ? out[0] : null;
}

const masterBodies = {};
for (const m of master.join('\n').matchAll(/^  (?:async )?(__[A-Za-z0-9_]+)\(/gm)) {
  const name = m[1];
  const idx = master.findIndex((l) => l === l && new RegExp('^  (?:async )?' + name + '\\(').test(l));
  if (idx < 0) continue;
  const body = [];
  for (let j = idx; j < master.length; j++) {
    body.push(master[j]);
    // 单行方法（`  __probeRender() { ... },`）要就地收尾，否则会一路吞到下一个 `  },`
    if (/^  \},?$/.test(master[j]) || (j === idx && /\},?\s*$/.test(master[j]))) break;
  }
  masterBodies[name] = body;
}

// 模块侧：函数声明在 2 空格缩进、闭括号单独一行
const modFiles = ['miniprogram/core/experiments.js', 'miniprogram/core/pick-diagnostics.js'];
const modBodies = {};
for (const f of modFiles) {
  const lines = fs.readFileSync(path.join(ROOT, f), 'utf8').split('\n');
  for (const m of lines.join('\n').matchAll(/^  (?:async )?function (__[A-Za-z0-9_]+)\(/gm)) {
    const name = m[1];
    const idx = lines.findIndex((l) => new RegExp('^  (?:async )?function ' + name + '\\(').test(l));
    if (idx < 0) continue;
    const body = [];
    for (let j = idx; j < lines.length; j++) {
      body.push(lines[j]);
      // 单行函数（`  function __probeRender(ctx) { ... }`）同样要就地收尾
      if (/^  \}$/.test(lines[j]) || (j === idx && /\}\s*$/.test(lines[j]))) break;
    }
    modBodies[name] = { body, file: f };
  }
}

function norm(lines, isModule) {
  let out = lines.map((l) => l.replace(/\bthis\b/g, 'ctx'));
  // 抹平签名行：只动**首行**（master 是对象方法写法 `__x() {`，module 是
  // `function __x(ctx) {`）。不能按「行首是 __x(」过滤 —— 那会把
  // `__pickQualityStart(ctx, ...)` 这种调用语句也误删。
  if (out.length && (
    /^\s*(async\s+)?(__[A-Za-z0-9_]+)\s*\(/.test(out[0]) ||
    /^\s*(async\s+)?function\s+__[A-Za-z0-9_]+\s*\(/.test(out[0])
  )) out = out.slice(1);
  if (isModule) {
    // module 侧的「同模块内调用」写成了 `__x(ctx, ...)`；
    // 还原成 master 的页面成员调用写法 `ctx.__x(...)` 再比。
    out = out
      .map((l) => l.replace(/\b(__[A-Za-z0-9_]+)\(ctx,\s*/g, 'ctx.$1('))
      .map((l) => l.replace(/\b(__[A-Za-z0-9_]+)\(ctx\)/g, 'ctx.$1()'))
      // 私有辅助（_runOneExperiment 等）：master 走 self._x(...)，module 走 _x(self, ...)
      .map((l) => l.replace(/\b(_[A-Za-z0-9_]+)\(self,\s*/g, 'self.$1('))
      .map((l) => l.replace(/\b(_[A-Za-z0-9_]+)\(self\)/g, 'self.$1()'));
  }
  return out
    .map((l) => l.trim().replace(/,\s*$/, '').replace(/^\/\/.*$/, '').trim())
    .filter((l) => l !== '')
    .join('\n');
}

let same = 0, diff = 0, missing = 0;
const report = [];
for (const name of Object.keys(masterBodies).sort()) {
  const mb = masterBodies[name];
  const mod = modBodies[name];
  if (!mod) {
    // __diag 在页面里保留为分发器，不在 module 内 —— 单独标注
    report.push(['page-only', name, '(页面保留分发器)']);
    missing++;
    continue;
  }
  const a = norm(mb, false), b = norm(mod.body, true);
  if (a === b) { same++; continue; }
  diff++;
  const al = a.split('\n'), bl = b.split('\n');
  const firstDiff = al.findIndex((l, i) => l !== bl[i]);
  report.push(['DIFF', name, `${mod.file} 首个差异行 ${firstDiff}\n    master: ${al[firstDiff]}\n    module: ${bl[firstDiff]}`]);
}

console.log(`逐字核对：一致 ${same} / 有差异 ${diff} / 未在 module 中找到 ${missing}`);
for (const [kind, name, extra] of report) {
  console.log(`  [${kind}] ${name}${extra ? ' — ' + extra : ''}`);
}
process.exit(diff ? 1 : 0);
