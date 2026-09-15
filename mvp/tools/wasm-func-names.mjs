// wasm-func-names.mjs — 解析 wasm 的 name 段（函数名），并可按正则筛选输出 --split-funcs 列表
// 用法:
//   node wasm-func-names.mjs <file.wasm> [--filter REGEX] [--out FILE] [--limit N] [--dump N]
// 说明:
//   name 段为 custom section "name" 的 subsection 1（function names）
//   若产物由 wasm-opt --strip-debug 处理过则不含该段（需重建保留）
import { readFileSync, writeFileSync } from 'node:fs';

const argv = process.argv.slice(2);
const file = argv[0];
function argOf(name, dflt) {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : dflt;
}
if (!file) {
  console.error('用法: node wasm-func-names.mjs <file.wasm> [--filter REGEX] [--out FILE] [--limit N] [--dump N]');
  process.exit(1);
}
const filterRe = argOf('--filter') ? new RegExp(argOf('--filter')) : null;
const outFile = argOf('--out', null);
const limit = parseInt(argOf('--limit', '0'), 10);
const dumpN = parseInt(argOf('--dump', '10'), 10);

const buf = readFileSync(file);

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

function readStr(o) {
  const [n, o2] = uleb(o);
  return [buf.subarray(o2, o2 + n).toString('utf8'), o2 + n];
}

let off = 8;
let funcNames = null;
let customSections = [];

while (off < buf.length) {
  const id = buf[off++];
  let size;
  [size, off] = uleb(off);
  const end = off + size;

  if (id === 0) {
    let secName;
    [secName, off] = readStr(off);
    customSections.push(secName);
    if (secName === 'name') {
      // 遍历 subsections
      while (off < end) {
        const subId = buf[off++];
        let subSize;
        [subSize, off] = uleb(off);
        const subEnd = off + subSize;
        if (subId === 1) {
          let count;
          [count, off] = uleb(off);
          const map = new Map();
          for (let i = 0; i < count; i++) {
            let idx;
            [idx, off] = uleb(off);
            let nm;
            [nm, off] = readStr(off);
            map.set(idx, nm);
          }
          funcNames = map;
        } else {
          off = subEnd;
        }
      }
    }
    off = end;
  } else {
    off = end;
  }
}

console.log('文件            :', file);
console.log('custom sections :', customSections.join(', ') || '(none)');

if (!funcNames) {
  console.log();
  console.log('结论: **未找到 name 段**（函数名已被剥离，无法按名拆分）。');
  console.log('     需重建保留 name 段的产物（见 mvp/occt-trim/scripts/p05-build-with-names.sh）。');
  process.exit(2);
}

const all = [...funcNames.entries()].sort((a, b) => a[0] - b[0]);
console.log('具名函数总数    :', all.length);
console.log();
console.log('样例（前 ' + dumpN + ' 个）:');
all.slice(0, dumpN).forEach(([i, n]) => console.log('  ' + String(i).padStart(6) + '  ' + n));

if (filterRe) {
  const matched = all.filter(([, n]) => filterRe.test(n));
  console.log();
  console.log('匹配 /' + filterRe.source + '/ 的函数数:', matched.length);
  matched.slice(0, dumpN).forEach(([i, n]) => console.log('  ' + String(i).padStart(6) + '  ' + n));
  if (outFile) {
    const list = (limit > 0 ? matched.slice(0, limit) : matched).map(([, n]) => n);
    writeFileSync(outFile, list.join('\n') + '\n', 'utf8');
    console.log('已写出', list.length, '个函数名 →', outFile);
  }
}
