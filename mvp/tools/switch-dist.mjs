// switch-dist.mjs — 在小程序工程内切换 OCCT 变体（step = STEP+BREP 全量；brep = BREP-only）
// 用法: node switch-dist.mjs step | brep
//   step: occt-trim/dist-trim        → pkg-cad/{glue.js,occt.wasm.br}  （2.59MB br，仅模拟器）
//   brep: occt-trim/dist-trim-brep   → 同上（1.47MB br，可真机预览；无 importStep）
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const here = dirname(fileURLToPath(import.meta.url));
const mode = process.argv[2];
if (mode !== 'step' && mode !== 'brep') {
  console.error('用法: node switch-dist.mjs step | brep');
  process.exit(1);
}
const distDir = resolve(here, '..', 'occt-trim', mode === 'brep' ? 'dist-trim-brep' : 'dist-trim');
const mp = resolve(here, '..', 'miniprogram');
const wasmPath = join(distDir, 'occt-wasm.wasm');
if (!existsSync(wasmPath)) {
  console.error('缺少', wasmPath);
  process.exit(1);
}

// 1. brotli q11 → pkg-cad/occt.wasm.br
const wasm = readFileSync(wasmPath);
const br = zlib.brotliCompressSync(wasm, {
  params: {
    [zlib.constants.BROTLI_PARAM_QUALITY]: 11,
    [zlib.constants.BROTLI_PARAM_SIZE_HINT]: wasm.length,
    [zlib.constants.BROTLI_PARAM_LGWIN]: 24,
  },
});
writeFileSync(join(mp, 'pkg-cad', 'occt.wasm.br'), br);

// 2. glue → pkg-cad / workers/lib / pkg-workers/lib
const glue = readFileSync(join(distDir, 'occt-wasm.js'), 'utf8');
writeFileSync(join(mp, 'pkg-cad', 'glue.js'), glue);
writeFileSync(join(mp, 'workers', 'lib', 'glue.js'), glue);
writeFileSync(join(mp, 'pkg-workers', 'lib', 'glue.js'), glue);

console.log(`已切换到 ${mode} 变体：`);
console.log('  wasm    :', wasm.length, 'bytes');
console.log('  wasm.br :', br.length, 'bytes (' + (br.length / 1024 / 1024).toFixed(2) + 'MB)');
console.log('  glue    :', glue.length, 'bytes');
console.log('  修改了 3 份 glue —— 需重新运行 patch-glue.mjs 打 WXWebAssembly 补丁：');
console.log('  node mvp/tools/patch-glue.mjs mvp/miniprogram/pkg-cad/glue.js mvp/miniprogram/workers/lib/glue.js mvp/miniprogram/pkg-workers/lib/glue.js');
