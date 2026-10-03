// bench-node.mjs — PC（JIT）侧吞吐基线，与真机 bench-probe 同输入 / 同循环 / 同时长。
//
// 为什么需要第三个点：真机只会给「安卓 vs iOS」两个数，但那个比值里混着
// **CPU 差距**和**无 JIT 的解释器税**。加一个 PC（JIT，同一台开发机）基线，
// 就能把「iPhone 比安卓慢」拆成「硅片差多少」+「解释器罚多少」。
//
// 循环体刻意与 miniprogram/workers/parse-worker.js 的 bench-probe 完全一致：
//   kernel.getVolume(shapeId)  —— 纯计算、零显式分配、零 embind 对象创建
// 输入也一致：assets/samples.js 的 box.step。
// → 三端数字可以直接相除，不需要任何换算假设。
//
// 用法: node tools\bench-node.mjs
// 判读：比值 ≫ 5 即「无 JIT 解释执行」是主因（计划 §1.1）；
//       本机 ~1450 ops/s，实测 iOS 28.7 ops/s ⇒ 约 50×。
// 注：V8 对 wasm 有 Liftoff→TurboFan 分层编译，短跑测到的是**混合**值；
//     两侧同样短跑，故对照仍成立，但绝对值不是稳态数字。
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, '..');
const EXT = resolve(ROOT, 'mvp/occt-trim/dist-split-ext');
const MS = Number(process.argv[2] || 3000);

const primaryWasm = readFileSync(resolve(EXT, 'primary-ext.strip.wasm'));
const secondaryWasm = readFileSync(resolve(EXT, 'secondary-ext.strip.wasm'));

// ── 与 p05-node-test.mjs 同一套两阶段加载（§3.2 顺序不可动）──
const shared = {
  '%yn': new WebAssembly.Global({ value: 'i32', mutable: true }, 10935840),
  '%zn': new WebAssembly.Global({ value: 'i32', mutable: true }, 0),
};
let primaryTable = null;
let placeholderCalls = 0;
const placeholderNS = new Proxy({}, {
  get(_t, prop) {
    const idx = Number(prop);
    return (...args) => { placeholderCalls++; return primaryTable.get(idx)(...args); };
  },
});
const hook = (imports, successCallback) => {
  imports.shared = shared;
  imports['placeholder.deferred'] = placeholderNS;
  WebAssembly.instantiate(primaryWasm, imports).then(async (res) => {
    primaryTable = res.instance.exports.__indirect_function_table;
    if (!primaryTable) throw new Error('primary 未导出 __indirect_function_table');
    await WebAssembly.instantiate(secondaryWasm, { primary: res.instance.exports, shared });
    successCallback(res.instance, res.module);
  });
  return {};
};
const glueSrc = readFileSync(resolve(EXT, 'occt-wasm.js'), 'utf8');
let factory;
if (/export\s+default/.test(glueSrc)) {
  const mod = await import(pathToFileURL(resolve(EXT, 'occt-wasm.js')).href);
  factory = mod.default || mod.createOcctWasm || mod;
} else {
  factory = require(resolve(EXT, 'occt-wasm.js'));
}
const Module = await factory({ instantiateWasm: hook });
const kernel = new Module.OcctKernel();

// 计时器精度自检：与 bench-probe 同一段逻辑。1 表示 Date.now() 分辨率为 1ms
// （两次取值之间无工作，落在同一毫秒是正常的），**不**表示计时器被冻结。
let zeroDiffs = 0, minDiff = Infinity;
const SAMPLES = 400;
for (let i = 0; i < SAMPLES; i++) {
  const a = Date.now(); const b = Date.now(); const d = b - a;
  if (d === 0) zeroDiffs++; else if (d < minDiff) minDiff = d;
}

const boxText = require(resolve(ROOT, 'miniprogram/assets/samples.js'))['box.step'].text;
const tImp = Date.now();
const shapeId = kernel.importStep(boxText);
const importMs = Date.now() - tImp;

const t0 = Date.now();
let iterations = 0;
while (Date.now() - t0 < MS) { kernel.getVolume(shapeId); iterations++; }
const elapsedMs = Date.now() - t0;

const out = {
  platform: 'node/JIT (PC 基线)',
  ms: MS,
  iterations,
  elapsedMs,
  opsPerSec: iterations * 1000 / elapsedMs,
  avgUsPerOp: elapsedMs * 1000 / iterations,
  importMs,
  timerZeroDiffRatio: zeroDiffs / SAMPLES,
  timerResolutionMs: minDiff === Infinity ? null : minDiff,
  placeholderCalls,
  note: '与真机 bench-probe 同输入同循环；直接与安卓/iOS 的 opsPerSec 相除即可',
};
console.log(JSON.stringify(out, null, 2));
console.log('\nBENCH_NODE_OK');
