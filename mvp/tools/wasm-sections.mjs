// wasm-sections.mjs — 列出 wasm 各 section 体积（判断代码/数据占比，指导裁剪方向）
// 用法: node wasm-sections.mjs <file.wasm>
import { readFileSync } from 'node:fs';

const buf = readFileSync(process.argv[2]);
let off = 8; // magic+version
const NAMES = { 0: 'custom', 1: 'type', 2: 'import', 3: 'function', 4: 'table', 5: 'memory', 6: 'global', 7: 'export', 8: 'start', 9: 'elem', 10: 'code', 11: 'data', 12: 'datacount' };

function uleb(o) {
  let r = 0, s = 0;
  for (;;) {
    const b = buf[o++];
    r |= (b & 0x7f) << s;
    if (!(b & 0x80)) break;
    s += 7;
  }
  return [r, o];
}

const rows = [];
while (off < buf.length) {
  const id = buf[off++];
  const [size, o2] = uleb(off);
  off = o2;
  let name = '';
  if (id === 0) {
    const [nlen, o3] = uleb(off);
    name = buf.subarray(o3, o3 + nlen).toString('utf8');
    rows.push({ sec: 'custom:' + name, size });
  } else {
    rows.push({ sec: NAMES[id] || ('sec' + id), size });
  }
  off += size;
}
rows.sort((a, b) => b.size - a.size);
const total = buf.length;
for (const r of rows) {
  console.log(String(r.size).padStart(10), (r.size / total * 100).toFixed(1).padStart(5) + '%', r.sec);
}
console.log(String(total).padStart(10), '100.0%', 'TOTAL');
