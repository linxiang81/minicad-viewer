// 诊断实验：页面状态通过 ctx 传入。
const { persistTrail } = require('./diag');
const { experimentList } = require('./diag-experiments');
const { readStepText } = require('./file-intake');
const { normalizeResult } = require('./model');
const { classify } = require('./errors');
const DIAG_BUILD = 'diag-20260916-churn-release-v1';

  // ── 诊断实验（plan-IOS §五-B；仅诊断用，不进入正常用户流程）──
  // 每次实验使用独立新 Worker；B0 无 Worker；B1–B5 不创建 WebGL（错误态下 renderer 尚未创建）。
  function __runExperiment(ctx, name, times) {
    if (ctx.bridge) return Promise.resolve({ err: '加载进行中，稍后再试' });
    times = Math.max(1, Math.min(5, Number(times) || 1));
    const list = experimentList(name);
    const runs = [];
    const self = ctx;
    async function loop() {
      for (let i = 0; i < times; i++) {
        for (const n of list) {
          if (self.destroyed) break;
          persistTrail({ kind: 'diag-start', experiment: n, seq: i + 1 });
          const r = await _runOneExperiment(self, n, i + 1);
          runs.push(r);
          // 每项跑完立刻落盘：真机上 B3 可能直接把进程带走，而报告只在批次末尾复制一次 ——
          // 那样前面 B2 的耗时也跟着没了。落盘后即使被杀，重开文件 → 错误页「复制详情」
          // 的 trail 里仍保留着已完成各项的结果。
          try {
            persistTrail({
              kind: 'diag-run', experiment: n, seq: r.seq, ok: !!r.ok,
              stage: r.stage || null, err: r.err || null,
              totalMs: r.totalMs != null ? r.totalMs : null,
              stages: r.stages || null, wasmBytes: r.wasmBytes || null,
            });
          } catch (e) {}
        }
      }
      const pass = runs.filter((r) => r.ok).length;
      const report = {
        build: DIAG_BUILD,
        at: new Date().toISOString(),
        experiment: name,
        total: runs.length,
        pass,
        failed: runs.filter((r) => !r.ok).map((r) => r.experiment + ':' + (r.err || '')),
        runs,
      };
      self.lastDiagReport = report;
      return report;
    }
    return loop();
  }

  async function _runOneExperiment(ctx, name, seq) {
    ctx.lastWorkerDiag = null;
    const p = ctx.params;
    const rep = { experiment: name, seq, at: Date.now(), viewerExisted: !!ctx.viewer };
    const t0 = Date.now();
    try {
      if (name === 'B0') {
        rep.ok = true;
        rep.note = '环境基线：不创建 Worker、不创建 WebGL';
        rep.totalMs = Date.now() - t0;
        return rep;
      }
      if (name === 'B7') {
        // 使用本地缓存结果仅渲染：独立验证同一模型的显示能力（诊断夹具）
        const app = ctx.app || getApp();
        const cached = app && app.globalData && app.globalData.__diagParsed;
        if (!cached) { rep.ok = false; rep.err = '无缓存解析结果（先运行 B5/B6 或正常加载）'; return rep; }
        ctx.parsed = cached;
        const viewer = ctx.ensureViewer();
        if (!viewer) { rep.ok = false; rep.err = 'renderer 创建失败'; return rep; }
        viewer.setModel(cached);
        viewer.setGrid(true);
        rep.ok = true;
        rep.rendered = true;
        rep.tri = cached.measures && cached.measures.triangleCount;
        rep.totalMs = Date.now() - t0;
        return rep;
      }
      if (p.format !== 'step' && p.format !== 'brep') { rep.ok = false; rep.err = '仅支持 STEP/BREP'; return rep; }
      if (!p.savedPath) { rep.ok = false; rep.err = '无本地文件路径'; return rep; }
      const method = p.format === 'brep' ? 'fromBREP' : 'importStep';
      const tr = Date.now();
      // 小样本探针不读取 06L，避免大文件字符串影响对照的进程基线。
      const probeOnly = ['B1', 'G1', 'G2', 'G2R', 'G3', 'G3Q'].indexOf(name) >= 0;
      // 诊断必须与生产读同一条路径（readStepText）。这里曾用 readFileText —— iOS 原生 utf8
      // 解码遇 GBK 等非法字节返回空串，GL13035 于是被读成 0 字节，B2/B3 拿空串去
      // importStep，报出 `failed to read STEP data`：把「读文件失败」伪装成「解析失败」。
      let text = '';
      if (!probeOnly) {
        text = await readStepText(p.savedPath); // 空结果会当场抛 STEP_READ_EMPTY
      }
      rep.fileBytes = text.length;
      rep.readMs = Date.now() - tr;
      const tInit = Date.now();
      const bridge = await ctx._createReadyBridge();
      bridge.onDiag((d) => { ctx.lastWorkerDiag = d; });
      try {
        rep.initMs = Date.now() - tInit;
        rep.wire = bridge.getWire();
        const t2 = Date.now();
        if (name === 'B1') {
          rep.ok = true; // 初始化后即关闭
        } else if (name === 'G1') {
          // D1 实验：绕过 OCCT 直接 grow 线性内存至目标值（grow:<N>MB 逐级写入持久化轨迹）
          try { persistTrail({ kind: 'stage', stage: 'G1:grow-to-256MB', phase: 'enter' }); } catch (e) {}
          const r = await bridge.growProbe(256);
          rep.grow = r.stats || { mb: null };
          rep.parseMs = Date.now() - t2;
          rep.ok = true;
        } else if (name === 'G2' || name === 'G2R' || name === 'G3' || name === 'G3Q') {
          // G2 完整释放 arena 句柄；G2R 保留句柄，单独运行才能与旧探针对照。
          const sampleText = _boxSampleText(ctx);
          if (!sampleText) { rep.ok = false; rep.err = '缺少 box.step 样本'; return rep; }
          if (name === 'G2' || name === 'G2R') {
            const mode = name === 'G2R' ? 'retain' : 'release';
            bridge.onProgress((o) => {
              if (typeof o.iterations === 'number') ctx.setProgress('内存诊断：' + o.iterations + ' / 200000', Math.round(o.iterations / 2000));
            });
            try { persistTrail({ kind: 'stage', stage: name + ':churn-200k', phase: 'enter', mode, build: DIAG_BUILD }); } catch (e) {}
            const rc = await bridge.churnProbe(sampleText, 200000, mode);
            rep.churn = rc.stats || null;
            rep.probeSample = 'box.step';
          } else {
            const secs = name === 'G3Q' ? 5 : 25;
            try { persistTrail({ kind: 'stage', stage: 'G3:spin-' + secs + 's', phase: 'enter' }); } catch (e) {}
            const rs = await bridge.spinProbe(sampleText, secs);
            rep.spin = rs.stats || null;
          }
          rep.parseMs = Date.now() - t2;
          rep.ok = true;
        } else if (name === 'T1') {
          // D1 实验：截断扫描 —— 各前缀在独立新 Worker 中 import，定位崩溃的规模悬崖
          // 注意：平台不允许并发多个 Worker，先关闭本实验的外层桥，扫描内逐个建/关
          try { await bridge.close(); } catch (e) {}
          // 精细阈值扫描（设备实测 1MB 存活、2MB 死亡 → 细分定位安全上限，供 iOS 产品兜底提示）
          const ladder = [262144, 524288, 1048576, 1310720, 1572864, 1835008, 2097152, 4194304].filter((n) => n < text.length);
          ladder.push(text.length);
          rep.sweep = [];
          for (let n of ladder) {
            const kb = Math.round(n / 1024);
            persistTrail({ kind: 'stage', stage: 'T1:' + kb + 'KB', phase: 'enter' });
            const item = { kb, full: n >= text.length };
            let b2 = null;
            try {
              const ti = Date.now();
              b2 = await ctx._createReadyBridge();
              item.initMs = Date.now() - ti;
              b2.onDiag((d) => { ctx.lastWorkerDiag = d; });
              try {
                const r = await b2.parse({ fileName: p.name, method, text: text.slice(0, n), stopAfter: 'import' });
                item.ok = true;
                item.stage = r.stage;
                item.stats = r.stats || null;
                item.wasmBytes = ctx.lastWorkerDiag && ctx.lastWorkerDiag.memory ? ctx.lastWorkerDiag.memory.bytes : null;
                item.placeholderCalls = ctx.lastWorkerDiag && ctx.lastWorkerDiag.geometry ? ctx.lastWorkerDiag.geometry.placeholderCalls : null;
              } catch (e) {
                // 截断的 STEP 大概率在 EOF 处报错 —— 需要的是错误诊断里的 wasmBytes / 跳板计数（增长量化）
                item.ok = false;
                item.err = String((e && e.message) || e).slice(0, 120);
                item.wasmBytes = ctx.lastWorkerDiag && ctx.lastWorkerDiag.memory ? ctx.lastWorkerDiag.memory.bytes : null;
                item.placeholderCalls = ctx.lastWorkerDiag && ctx.lastWorkerDiag.geometry ? ctx.lastWorkerDiag.geometry.placeholderCalls : null;
              }
            } catch (e) {
              item.ok = false;
              item.err = 'init: ' + String((e && e.message) || e).slice(0, 120);
            } finally {
              if (b2) { try { await b2.close(); } catch (e) {} }
            }
            rep.sweep.push(item);
          }
          rep.ok = true; // 扫描本身完成即 ok；逐项结果看 sweep
        } else if (name === 'B2') {
          const r = await bridge.parse({ fileName: p.name, method, text, stopAfter: 'import' });
          rep.stage = r.stage; rep.stats = r.stats || null; rep.ok = true;
          // 耗时不在 stats 里：finishEarly('import', {sampleHash}) 只回 sampleHash，
          // 阶段计时在 diagnostics.stages。不取就等于白跑一趟。
          rep.stages = (r.diagnostics && r.diagnostics.stages) || null;
          rep.wasmBytes = (r.diagnostics && r.diagnostics.memory && r.diagnostics.memory.bytes) || null;
        } else if (name === 'B8') {
          // 只跑到 measure 就停（import + measure 两段），回执的 stages 里就有 measure 毫秒数。
          // 编号 B8 而非 B7：B7 已被「用缓存结果仅渲染」的显示验证占用（viewer/index.js:914），
          // 撞名会让默认批次去跑一个需要先有 B5/B6 缓存、且会创建 WebGL 的实验。
          // 存在的理由：B3 要连跑四段，在 iOS 上两次没写出回执；而「整改后 measure 省了多少」
          // 只需要前两段。放在 B3 之前 —— 排在后面的东西，进程一死就拿不到。
          const r = await bridge.parse({ fileName: p.name, method, text, stopAfter: 'measure' });
          rep.stage = r.stage; rep.stats = r.stats || null; rep.ok = true;
          // 耗时不在 stats 里：finishEarly('measure', …) 的 stats 只有 measures/bbox，
          // 阶段计时在 diagnostics.stages。不取就等于白跑一趟。
          rep.stages = (r.diagnostics && r.diagnostics.stages) || null;
          rep.wasmBytes = (r.diagnostics && r.diagnostics.memory && r.diagnostics.memory.bytes) || null;
        } else if (name === 'B3') {
          const r = await bridge.parse({ fileName: p.name, method, text, stopAfter: 'faces' });
          rep.stage = r.stage; rep.stats = r.stats || null; rep.ok = true;
          // B3 − B2 ≈ measure + edges + faces 的合计耗时（真文件，非样本）
          rep.stages = (r.diagnostics && r.diagnostics.stages) || null;
          rep.wasmBytes = (r.diagnostics && r.diagnostics.memory && r.diagnostics.memory.bytes) || null;
        } else if (name === 'B4') {
          const r = await bridge.parse({ fileName: p.name, method, text, statsOnly: true });
          rep.measures = r.measures || null; rep.mesh = r.mesh || null; rep.ok = true;
        } else if (name === 'B5') {
          const r = await bridge.parse({ fileName: p.name, method, text });
          normalizeResult(r);
          r.metadata = r.metadata || {};
          r.metadata.sourceFile = p.name;
          ctx._cacheParsedForDiag(r);
          rep.ok = true;
          rep.tri = r.measures && r.measures.triangleCount;
          rep.resultBytes = _approxResultBytes(ctx, r);
        } else if (name === 'B6') {
          const r = await bridge.parse({ fileName: p.name, method, text });
          normalizeResult(r);
          r.metadata = r.metadata || {};
          r.metadata.sourceFile = p.name;
          ctx.parsed = r;
          ctx._cacheParsedForDiag(r);
          rep.parseMs = Date.now() - t2;
          rep.ok = true;
        } else {
          rep.ok = false; rep.err = '未知实验 ' + name; return rep;
        }
        rep.parseMs = name === 'B1' ? 0 : (Date.now() - t2);
      } finally {
        const tc = Date.now();
        try { await bridge.close(); } catch (e) {}
        rep.closeMs = Date.now() - tc;
      }
      if (name === 'B6' && !ctx.destroyed) {
        const viewer = ctx.ensureViewer();
        if (!viewer) { rep.ok = false; rep.err = 'renderer 创建失败'; }
        else { viewer.setModel(ctx.parsed); viewer.setGrid(true); rep.rendered = true; }
      }
      rep.wasmBytes = rep.churn && rep.churn.afterReleaseAll ? rep.churn.afterReleaseAll.wasmBytes
        : (ctx.lastWorkerDiag && ctx.lastWorkerDiag.memory ? ctx.lastWorkerDiag.memory.bytes : null);
      rep.totalMs = Date.now() - t0;
      return rep;
    } catch (e) {
      rep.ok = false;
      if (e && e.probeStats) rep.churn = e.probeStats;
      rep.err = String((e && e.message) || e);
      rep.category = classify(rep.err).category;
      rep.totalMs = Date.now() - t0;
      return rep;
    }
  }

  // 内置 box.step 样本文本（G2/G3 探针用；text 或 base64 两种存储）
  function _boxSampleText(ctx) {
    try {
      const samples = require('../assets/samples');
      const s = samples['box.step'];
      if (!s) return null;
      if (s.text != null) return s.text;
      if (s.b64) {
        const ab = wx.base64ToArrayBuffer(s.b64);
        const u8 = new Uint8Array(ab);
        let str = '';
        for (let i = 0; i < u8.length; i++) str += String.fromCharCode(u8[i]);
        return str;
      }
    } catch (e) {}
    return null;
  }

  function _approxResultBytes(ctx, r) {
    let n = 0;
    const add = (x) => {
      if (!x) return;
      if (typeof x.byteLength === 'number') n += x.byteLength;
      else if (typeof x.length === 'number') n += x.length * 4;
    };
    if (r.mesh) { add(r.mesh.positions); add(r.mesh.normals); add(r.mesh.indices); }
    add(r.edgePoints); add(r.edgeGroups); add(r.faceGroups);
    return n;
  }


module.exports = { DIAG_BUILD, __runExperiment };
