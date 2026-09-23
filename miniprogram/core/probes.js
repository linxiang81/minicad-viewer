// probes.js — 平台特性探针矩阵（**仅测试页使用**，不参与产品运行路径）。
//
// 来源：POC `mvp/miniprogram/core/probes.js`（只读参考），按产品需要裁剪：
//   - 保留 <1KB wasm 探针（SIMD / tail-call / wasm-EH / bulk-memory / mutable-globals / BigInt-i64）
//   - 新增产品相关平台检查（WXWebAssembly.Global、Worker、TextDecoder）
//   - 内联原 POC 的 report.js / wasm-helper.js 依赖（避免为测试再增两个模块）
//
// iOS 注意：tail-call 探针在 iOS 上会**整个微信硬崩溃**（JSC 不支持 return_call，
// 见 AGENTS 平台约束 #7），故 iOS 平台直接跳过（保留结论，不冒真机崩溃风险）。
//
// 崩溃保护：每完成一项立即落盘 storage，崩溃后重进页面仍可取回已完成结果。
const STORE_KEY = 'minicad_probe_results';

function wa() {
  if (typeof WXWebAssembly !== 'undefined') return WXWebAssembly;
  if (typeof WebAssembly !== 'undefined') return WebAssembly;
  return undefined;
}

// 读取主包内 wasm 字节（约束 #3：只能读主包；约束 #4：后缀须为 .wasm）
function readBytes(path) {
  return wx.getFileSystemManager().readFileSync(path);
}

// 依次尝试候选路径（有无前导斜杠两种形态），记录哪条成功
function instantiateByPath(paths, imports) {
  const A = wa();
  const tried = [];
  const list = paths.slice();
  return new Promise((resolve, reject) => {
    function attempt() {
      if (!list.length) {
        const err = new Error('all paths failed: ' + tried.map((t) => t.path + ' => ' + t.error).join(' | '));
        err.tried = tried;
        reject(err);
        return;
      }
      const p = list.shift();
      let r;
      try {
        r = A.instantiate(p, imports);
      } catch (e) {
        tried.push({ path: p, error: String((e && e.message) || e) });
        attempt();
        return;
      }
      Promise.resolve(r).then((res) => {
        resolve({ instance: res.instance || res, path: p });
      }).catch((e) => {
        tried.push({ path: p, error: String((e && e.message) || e) });
        attempt();
      });
    }
    attempt();
  });
}

function envInfo() {
  const info = {};
  try {
    const sys = wx.getSystemInfoSync();
    info.platform = sys.platform; // devtools | android | ios
    info.system = sys.system;
    info.SDKVersion = sys.SDKVersion;
    info.version = sys.version; // 微信版本
    info.model = sys.model;
    info.benchmarkLevel = sys.benchmarkLevel;
  } catch (e) { info.error = String(e); }
  try {
    const ai = wx.getAccountInfoSync();
    info.envVersion = ai.miniProgram && ai.miniProgram.envVersion; // develop/trial/release
    info.appId = (ai.miniProgram && ai.miniProgram.appId) || '';
  } catch (e) { info.accountError = String(e); }
  info.hasWXWebAssembly = typeof WXWebAssembly !== 'undefined';
  info.hasWebAssembly = typeof WebAssembly !== 'undefined';
  return info;
}

// ── wasm 探针（<1KB/枚；实例化成功 + 导出函数返回期望值 => PASS）──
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
    skipPlatforms: ['ios'],
    skipReason: 'iOS JSC 实测崩溃（不支持 return_call）；裁剪构建未使用 tail-call，跳过以保护真机',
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
    retryImports(A) {
      if (A && A.Tag) {
        try { return { env: { __cpp_exception: new A.Tag({ parameters: ['i32'] }) } }; } catch (e) { return null; }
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
    title: 'Mutable globals (导出可变全局)',
    desc: '导出可变全局 g：初值 7，set(9) 后 get()=9；并检查 JS 侧 Global 对象是否可用',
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
        // iOS JSC 实测：wasm 内部语义正常，但不把导出可变全局暴露为 JS Global 对象
        // → 对 wasm-split 是风险信号（secondary 的 imports 需要 Global 对象，见 §3.2）
        return {
          ok: true,
          value: 'get()/set() 正常；JS 侧无 Global 对象（typeof=' + typeof g + '）',
          jsGlobal: false,
          note: 'wasm 内部语义正常，但引擎不暴露导出可变全局 → 走「JS 创建 shared globals」方案（§3.2）',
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
      if (typeof v === 'bigint' && v === BigInt(42)) return { ok: true, value: String(v) };
      return {
        ok: false, value: String(v), typeofValue: typeof v,
        detail: typeof v === 'bigint' ? '值不符' : '返回非 BigInt（引擎对 i64 导出做了 Number 转换或不支持）',
      };
    },
  },
  {
    id: 'bytesinst',
    title: '字节流实例化（API 边界，信息项）',
    desc: '读主包 wasm 字节 → 以 ArrayBuffer 实例化；结论：WXWebAssembly 只接受路径字符串',
    paths: ['probes-wasm/bulkmem.wasm', '/probes-wasm/bulkmem.wasm'],
    bytesMode: true,
    informational: true,
    run(instance) {
      const fn = instance.exports.probe || instance.exports._probe;
      const v = fn();
      return v === 10944 ? { ok: true, value: v } : { ok: false, value: v, expected: 10944 };
    },
  },
];

// ── 产品相关平台检查（不需要 wasm 文件）──
function platformChecks() {
  const out = [];
  const add = (id, title, fn) => {
    let rec = { id, title };
    try { rec = Object.assign(rec, fn()); } catch (e) { rec.ok = false; rec.error = String((e && e.message) || e); }
    out.push(rec);
  };
  add('wx-global', 'WXWebAssembly.Global 构造器（§3.2 共享 globals 前置）', () => {
    const A = wa();
    const has = !!(A && typeof A.Global === 'function');
    if (!has) return { ok: false, value: '不可用', note: 'wasm-split 加载序列要求 JS 可创建共享 Global' };
    const g = new A.Global({ value: 'i32', mutable: true }, 7);
    const rw = g.value === 7;
    g.value = 9;
    return rw && g.value === 9
      ? { ok: true, value: '可创建/读写可变 i32 Global' }
      : { ok: false, value: '创建成功但读写异常' };
  });
  add('worker', 'wx.createWorker（OCCT 只在 Worker 线程运行）', () => {
    const has = typeof wx !== 'undefined' && typeof wx.createWorker === 'function';
    return has ? { ok: true, value: '可用' } : { ok: false, value: '不可用' };
  });
  add('textdecoder', 'TextDecoder（约束 #2：-sTEXTDECODER=1 自包含）', () => {
    const has = typeof TextDecoder === 'function';
    return has ? { ok: true, value: '存在' } : { ok: false, value: '缺失', note: '需构建带 -sTEXTDECODER=1' };
  });
  add('instantiate', 'wasm 实例化 API 形态', () => {
    const A = wa();
    if (!A) return { ok: false, value: '无 wasm API' };
    return { ok: true, value: 'instantiate=' + typeof A.instantiate + ' compile=' + typeof A.compile };
  });
  return out;
}

function persist(results, info) {
  try {
    wx.setStorageSync(STORE_KEY, {
      at: new Date().toISOString(),
      platform: (info && info.platform) || '',
      results,
    });
  } catch (e) { /* ignore */ }
}

function restore() {
  try { return wx.getStorageSync(STORE_KEY) || null; } catch (e) { return null; }
}

async function runProbe(p, A) {
  const t0 = Date.now();
  const rec = { id: p.id, title: p.title, desc: p.desc };
  try {
    let res;
    if (p.bytesMode) {
      const bytes = readBytes(p.paths[0]);
      rec.bytes = bytes && bytes.byteLength;
      const r = await A.instantiate(bytes, {});
      res = { instance: r.instance || r, path: p.paths[0] + ' (bytes mode)' };
    } else {
      try {
        res = await instantiateByPath(p.paths, {});
      } catch (e1) {
        const retryImports = p.retryImports ? p.retryImports(A) : null;
        if (retryImports) { res = await instantiateByPath(p.paths, retryImports); rec.usedTagImport = true; }
        else throw e1;
      }
    }
    rec.path = res.path;
    const out = p.run(res.instance);
    rec.ok = !!out.ok;
    rec.detail = out;
    if (p.informational) {
      rec.info = true;
      rec.conclusion = out.ok
        ? '支持字节流实例化（可考虑 wasm 分片方案）'
        : '不支持字节流实例化（仅接受路径字符串）→ wasm 分片进多分包方案不可行';
    }
  } catch (e) {
    rec.ok = false;
    rec.error = String((e && e.message) || e);
    if (e && e.tried) rec.tried = e.tried;
    if (p.informational) { rec.info = true; rec.conclusion = '不支持字节流实例化（' + rec.error + '）'; }
  }
  rec.ms = Date.now() - t0;
  return rec;
}

// 运行全部探针（含平台检查）。onProgress(id, status) 用于页面刷新。
async function runAll(onProgress) {
  const A = wa();
  const info = envInfo();
  const results = [];
  persist(results, info);
  // 1) 平台检查（无崩溃风险，先跑）
  for (const rec of platformChecks()) {
    results.push(rec);
    persist(results, info);
    if (onProgress) onProgress(rec.id, rec.ok ? 'pass' : 'fail');
  }
  // 2) wasm 探针
  if (!A) {
    for (const p of PROBES) {
      results.push({ id: p.id, title: p.title, ok: false, skipped: true, reason: '无 wasm API', ms: 0 });
    }
    persist(results, info);
  } else {
    for (const p of PROBES) {
      if (p.skipPlatforms && p.skipPlatforms.indexOf(info.platform) >= 0) {
        const rec = { id: p.id, title: p.title, ok: false, skipped: true, reason: p.skipReason, ms: 0 };
        results.push(rec);
        persist(results, info);
        if (onProgress) onProgress(p.id, 'skip');
        continue;
      }
      if (onProgress) onProgress(p.id, 'running');
      const rec = await runProbe(p, A);
      results.push(rec);
      persist(results, info);
      if (onProgress) onProgress(p.id, rec.ok ? 'pass' : (rec.info ? 'info' : 'fail'));
    }
  }
  const gate = results.filter((r) => !r.info && !r.skipped);
  return {
    kind: 'probes',
    env: info,
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    results,
    summary: {
      total: gate.length,
      pass: gate.filter((r) => r.ok).length,
      informational: results.filter((r) => r.info).length,
      skipped: results.filter((r) => r.skipped).length,
    },
  };
}

module.exports = { PROBES, envInfo, platformChecks, runAll, runProbe, restore };
