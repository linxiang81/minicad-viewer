// p05-escape-funcs.mjs — 把函数名列表转为 binaryen 转义形式（\XX 十六进制小写）
// binaryen 转义集合（实测自 --verbose 输出 + wasm.cpp 惯例）：
//   0x00-0x20（控制字符+空格）、0x22(")、0x27(')、0x28(()、0x29())、0x2c(,)、
//   0x3b(;)、0x5b([)、0x5c(\)、0x5d(])、0x7b({)、0x7d(})、>=0x7f
// 证据：verbose 显示 `(anonymous namespace)` → `\28anonymous\20namespace\29`
//       `, ` → `\2c\20`；`[abi:ne210108]` → `\5babi:ne210108\5d`（: 不转义）
import { readFileSync, writeFileSync } from 'node:fs';

const inPath = process.argv[2];
const outPath = process.argv[3];
if (!inPath || !outPath) {
  console.error('用法: node p05-escape-funcs.mjs <in.txt> <out.txt>');
  process.exit(1);
}

function escapeByte(ch) {
  if (ch <= 0x20 || ch === 0x22 || ch === 0x27 || ch === 0x28 || ch === 0x29 ||
      ch === 0x2c || ch === 0x3b || ch === 0x5b || ch === 0x5c || ch === 0x5d ||
      ch === 0x7b || ch === 0x7d || ch >= 0x7f) {
    return '\\' + ch.toString(16).padStart(2, '0');
  }
  return String.fromCharCode(ch);
}

const lines = readFileSync(inPath, 'utf8').split('\n').filter((l) => l.trim());
const escaped = lines.map((name) => Buffer.from(name, 'utf8').reduce((acc, b) => acc + escapeByte(b), ''));

writeFileSync(outPath, escaped.join('\n') + '\n', 'utf8');
console.log('已转换', escaped.length, '个函数名 →', outPath);
if (escaped.length) {
  console.log('样例:', escaped[0].slice(0, 120));
}
