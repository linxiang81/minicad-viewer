// gen-assets-js.mjs — 把测试件文本编译进 JS 模块（assets-data.js），
// 使小程序侧可用 require() 读取（不依赖 FileSystemManager，规避真机 fs 差异）
// 用法: node gen-assets-js.mjs
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const assetsDir = resolve(here, '../miniprogram/assets');
const outPath = resolve(here, '../miniprogram/assets-data.js');

const files = readdirSync(assetsDir).filter((f) => f.endsWith('.json'));
const map = {};
for (const f of files) {
  map[f] = readFileSync(join(assetsDir, f), 'utf8');
}

const body =
  '// 自动生成（mvp/tools/gen-assets-js.mjs）——测试件文本内嵌，供 require() 读取。\n' +
  '// 规避微信 FileSystemManager 的平台差异（分包不可读、后缀白名单、真机挂起等）。\n' +
  'module.exports = ' + JSON.stringify(map) + ';\n';

writeFileSync(outPath, body, 'utf8');
const size = Buffer.byteLength(body);
console.log('已生成', outPath);
console.log('  条目:', Object.keys(map).length, Object.keys(map).join(', '));
console.log('  体积:', (size / 1024).toFixed(1) + 'KB');
