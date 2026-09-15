// switch-combo.mjs — 切换 app.json 的 workers 配置形态（G3 组合 A/B）
// 用法: node switch-combo.mjs comboA | comboB
// comboA: "workers": "workers"（主包 worker；默认）
// comboB: "workers": { "path": "pkg-workers", "isSubpackage": true }（workers 分包，2.27.3+）
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../miniprogram');
const appJsonPath = resolve(root, 'app.json');
const combo = process.argv[2];

if (combo !== 'comboA' && combo !== 'comboB') {
  console.error('用法: node switch-combo.mjs comboA | comboB');
  process.exit(1);
}

const app = JSON.parse(readFileSync(appJsonPath, 'utf8'));
if (combo === 'comboA') {
  app.workers = 'workers';
} else {
  app.workers = { path: 'pkg-workers', isSubpackage: true };
}
writeFileSync(appJsonPath, JSON.stringify(app, null, 2) + '\n', 'utf8');

// 同步标记文件：UI 依据它禁用不匹配的组合按钮
const mode = combo === 'comboB' ? 'b' : 'a';
const modePath = resolve(root, 'core', 'workers-mode.js');
writeFileSync(
  modePath,
  '// 由 tools/switch-combo.mjs 生成：标记当前 app.json 的 workers 配置形态\n' +
    "// 'a' = \"workers\": \"workers\"（主包 worker）\n" +
    "// 'b' = \"workers\": { \"path\": \"pkg-workers\", \"isSubpackage\": true }\n" +
    'module.exports = { mode: ' + JSON.stringify(mode) + ' };\n',
  'utf8'
);

console.log('app.json workers =>', JSON.stringify(app.workers));
console.log('core/workers-mode.js => mode =', mode);
console.log('在微信开发者工具中重新编译后生效。');
