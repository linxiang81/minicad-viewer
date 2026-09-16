/*
 * embed-sample.cjs — embed a binary fixture into miniprogram/assets/samples.js
 * as a `b64` entry, so the welcome page (and the DevTools automator) can open it
 * through the normal pipeline without a file picker.
 *
 * samples.js is generated data ("Generated; safe to remove before release"),
 * so a textual append before the closing object literal is safe and keeps the
 * rest of the file byte-identical.
 *
 * usage: node embed-sample.cjs <key> <file>
 *   e.g. node embed-sample.cjs plan.dwg tools/dwg-wasm/fixtures/plan-r2000.dwg
 */
const fs = require('fs');
const path = require('path');

const [key, file] = process.argv.slice(2);
if (!key || !file) {
  console.error('usage: node embed-sample.cjs <key> <file>');
  process.exit(2);
}
const target = path.resolve(__dirname, '..', '..', 'miniprogram', 'assets', 'samples.js');
const b64 = fs.readFileSync(file).toString('base64');
let src = fs.readFileSync(target, 'utf8');

// 幂等：同 key 已存在则整体替换其 b64 值
const existing = new RegExp(`("${key.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')}"\\s*:\\s*\\{\\s*"b64"\\s*:\\s*")[^"]*(")`);
if (existing.test(src)) {
  src = src.replace(existing, `$1${b64}$2`);
  fs.writeFileSync(target, src);
  console.log(`[embed-sample] replaced "${key}" b64 (${b64.length} chars)`);
  process.exit(0);
}
if (src.includes(`"${key}"`)) {
  console.error(`[embed-sample] "${key}" exists but not as a b64 entry; edit samples.js manually`);
  process.exit(1);
}
const tail = src.lastIndexOf('\n};');
if (tail < 0) {
  console.error('[embed-sample] could not find the closing "};" in samples.js');
  process.exit(1);
}
src = src.slice(0, tail) + `,\n  "${key}": {\n    "b64": "${b64}"\n  }\n};` + src.slice(tail + 3);
fs.writeFileSync(target, src);
console.log(`[embed-sample] added "${key}" (${b64.length} chars base64)`);
