// patch-glue.mjs — 把 Emscripten glue 内的 WebAssembly.instantiate* 调用替换为
// WXWebAssembly.instantiate(path, imports)（路径式，支持 .wasm.br 自动解压），
// 让 glue 自身的 receiveInstance 管理实例化后的 table/memory/exports 初始化。
// 用法: node patch-glue.mjs [glue.js 路径...]（默认打补丁 3 个分发位置）
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const targets = process.argv.slice(2).length
  ? process.argv.slice(2)
  : [
      'miniprogram/pkg-cad/glue.js',
      'miniprogram/workers/lib/glue.js',
      'miniprogram/pkg-workers/lib/glue.js',
    ].map((p) => resolve(p));

let totalPatched = 0;
for (const file of targets) {
  let s = readFileSync(file, 'utf8');
  const before = s;

  // 1. instantiateArrayBuffer: getWasmBinary(binaryFile) → WebAssembly.instantiate(binary, imports)
  //    替换为 WXWebAssembly.instantiate(binaryFile, imports)（路径式）
  s = s.replace(
    /var binary=await getWasmBinary\(binaryFile\);var instance=await WebAssembly\.instantiate\(binary,imports\);return instance/g,
    'var _res=await WXWebAssembly.instantiate(binaryFile,imports);return _res'
  );

  // 2. instantiateStreaming: fetch + WebAssembly.instantiateStreaming → 路径式
  s = s.replace(
    /var response=fetch\(binaryFile,\{credentials:"same-origin"\}\);var instantiationResult=await WebAssembly\.instantiateStreaming\(response,imports\);return instantiationResult/g,
    'return WXWebAssembly.instantiate(binaryFile,imports)'
  );

  // 3. WebAssembly.RuntimeError → Error（小程序内 WebAssembly 可能不存在）
  s = s.replace(/new WebAssembly\.RuntimeError\(what\)/g, 'new Error(what)');

  // 4. 守卫 typeof WebAssembly.instantiateStreaming 检查（若 WebAssembly 未定义会抛 TypeError）
  s = s.replace(
    /typeof WebAssembly\.instantiateStreaming==="function"/g,
    '(typeof WebAssembly!=="undefined"&&typeof WebAssembly.instantiateStreaming==="function")'
  );

  // 5. worker 环境：微信 worker 无 self.location → "Cannot read properties of undefined (reading 'location')"
  s = s.replace(
    /else if\(ENVIRONMENT_IS_WORKER\)\{_scriptName=self\.location\.href\}/g,
    'else if(ENVIRONMENT_IS_WORKER&&typeof self!=="undefined"&&self.location){_scriptName=self.location.href}'
  );

  if (s === before) {
    console.error('WARN: no patches applied to', file);
  } else {
    writeFileSync(file, s);
    console.log('patched:', file);
    totalPatched++;
  }
}
console.log(totalPatched > 0 ? 'PATCH_GLUE_DONE' : 'PATCH_GLUE_NO_CHANGE');
