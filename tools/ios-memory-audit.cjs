// 在独立 Node 进程内运行产品 Worker；WXWebAssembly 仅替换为 Node 引擎，不能代替真机。
// node tools/ios-memory-audit.cjs --case release|retain|parse [--file path]
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const assert = require('assert/strict');
const ROOT = path.resolve(__dirname, '..');
const MP = path.join(ROOT, 'miniprogram');
const arg = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i < 0 ? fallback : process.argv[i + 1];
};
const mode = arg('--case', 'release');
assert(['release', 'retain', 'parse'].includes(mode), 'unknown case');
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const file = mode === 'parse' ? arg('--file', 'C:/Users/linxi/Desktop/06L.stp')
  : path.join(ROOT, 'mvp/miniprogram/assets/box.step.json');
const input = fs.readFileSync(file);
const report = { at: new Date().toISOString(), mode, runtime: process.version, platform: process.platform,
  sample: { file: path.basename(file), bytes: input.length, sha256: sha(input) },
  wasm: {}, snapshots: [], growth: [], nativeIOSBytes: null, allocatorLiveBytes: null };
let onMessage, memory, settled = false;
let resolveDone, rejectDone;
const done = new Promise((resolve, reject) => { resolveDone = resolve; rejectDone = reject; });
const started = Date.now();
const snapshot = (stage) => report.snapshots.push({ stage, ms: Date.now() - started,
  wasmBytes: memory ? memory.buffer.byteLength : null, node: process.memoryUsage() });
const originalGrow = WebAssembly.Memory.prototype.grow;
WebAssembly.Memory.prototype.grow = function (pages) {
  const point = { beforeBytes: this.buffer.byteLength, deltaPages: pages };
  try { const result = originalGrow.call(this, pages); point.ok = true; return result; }
  catch (e) { point.ok = false; throw e; }
  finally { point.afterBytes = this.buffer.byteLength; report.growth.push(point); }
};
global.WXWebAssembly = {
  Global: WebAssembly.Global,
  async instantiate(p, imports) {
    const filename = String(p).replace(/^\//, '');
    const bytes = zlib.brotliDecompressSync(fs.readFileSync(path.join(MP, filename)));
    report.wasm[filename] = sha(bytes);
    const result = await WebAssembly.instantiate(bytes, imports);
    if (result.instance.exports.memory) memory = result.instance.exports.memory;
    return result;
  },
};
global.worker = {
  onMessage(fn) { onMessage = fn; },
  postMessage(msg) {
    if (msg.type === 'stage-guard') {
      snapshot(msg.stage + ':enter');
      queueMicrotask(() => onMessage({ type: 'stage-guard-ack', id: msg.id, stage: msg.stage }));
    }
    if (msg.type === 'progress' && /^churn:/.test(msg.stage)) snapshot(msg.stage);
    if (msg.type === 'ready') {
      snapshot('ready');
      queueMicrotask(() => onMessage(mode === 'parse'
        ? { type: 'parse', id: 1, method: 'importStep', text: input.toString('latin1'),
          linearDeflection: 0.1, angularDeflection: 0.5, statsOnly: true, wire: 'typed' }
        : { type: 'churn-probe', id: 1, text: input.toString('latin1'), mode, iterations: 200000 }));
    }
    if (msg.type === 'fatal' || msg.type === 'error') {
      report.error = msg;
      if (!settled) { settled = true; rejectDone(new Error(msg.message || msg.error)); }
    }
    if (msg.type === 'result' || msg.type === 'stage-result') {
      snapshot('result');
      report.result = msg;
      if (!settled) { settled = true; resolveDone(); }
    }
  },
};
(async () => {
  let failure;
  try {
    require(path.join(MP, 'workers/parse-worker.js'));
    onMessage({ type: 'init' });
    await done;
    if (mode === 'parse') {
      assert(report.result.measures.triangleCount > 0);
      if (report.sample.sha256 === '7bc8d66b2ad9367004f266450f5b092ddd135152f734f2b0993bdaafa668bab8') {
        assert.equal(report.result.measures.triangleCount, 46710);
      }
    } else {
      const s = report.result.stats;
      assert.equal(s.iterations, 200000);
      assert.equal(s.afterReleaseAll.shapeCount, 0);
      assert(s.checkpoints.length <= 34);
      if (mode === 'release') {
        assert(s.checkpoints.every((p) => p.shapeCount === 1));
        assert(s.checkpoints.every((p) => p.wasmBytes === s.before.wasmBytes));
      } else assert.equal(s.beforeReleaseAll.shapeCount, 2400001);
    }
    report.pass = true;
  } catch (e) { report.pass = false; report.failure = String(e.stack || e); failure = e; }
  finally {
    if (onMessage) onMessage({ type: 'dispose', closeId: 2 });
    WebAssembly.Memory.prototype.grow = originalGrow;
  }
  const out = path.join(ROOT, 'logs', 'ios-memory-audit-' + mode + '.json');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ pass: report.pass, mode, result: mode === 'parse' ? report.result && report.result.measures
    : report.result && report.result.stats, memory: report.snapshots.slice(-1), out }, null, 2));
  if (failure) console.error(failure);
  process.exit(report.pass ? 0 : 1);
})();
