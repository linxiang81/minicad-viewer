// patch-glue-g.mjs — 为【-g 构建的可读版 glue】打 worker 守卫补丁
// 与 patch-glue.mjs（面向 -Oz 压缩版）区别：这里的代码带缩进与换行
// 拆分模式说明：WXWebAssembly 路径式实例化由 instantiateWasm 钩子完成，
//   故 glue 内的 WebAssembly.instantiate 分支无需替换；只需 self.location 守卫。
import { readFileSync, writeFileSync } from 'node:fs';

const targets = process.argv.slice(2);
if (!targets.length) {
  console.error('用法: node patch-glue-g.mjs <glue.js ...>');
  process.exit(1);
}

let patched = 0;
for (const file of targets) {
  let s = readFileSync(file, 'utf8');
  const before = s;

  // 1) worker self.location 守卫：只替换条件行（更稳，不依赖前后格式）
  s = s.replace(
    /else if \(ENVIRONMENT_IS_WORKER\) \{/g,
    'else if (ENVIRONMENT_IS_WORKER && typeof self !== "undefined" && self.location) {'
  );
  // 兜底：单行压缩形态
  s = s.replace(
    /else if\(ENVIRONMENT_IS_WORKER\)\{/g,
    'else if(ENVIRONMENT_IS_WORKER&&typeof self!=="undefined"&&self.location){'
  );

  // 2) TextDecoder 守卫（-g 形态：单行 var UTF8Decoder = new TextDecoder;）
  s = s.replace(
    /var UTF8Decoder = new TextDecoder;/g,
    'var UTF8Decoder = (typeof TextDecoder !== "undefined") ? new TextDecoder() : undefined;'
  );
  s = s.replace(
    /var UTF16Decoder = new TextDecoder\("utf-16le"\);/g,
    'var UTF16Decoder = (typeof TextDecoder !== "undefined") ? new TextDecoder("utf-16le") : undefined;'
  );

  if (s === before) {
    console.error('WARN: 未匹配任何补丁:', file);
  } else {
    writeFileSync(file, s);
    console.log('patched:', file);
    patched++;
  }
}
console.log(patched ? 'PATCH_GLUE_G_DONE' : 'PATCH_GLUE_G_NO_CHANGE');
