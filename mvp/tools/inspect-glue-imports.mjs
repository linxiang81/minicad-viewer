// 诊断：打印 glue 内 imports/instantiate 相关代码片段（定位为何 env 缺失）
import { readFileSync } from 'node:fs';

const p = process.argv[2];
const s = readFileSync(p, 'utf8');
const pats = [
  'wasi_snapshot_preview1',
  'asmLibraryArg',
  'instantiateArrayBuffer',
  'getWasmBinary',
  '"env"',
  "'env'",
  'wasmBinary',
];

for (const pat of pats) {
  let idx = -1;
  let n = 0;
  while ((idx = s.indexOf(pat, idx + 1)) >= 0) {
    n++;
    if (n > 2) break;
    console.log('=== ' + pat + '  #' + n + '  @' + idx + ' ===');
    console.log(JSON.stringify(s.substring(Math.max(0, idx - 300), idx + 220)));
    console.log();
  }
  if (n === 0) console.log('=== ' + pat + ' 未找到 ===\n');
}
