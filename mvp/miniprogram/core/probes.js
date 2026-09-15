// V0 特性探针：WXWebAssembly 特性支持矩阵（SIMD/tail-call/EH/bulk-memory/mutable-globals/BigInt-i64 + 跨包路径）
const { envelope, copyResult } = require('./report.js');
const { WA, instantiateByPath } = require('./wasm-helper.js');

// 结果落盘（崩溃保护）：iOS 上某些 wasm 特性会导致微信硬崩溃（非优雅报错），
// 每完成一个探针即写入 storage，崩溃后重进页面仍可取回已完成结果
const STORE_KEY = 'minicad_probe_results';
function persist(results, extra) {
  try {
    wx.setStorageSync(STORE_KEY, {
      at: new Date().toISOString(),
      platform: (extra && extra.platform) || '',
      results: results,
    });
  } catch (e) { /* ignore */ }
}

function now() { return Date.now(); }

// 读取代码包文件字节（主包 .wasm 可读；用于测试字节流实例化）
function readBytes(path) {
  const fs = wx.getFileSystemManager();
  return fs.readFileSync(path);
}

// 每个探针：<1KB wasm，实例化成功 + 导出函数返回正确值 => PASS
const PROBES = [
  {
    id: 'simd',
    title: 'SIMD (v128)',
    desc: 'wasm_i32x4 加法，期望 50',
    paths: ['probes-wasm/simd.wasm', '/probes-wasm/simd.wasm'],
    run(instance) {
      const fn = instance.exports.probe || instance.exports._probe;
      const v = fn(10);
      return v === 50 ? { ok: true, value: v } : { ok: false, value: v, expected: 50 };
    },
  },
  {
    id: 'tailcall',
    title: 'Tail calls (return_call)',
    desc: '65535 层尾递归，期望 2147450880',
    // ★ iOS 实测：JSC 对 return_call 不是优雅报错而是**整个微信崩溃**（真机复验）
    //   本 POC 构建已不使用 -mtail-call，故 iOS 上跳过该项（保留结论）
    skipPlatforms: ['ios'],
    skipReason: 'iOS JSC 实测崩溃（不支持 return_call）；裁剪构建未使用 tail-call，故跳过以保护真机验证',
    paths: ['probes-wasm/tailcall.wasm', '/probes-wasm/tailcall.wasm'],
    run(instance) {
      const fn = instance.exports.probe || instance.exports._probe;
      const v = fn(65535);
      return v === 2147450880 ? { ok: true, value: v } : { ok: false, value: v, expected: 2147450880 };
    },
  },
  {
    id: 'exceptions',
    title: 'wasm-exceptions (try/catch + tag)',
    desc: 'C++ throw/catch 编译为 EH 指令，期望 42',
    paths: ['probes-wasm/exceptions.wasm', '/probes-wasm/exceptions.wasm'],
    // 无导入先试；LinkError 时若平台有 Tag 构造器则以 __cpp_exception tag 重试
    retryImports(WA) {
      if (WA && WA.Tag) {
        try {
          return { env: { __cpp_exception: new WA.Tag({ parameters: ['i32'] }) } };
        } catch (e) { return null; }
      }
      return null;
    },
    run(instance) {
      const fn = instance.exports.probe || instance.exports._probe;
      const v = fn();
      return v === 42 ? { ok: true, value: v } : { ok: false, value: v, expected: 42 };
    },
  },
  {
    id: 'bulkmem',
    title: 'Bulk memory (memory.fill)',
    desc: 'memory.fill 0xAB，期望 10944',
    paths: ['probes-wasm/bulkmem.wasm', '/probes-wasm/bulkmem.wasm'],
    run(instance) {
      const fn = instance.exports.probe || instance.exports._probe;
      const v = fn();
      return v === 10944 ? { ok: true, value: v } : { ok: false, value: v, expected: 10944 };
    },
  },
  {
    id: 'mutableglobals',
    title: 'Mutable globals (export/modify)',
    desc: '导出可变全局 g：初值 7，set(9) 后 get()=9；并区分 JS 侧 Global 对象是否可用',
    paths: ['probes-wasm/mutableglobals.wasm', '/probes-wasm/mutableglobals.wasm'],
    run(instance) {
      const g = instance.exports.g;
      const hasGlobalObj = !!(g && typeof g === 'object' && typeof g.value === 'number');
      const get0 = instance.exports.get();
      instance.exports.set(9);
      const get9 = instance.exports.get();
      const functional = get0 === 7 && get9 === 9;
      if (!functional) {
        return { ok: false, value: 'get0=' + get0 + ' get9=' + get9, detail: 'wasm 内部可变全局读写异常' };
      }
      if (!hasGlobalObj) {
        // iOS JSC 实测：wasm 内部语义正常，但不暴露为 JS Global 对象
        // → 对 wasm-split 是风险信号：secondary 的 imports 需要 Global 对象
        return {
          ok: true,
          value: 'get()/set() 正常；JS 侧无 Global 对象（typeof=' + typeof g + '）',
          jsGlobal: false,
          note: 'wasm 内部可变全局语义正常，但引擎不把导出可变全局暴露为 Global 对象 → JS 无法将其作为 imports 透传给另一实例（wasm-split 风险，见 Gate 0）',
        };
      }
      return { ok: true, value: 'get()/set() 正常 + Global 对象可用', jsGlobal: true };
    },
  },
  {
    id: 'i64bigint',
    title: 'BigInt / i64 导出 (WASM_BIGINT)',
    desc: '导出 int64 函数，期望 BigInt 42n',
    paths: ['probes-wasm/i64bigint.wasm', '/probes-wasm/i64bigint.wasm'],
    run(instance) {
      const fn = instance.exports.probe || instance.exports._probe;
      const v = fn();
      if (typeof v === 'bigint' && v === 42n) return { ok: true, value: String(v) };
      return { ok: false, value: String(v), typeofValue: typeof v, detail: typeof v === 'bigint' ? '值不符' : '返回非 BigInt（引擎对 i64 导出做了 Number 转换或不支持）' };
    },
  },
  {
    id: 'crosspkg',
    title: '跨包路径实例化（主包页 → pkg-cad 内 wasm）',
    desc: '与 simd 同一枚 wasm 放入 pkg-cad，验证跨包路径',
    paths: ['pkg-cad/probe-cross.wasm', '/pkg-cad/probe-cross.wasm'],
    run(instance) {
      const fn = instance.exports.probe || instance.exports._probe;
      const v = fn(10);
      return v === 50 ? { ok: true, value: v } : { ok: false, value: v, expected: 50 };
    },
  },
  {
    id: 'bytesinst',
    title: '字节流实例化（API 边界，非特性门槛）',
    desc: '读主包 wasm 字节 → 以 ArrayBuffer 实例化。结论：WXWebAssembly 只接受路径字符串，故「wasm 分片进多分包」不可行',
    paths: ['probes-wasm/bulkmem.wasm', '/probes-wasm/bulkmem.wasm'],
    bytesMode: true,
    informational: true, // 非特性门槛：无论结果如何都记录为「信息项」，不计入 PASS/FAIL 汇总
    run(instance) {
      const fn = instance.exports.probe || instance.exports._probe;
      const v = fn();
      return v === 10944 ? { ok: true, value: v } : { ok: false, value: v, expected: 10944 };
    },
  },
];

async function runProbe(p) {
  const t0 = now();
  const rec = { id: p.id, title: p.title, desc: p.desc };
  try {
    let res;
    if (p.bytesMode) {
      // 字节流实例化：先读文件字节，再以 ArrayBuffer 实例化（分片方案前置条件）
      const bytes = readBytes(p.paths[0]);
      rec.bytes = bytes && bytes.byteLength;
      const r = await WA.instantiate(bytes, {});
      res = { instance: r.instance || r, path: p.paths[0] + ' (bytes mode)' };
    } else {
      try {
        res = await instantiateByPath(p.paths, {});
      } catch (e1) {
        const retryImports = p.retryImports ? p.retryImports(WA) : null;
        if (retryImports) {
          res = await instantiateByPath(p.paths, retryImports);
          rec.usedTagImport = true;
        } else {
          throw e1;
        }
      }
    }
    rec.path = res.path;
    const out = p.run(res.instance);
    rec.ok = !!out.ok;
    rec.detail = out;
    // 信息项：不参与 PASS/FAIL 汇总（用于记录 API 边界结论）
    if (p.informational) {
      rec.info = true;
      rec.conclusion = out.ok
        ? '支持字节流实例化（可考虑 wasm 分片方案）'
        : '不支持字节流实例化（仅接受路径字符串）→ wasm 分片进多分包方案不可行';
    }
  } catch (e) {
    rec.ok = false;
    rec.error = String(e && e.message ? e.message : e);
    if (e && e.tried) rec.tried = e.tried;
    if (p.informational) {
      rec.info = true;
      rec.conclusion = '不支持字节流实例化（' + rec.error + '）→ wasm 分片进多分包方案不可行';
    }
  }
  rec.ms = now() - t0;
  return rec;
}

async function runAll(onProgress) {
  const env = envelope('probes');
  const platform = (env.env && env.env.platform) || '';
  const results = [];
  persist(results, { platform }); // 标记开始（若首项即崩，也能看出运行过）
  for (const p of PROBES) {
    // 平台跳过项（如 iOS 上的 tailcall：会导致微信硬崩溃）
    if (p.skipPlatforms && p.skipPlatforms.indexOf(platform) >= 0) {
      const rec = { id: p.id, title: p.title, ok: false, skipped: true, reason: p.skipReason, ms: 0 };
      results.push(rec);
      persist(results, { platform });
      if (onProgress) onProgress(p.id, 'skip');
      continue;
    }
    if (onProgress) onProgress(p.id, 'running');
    const rec = await runProbe(p);
    results.push(rec);
    persist(results, { platform }); // 崩溃保护：每项完成即落盘
    if (onProgress) onProgress(p.id, rec.ok ? 'pass' : (rec.info ? 'info' : 'fail'));
  }
  env.results = results;
  env.finishedAt = new Date().toISOString();
  const gate = results.filter((r) => !r.info && !r.skipped); // 信息项/跳过项不计入门槛汇总
  env.summary = {
    total: gate.length,
    pass: gate.filter((r) => r.ok).length,
    informational: results.filter((r) => r.info).length,
    skipped: results.filter((r) => r.skipped).length,
  };
  return env;
}

// 读取上次运行结果（崩溃后重进页面可恢复已完成项）
function restore() {
  try {
    return wx.getStorageSync(STORE_KEY) || null;
  } catch (e) {
    return null;
  }
}

module.exports = { PROBES, runAll, runProbe, copyResult, restore };
