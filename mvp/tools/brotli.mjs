// brotli.mjs — wasm → wasm.br（q11）+ G1 体积记录
// 用法: node brotli.mjs --wasm <occt.wasm> [--out <occt.wasm.br>] [--limit-bytes 1991488]
import { readFileSync, writeFileSync, statSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const here = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
function argOf(name, dflt) {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : dflt;
}
const wasmPath = resolve(here, argOf('--wasm', '../occt-trim/dist-trim/occt-wasm.wasm'));
const outPath = resolve(here, argOf('--out', wasmPath + '.br'));
const limitBytes = parseInt(argOf('--limit-bytes', String(1.9 * 1024 * 1024)), 10);

const wasm = readFileSync(wasmPath);
const t0 = Date.now();
const br = zlib.brotliCompressSync(wasm, {
  params: {
    [zlib.constants.BROTLI_PARAM_QUALITY]: 11,
    [zlib.constants.BROTLI_PARAM_SIZE_HINT]: wasm.length,
  },
});
writeFileSync(outPath, br);
const ms = Date.now() - t0;

const mb = (n) => (n / 1024 / 1024).toFixed(3) + 'MB';
console.log('wasm     :', wasm.length, 'bytes', mb(wasm.length));
console.log('wasm.br  :', br.length, 'bytes', mb(br.length));
console.log('ratio    :', (br.length / wasm.length * 100).toFixed(2) + '%');
console.log('time     :', ms + 'ms (q11)');
console.log('limit    :', limitBytes, 'bytes (' + mb(limitBytes) + ')');

const pass = br.length <= limitBytes;
console.log(pass ? 'G1_SIZE_PASS' : 'G1_SIZE_FAIL');
if (!pass) process.exit(1);
