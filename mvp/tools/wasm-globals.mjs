// wasm-globals.mjs — 解析 wasm 的 global 段与 global 导出（供 P0.5 Shared Global externalize 前置测量）
// 用法: node wasm-globals.mjs <file.wasm>
// 输出: global 总数 / 可变数 / 类型分布 / 被导出的 mutable global 列表（externalize 的目标集合）
import { readFileSync } from 'node:fs';

const VT = { 0x7f: 'i32', 0x7e: 'i64', 0x7d: 'f32', 0x7c: 'f64', 0x7b: 'v128', 0x70: 'funcref', 0x6f: 'externref' };
const buf = readFileSync(process.argv[2]);

function uleb(o) {
  let r = 0;
  let s = 0;
  for (;;) {
    const b = buf[o++];
    r |= (b & 0x7f) << s;
    if (!(b & 0x80)) break;
    s += 7;
  }
  return [r >>> 0, o];
}

function skipInitExpr(o) {
  // 简化处理：init expr 以 0x0B(end) 结尾且内部不含嵌套块（global init 通常为 const/global.get/ref.null/ref.func）
  const skipLeb = () => { const r = uleb(o); o = r[1]; };
  while (o < buf.length) {
    const b = buf[o];
    o++;
    if (b === 0x0b) return o;
    if (b === 0x41) { skipLeb(); continue; }   // i32.const
    if (b === 0x42) { skipLeb(); continue; }   // i64.const
    if (b === 0x43) { o += 4; continue; }      // f32.const
    if (b === 0x44) { o += 8; continue; }      // f64.const
    if (b === 0x23) { skipLeb(); continue; }   // global.get
    if (b === 0xd0) { o++; continue; }         // ref.null + type
    if (b === 0xd2) { skipLeb(); continue; }   // ref.func
  }
  return o;
}

const globals = [];
const exportedGlobals = [];
let off = 8;

while (off < buf.length) {
  const id = buf[off++];
  let size;
  [size, off] = uleb(off);
  const end = off + size;

  if (id === 6) {
    let n;
    [n, off] = uleb(off);
    for (let i = 0; i < n; i++) {
      const vt = VT[buf[off++]] || ('0x' + buf[off - 1].toString(16));
      const mut = buf[off++] === 0x01;
      const initStart = off;
      off = skipInitExpr(off);
      globals.push({ index: i, type: vt, mutable: mut, initLen: off - initStart });
    }
  } else if (id === 7) {
    let n;
    [n, off] = uleb(off);
    for (let i = 0; i < n; i++) {
      let nameLen;
      [nameLen, off] = uleb(off);
      const name = buf.subarray(off, off + nameLen).toString('utf8');
      off += nameLen;
      const kind = buf[off++];
      let idx;
      [idx, off] = uleb(off);
      if (kind === 0x03) exportedGlobals.push({ name, index: idx });
    }
    off = end;
  } else {
    off = end;
  }
}

const byType = {};
let mutable = 0;
for (const g of globals) {
  byType[g.type] = (byType[g.type] || 0) + 1;
  if (g.mutable) mutable++;
}

console.log('=== wasm global 段统计 ===');
console.log('文件            :', process.argv[2]);
console.log('global 总数     :', globals.length);
console.log('其中可写(mut)   :', mutable);
console.log('类型分布        :', JSON.stringify(byType));
console.log('导出的 global 数:', exportedGlobals.length);
console.log();
console.log('=== 导出的 global 明细（P0.5 externalize 的目标集合）===');
for (const e of exportedGlobals) {
  const g = globals[e.index];
  console.log('  ' + e.name.padEnd(28) + ' index=' + String(e.index).padEnd(6) +
    ' ' + (g ? g.type : '?') + (g && g.mutable ? ' (mut)' : ' (const)'));
}
const expMut = exportedGlobals.filter((e) => globals[e.index] && globals[e.index].mutable);
console.log();
console.log('导出的**可写** global 数:', expMut.length, expMut.length ? '' : '（无需 externalize）');
