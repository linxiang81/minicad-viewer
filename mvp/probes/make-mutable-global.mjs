// 手工装配 mutable-globals 探针 wasm（66 字节）并写盘 + Node 验证。
// 对应 WAT 见 mutableglobals.wat；等价逻辑无法用 emcc 表达（C 数据符号驻留线性内存，
// 不产生 wasm 可变全局导出），故按二进制格式手工装配。
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const bytes = new Uint8Array([
  // magic + version
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
  // type section: t0=()->i32, t1=(i32)->()
  0x01, 0x09, 0x02, 0x60, 0x00, 0x01, 0x7f, 0x60, 0x01, 0x7f, 0x00,
  // function section: func0=t0, func1=t1
  0x03, 0x03, 0x02, 0x00, 0x01,
  // global section: g : mut i32 = 7
  0x06, 0x06, 0x01, 0x7f, 0x01, 0x41, 0x07, 0x0b,
  // export section: "g"(global 0), "get"(func 0), "set"(func 1)
  0x07, 0x11, 0x03,
  0x01, 0x67, 0x03, 0x00,
  0x03, 0x67, 0x65, 0x74, 0x00, 0x00,
  0x03, 0x73, 0x65, 0x74, 0x00, 0x01,
  // code section: get => global.get 0; set => local.get 0, global.set 0
  0x0a, 0x0d, 0x02,
  0x04, 0x00, 0x23, 0x00, 0x0b,
  0x06, 0x00, 0x20, 0x00, 0x24, 0x00, 0x0b,
]);

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, 'mutableglobals.wasm');
writeFileSync(out, bytes);
console.log('wrote', out, bytes.length, 'bytes');

// Node 验证（标准 WebAssembly）
const { instance } = await WebAssembly.instantiate(bytes, {});
const g = instance.exports.g;
if (!g || typeof g.value !== 'number') throw new Error('g is not a WebAssembly.Global');
if (g.value !== 7) throw new Error('g initial value != 7: ' + g.value);
instance.exports.set(9);
if (instance.exports.get() !== 9) throw new Error('set(9) then get() != 9');
console.log('Node verification PASS (g.value=' + g.value + ', get()=' + instance.exports.get() + ')');
