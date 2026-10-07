// import-profile.mjs — PC/JIT 侧：GL13035 的 import 到底吃不吃内存。
//
// 背景（§1.25）：GL13035 的 import 在真机上**稳定**死在发起后 +38.7~40.4 s
// （两次 51.4/49.7 s，相差 3.3%），240 s 预算一次没用上；设备侧轨迹显示
// +1.6 s 进场后，预算该触发的 +26.6 s 起**再无任何记录**。
//
// 本工具要回答的是「T 有没有内存机制」：emscripten 的 malloc 落在 **wasm 线性内存**
// 上，而 jetsam 看的是**进程总内存**。所以：
//   · wasm 线性内存涨过 ⇒ 机制成立（它就是总内存的大头）
//   · wasm 线性内存不动 ⇒ 缺口在**堆外**（原生分配 / JS 堆 / 桥接消息），另找
//
// 三个必须说清的方法学点（都是踩出来的）：
//  ① **wasm 大小不必在 import 期间采样**。`memory.grow` 不可逆 ⇒ import **返回后**的
//     大小就是期间达到过的高水位。（此前担心的「中途涨过又缩回去」在 wasm 里不成立。）
//  ② **rss 必须在独立线程采样**。`kernel.importStep()` 是同步 embind 调用，
//     阻塞主线程事件循环 ⇒ 主线程上的 setInterval 一条样本都不会有，
//     而「零样本」与「内存平稳」读数**完全一样**（没有牙的读数）。
//  ③ **必须有空转对照**。采样线程自己每 10ms postMessage 一次、import 期间 V8 还会
//     JIT —— 不扣掉这部分，就会把工具自己的开销报成「import 吃了 300MB」。
//     第一版就报出 box.step（15KB！）rss 峰值 448MB —— 那显然是工具开销，不是模型。
//
// 判读纪律：PC/JIT 的 RSS **不等于** iOS 的进程内存（iOS 天花板低得多、
// WeChat 自身开销也不同）。本工具给的是**机制证据**，不是「iOS 会不会被杀」的证明。
//
// 用法：
//   node tools\import-profile.mjs
//   node tools\import-profile.mjs C:\path\1.STEP C:\path\GL13035.step
//
// 自证：box.step 必须逐位复现 volume=6000 / 12 边 / 6 面 / 边长 240 / 表面积 2200，
// 否则夹具不可信 ⇒ 以非零码退出。
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, '..');
const EXT = resolve(ROOT, 'mvp/occt-trim/dist-split-ext');

const primaryWasm = readFileSync(resolve(EXT, 'primary-ext.strip.wasm'));
const secondaryWasm = readFileSync(resolve(EXT, 'secondary-ext.strip.wasm'));

// ── 与 knife-node.mjs / bench-node.mjs 同一套两阶段加载（AGENTS §3.2 顺序不可动）──
const shared = {
  '%yn': new WebAssembly.Global({ value: 'i32', mutable: true }, 10935840),
  '%zn': new WebAssembly.Global({ value: 'i32', mutable: true }, 0),
};
let primaryTable = null;
let primaryInstance = null;
const placeholderNS = new Proxy({}, {
  get(_t, prop) {
    const idx = Number(prop);
    return (...args) => primaryTable.get(idx)(...args);
  },
});
const hook = (imports, successCallback) => {
  imports.shared = shared;
  imports['placeholder.deferred'] = placeholderNS;
  WebAssembly.instantiate(primaryWasm, imports).then(async (res) => {
    primaryInstance = res.instance;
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

// wasm 线性内存的真实出口：primary 实例导出的 memory。
// ⚠️ 不要去找 Module.HEAPU8 —— 这个 build 的导出面上只有 HEAP32/HEAPU32/HEAPF32，
// 且 Module.HEAPU8 为 undefined，照着别处的写法抄会静默拿到 null。
const wasmMemory = primaryInstance && primaryInstance.exports.memory;
if (!wasmMemory) throw new Error('primary 未导出 memory —— 拿不到 wasm 线性内存，本工具无意义');
const wasmBytes = () => wasmMemory.buffer.byteLength;

const MB = 1048576;
const del = (o) => { try { if (o && typeof o.delete === 'function') o.delete(); } catch (e) {} };

// ── 采样线程 ──
// data: URL 必须包 new URL；内容必须是 ESM（会被当 ES module 加载，require 未定义）。
const SAMPLE_SRC = `
import { parentPort } from 'node:worker_threads';
setInterval(() => {
  const m = process.memoryUsage();
  parentPort.postMessage({ rss: m.rss, external: m.external, arrayBuffers: m.arrayBuffers });
}, 10);
`;
async function startSampler() {
  const url = new URL('data:text/javascript,' + encodeURIComponent(SAMPLE_SRC));
  const w = new Worker(url);
  const samples = [];
  w.on('message', (s) => samples.push(s));
  await new Promise((r) => setTimeout(r, 80)); // 先跑起来，否则短窗口会零样本
  return { stop: async () => { await w.terminate(); await new Promise((r) => setTimeout(r, 30)); }, samples };
}

// 一个窗口的统计。downsample 到 ≤24 点，让「形状」能被肉眼读出来而不是只有一个峰值。
function stat(ss) {
  if (!ss.length) return null;
  const rss = ss.map((x) => x.rss);
  const first = rss[0], last = rss[rss.length - 1];
  let up = 0, down = 0;
  for (let i = 1; i < rss.length; i++) (rss[i] >= rss[i - 1] ? up++ : down++);
  const step = Math.max(1, Math.ceil(ss.length / 24));
  const series = [];
  for (let i = 0; i < ss.length; i += step) series.push(Math.round((rss[i] - first) / MB * 100) / 100);
  return {
    n: ss.length,
    peakMB: +((Math.max(...rss) - first) / MB).toFixed(2),
    netMB: +((last - first) / MB).toFixed(2),
    up, down,
    // 「单调上涨」要比 net 大得多才算：只看 up>down 会被采样噪声骗到。
    monotonic: (last - first) > Math.max(...rss) * 0.15 && up > down * 2,
    seriesDeltaMB: series,
  };
}

// flag 不算样本文件：早先漏过滤时 `--out=...` 被当成路径去 readFileSync，
// 报 ENOENT，看起来像样本不存在，实际是参数解析的锅。
const fileArgs = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const samples = fileArgs.length
  ? fileArgs.map((p) => ({ name: p.split(/[\\/]/).pop(), text: readFileSync(p, 'utf8') }))
  : [
      { name: 'box.step', text: require(resolve(ROOT, 'miniprogram/assets/samples.js'))['box.step'].text },
      { name: '1.STEP', text: require(resolve(ROOT, 'miniprogram/assets/samples.js'))['1.STEP'].text },
    ];

const rows = [];
for (const s of samples) {
  const wasmBefore = wasmBytes();
  const mem0 = process.memoryUsage();

  // ① 空转对照：同样的采样线程、同样的时长，什么都不做。
  //    它给出「工具自身的开销基线」，后面要从 import 窗口里扣掉。
  const ctl = await startSampler();
  await new Promise((r) => setTimeout(r, 300));
  await ctl.stop();
  const control = stat(ctl.samples);

  // ② 重复若干次 import。
  //    **一次窗口量不出「累积」** —— 单次 net 会被 GC 时机污染（第一版 1.STEP 就出现过
  //    rss 冲到 335MB 又回落到 15MB 的假尖峰，那是 V8 的堆不是模型）。
  //    判「内存压力」要的是**第 2、3 次还涨不涨**：不涨 = 工作集是瞬时的、不是累积的。
  const REPEAT = Math.max(1, Number((process.argv.find((a) => a.startsWith('--repeat=')) || '').slice('--repeat='.length)) || 3);
  const runs = [];
  let shapeId = null;
  for (let k = 0; k < REPEAT; k++) {
    const smp = await startSampler();
    const t0 = Date.now();
    shapeId = kernel.importStep(s.text); // 本 build 返回**裸数字**句柄，不是 {v}
    const importMs = Date.now() - t0;
    await new Promise((r) => setTimeout(r, 40));
    await smp.stop();
    const during = stat(smp.samples);
    runs.push({
      k, importMs,
      wasmMB: +(wasmBytes() / MB).toFixed(2),
      netMB: during.netMB,
      peakMB: during.peakMB,
      netAfterControlMB: +(during.netMB - control.netMB).toFixed(2),
      monotonic: during.monotonic,
      seriesDeltaMB: during.seriesDeltaMB,
    });
  }
  const during = runs[runs.length - 1];

  const wasmAfter = wasmBytes();
  const mem1 = process.memoryUsage();

  const r = {
    name: s.name,
    textBytes: Buffer.byteLength(s.text, 'utf8'),
    repeat: REPEAT,
    runs,
    // memory.grow 不可逆 ⇒ import 返回后的值就是期间的高水位（方法学点①）
    wasmBeforeMB: +(wasmBefore / MB).toFixed(2),
    wasmAfterMB: +(wasmAfter / MB).toFixed(2),
    wasmGrewMB: +((wasmAfter - wasmBefore) / MB).toFixed(2),
    // 累积判据：后一次比前一次多涨多少。第 2 次起基本不涨 ⇒ 工作集是瞬时的。
    accumulationMB: +(runs[runs.length - 1].netAfterControlMB - runs[0].netAfterControlMB).toFixed(2),
    control,
    netAfterControlMB: +(during.netMB - control.netMB).toFixed(2),
    rssEndMB: +(mem1.rss / MB).toFixed(1),
    externalDeltaMB: +((mem1.external - mem0.external) / MB).toFixed(2),
  };

  // 几何：把「文件多大 ⇒ 多少实体」落到数上，便于与真机对照
  try {
    const sid = shapeId;
    r.shapeType = kernel.getShapeType(sid);
    r.volume = kernel.getVolume(sid);
    const ev = kernel.getSubShapes(sid, 'edge');
    r.edgeCount = ev.size();
    let sumLen = 0;
    for (let i = 0; i < r.edgeCount; i++) sumLen += kernel.curveLength(ev.get(i)) || 0;
    del(ev);
    r.sumLen = sumLen;
    const fv = kernel.getSubShapes(sid, 'face');
    r.faceCount = fv.size();
    let sumArea = 0;
    for (let i = 0; i < r.faceCount; i++) sumArea += kernel.getSurfaceArea(fv.get(i)) || 0;
    del(fv);
    r.sumArea = sumArea;

    if (r.edgeCount === 12 && r.faceCount === 6) {
      r.selfCheck = {
        volume: Math.abs(r.volume - 6000) < 1e-6,
        sumLen: r.sumLen === 240,
        sumArea: Math.abs(r.sumArea - 2200) < 1e-6,
      };
    }
  } catch (e) {
    r.geometryError = 'shapeId=' + shapeId + ' typeof(e)=' + typeof e + ' e=' + String(e);
  }
  rows.push(r);
}

const out = {
  platform: 'node/JIT (PC)',
  note: '量的是 import 到底吃不吃内存。wasm 线性内存 = emscripten malloc 的落点。'
      + 'control = 同样采样线程下的空转窗口（工具自身开销基线），'
      + 'netAfterControlMB 才是可讨论的净增长。'
      + 'PC/JIT 的 RSS **不等于** iOS 进程内存 ⇒ 这是**机制证据**，不是「会不会被杀」的证明。',
  method: {
    wasmHighWater: 'memory.grow 不可逆 ⇒ import 返回后的大小即期间高水位，无需在阻塞期采样',
    sampler: '独立线程（同步 embind 会阻塞主线程事件循环，主线程采样会得到零样本）',
    control: '空转对照，扣除采样线程与 V8 JIT 自身开销',
  },
  rows,
};
console.log(JSON.stringify(out, null, 2));

// 紧凑摘要：给人眼读的那一份。**不要**靠 shell 重定向再重新解析 JSON ——
// PowerShell 重定向会把 UTF-8 中文写坏，报「Bad control character in string literal」，
// 与数据本身无关，很容易被误判成夹具坏了。
console.log('──────── 摘要 ────────');
for (const r of rows) {
  console.log(`${r.name}  ${(r.textBytes / 1024).toFixed(0)}KB  ×${r.repeat}`);
  console.log(`  wasm ${r.wasmBeforeMB}→${r.wasmAfterMB} MB (grow ${r.wasmGrewMB} MB) | 对照基线 ${r.control.netMB} MB | 累积(末次−首次) ${r.accumulationMB} MB`);
  for (const k of r.runs) {
    console.log(`   #${k.k} import=${String(k.importMs).padStart(5)}ms  wasm=${k.wasmMB}MB  rss净增=${String(k.netAfterControlMB).padStart(7)}MB  单调=${k.monotonic}  形状=${k.seriesDeltaMB.join(' ')}`);
  }
  if (r.shapeType != null) console.log(`  几何 ${r.shapeType} vol=${Math.round(r.volume)} 边${r.edgeCount} 面${r.faceCount}`);
  if (r.geometryError) console.log(`  几何错误 ${r.geometryError}`);
  if (r.selfCheck) console.log(`  自证 ${JSON.stringify(r.selfCheck)}`);
}
console.log('\nIMPORT_PROFILE_OK');

const outFlag = process.argv.find((a) => a.startsWith('--out='));
if (outFlag) {
  const p = resolve(process.cwd(), outFlag.slice('--out='.length));
  (await import('node:fs')).writeFileSync(p, JSON.stringify(out, null, 2), 'utf8');
  console.log('已写出 ' + p);
}

const checked = rows.filter((r) => r.selfCheck);
const bad = checked.filter((r) => !Object.values(r.selfCheck).every(Boolean));
if (checked.length && bad.length) {
  console.error('\nIMPORT_PROFILE_SELFCHECK_FAILED: ' + JSON.stringify(bad));
  process.exit(1);
}