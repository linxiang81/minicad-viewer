const { envInfo, fmtBytes } = require('../../core/report.js');
const { runCombo, restoreGate0, runGate05, restoreGate05 } = require('../../core/worker-tests.js');
const WORKERS_MODE = require('../../core/workers-mode.js');

// 将 Gate 结果 env 渲染为多行文本（Gate 0 / Gate 0.5 共用）
function renderGate(env, label) {
  const steps = env.steps || [];
  const passN = steps.filter((s) => s.ok).length;
  const lines = [
    label + '：' + (env.pass ? 'PASS' : (env.timeout ? '超时/疑似崩溃' : 'FAIL')) +
      '（' + passN + '/' + steps.length + ' 项）',
  ];
  if (env.capability) lines.push('能力: ' + JSON.stringify(env.capability));
  steps.forEach((s) => lines.push((s.ok ? '✓ ' : '✗ ') + s.name + '：' + s.detail));
  if (env.error) lines.push('错误: ' + env.error);
  if (env.timeout) lines.push('（worker 无响应 —— 可能是原生崩溃；已完成项已落盘）');
  return lines.join('\n');
}

Page({
  data: {
    envText: '加载中…',
    running: false,
    workersMode: 'a',
    comboResult: '',
    gate0Result: '',
    gate05Result: '',
    splitResult: '',
  },
  onLoad() {
    const env = envInfo();
    this.setData({
      envText: [
        'platform: ' + env.platform,
        'system: ' + env.system,
        'SDKVersion: ' + env.SDKVersion,
        '微信版本: ' + env.version,
        'model: ' + env.model,
        'benchmarkLevel: ' + env.benchmarkLevel,
        'WXWebAssembly: ' + env.hasWXWebAssembly,
        'WebAssembly(标准): ' + env.hasWebAssembly,
        'Tag 构造器: ' + env.hasTag,
        'envVersion: ' + (env.miniProgram && env.miniProgram.envVersion),
      ].join('\n'),
    });
    // 当前 app.json 的 workers 形态（由 tools/switch-combo.mjs 写入）
    this.setData({ workersMode: WORKERS_MODE.mode });

    // Gate 0 崩溃/卡死保护：恢复上次结果（含已完成项）
    const saved = restoreGate0();
    if (saved && saved.steps && saved.steps.length) {
      const passN = saved.steps.filter((s) => s.ok).length;
      const lines = [
        '【上次结果（恢复）】' + (saved.combo ? saved.combo.id : '') +
          '：' + (saved.pass ? 'PASS' : (saved.timeout ? '超时/崩溃' : 'FAIL')) +
          '（' + passN + '/' + saved.steps.length + ' 项）',
      ];
      saved.steps.forEach((s) => lines.push((s.ok ? '✓ ' : '✗ ') + s.name + '：' + s.detail));
      if (saved.error) lines.push('错误: ' + saved.error);
      this.setData({ gate0Result: lines.join('\n') });
    }

    // Gate 0.5 崩溃/卡死保护：恢复上次结果
    const saved05 = restoreGate05();
    if (saved05 && saved05.steps && saved05.steps.length) {
      this.setData({ gate05Result: '【上次结果（恢复）】' + renderGate(saved05, 'Gate 0.5') });
    }
  },
  goProbes() {
    wx.navigateTo({ url: '/pages/probes/probes' });
  },
  goTest() {
    wx.navigateTo({ url: '/pkg-cad/pages/test/test' });
  },
  async runComboA() { this.runCombo('comboA'); },
  async runComboB() { this.runCombo('comboB'); },
  // Gate 0：Cross-WASM 状态共享（wasm-split 前置判决点）
  async runGate0A() { this.runGate0('comboA'); },
  async runGate0B() { this.runGate0('comboB'); },
  async runGate0(which) {
    if (this.data.running) return;
    const { COMBOS, runGate0 } = require('../../core/worker-tests.js');
    const combo = COMBOS[which];
    this.setData({ running: true, gate0Result: which + ' Gate 0 运行中…（最长 35s；逐项落盘，崩溃后可恢复）' });
    const env = await runGate0(combo, {
      timeoutMs: 35000,
      onStep: (m) => {
        this.setData({ gate0Result: which + ' ' + (m.ok ? '✓' : '✗') + ' ' + m.name + ' — ' + m.detail });
      },
    });
    const steps = env.steps || [];
    const passN = steps.filter((s) => s.ok).length;
    const lines = [
      which + ' Gate 0：' + (env.pass ? 'PASS' : (env.timeout ? '超时/疑似崩溃' : 'FAIL')) +
        '（' + passN + '/' + steps.length + ' 项）',
    ];
    steps.forEach((s) => lines.push((s.ok ? '✓ ' : '✗ ') + s.name + '：' + s.detail));
    if (env.error) lines.push('错误: ' + env.error);
    if (env.timeout) lines.push('（worker 无响应 —— 可能是原生崩溃；已完成项已落盘）');
    this.setData({ running: false, gate0Result: lines.join('\n') });
    this.lastGate0 = env;
  },
  copyGate0() {
    if (!this.lastGate0) return;
    const { copyResult } = require('../../core/report.js');
    copyResult(this.lastGate0);
  },
  // Gate 0.5：JS 创建共享 Global（wasm-split 的另一种 ABI；指引 §5）
  async runGate05A() { this.runGate05('comboA'); },
  async runGate05B() { this.runGate05('comboB'); },
  async runGate05(which) {
    if (this.data.running) return;
    const { COMBOS, runGate05 } = require('../../core/worker-tests.js');
    const combo = COMBOS[which];
    this.setData({ running: true, gate05Result: which + ' Gate 0.5 运行中…（最长 35s；逐项落盘，崩溃后可恢复）' });
    const env = await runGate05(combo, {
      timeoutMs: 35000,
      onCapability: (cap) => {
        this.setData({ gate05Result: which + ' 能力探测: ' + JSON.stringify(cap) });
      },
      onStep: (m) => {
        this.setData({ gate05Result: which + ' ' + (m.ok ? '✓' : '✗') + ' ' + m.name + ' — ' + m.detail });
      },
    });
    this.setData({ running: false, gate05Result: which + ' ' + renderGate(env, 'Gate 0.5') });
    this.lastGate05 = env;
  },
  copyGate05() {
    const { copyResult } = require('../../core/report.js');
    if (this.lastGate05) {
      copyResult(this.lastGate05);
      return;
    }
    const saved = restoreGate05();
    if (saved) copyResult(saved);
    else wx.showToast({ title: '暂无结果', icon: 'none' });
  },
  // P0.5 拆分模式（primary=BREP核心 / secondary=STEP闭包 + JS 创建 shared globals）
  // 注意：微信限制「同一 preloadRule 的所有分包总和 ≤ 2MB」（本工程两包合计 ~2.7MB），
  // 故 preloadRule 只预下载 pkg-cad；pkg-step 通过导航到其页面按需触发下载。
  async ensureStepPackage() {
    if (this._stepPkgReady) return true;
    this.setData({ splitResult: '正在下载 pkg-step 分包…（导航触发）' });
    const ok = await new Promise((resolve) => {
      wx.navigateTo({
        url: '/pkg-step/pages/info/info',
        success: () => {
          setTimeout(() => {
            wx.navigateBack({ complete: () => resolve(true) });
          }, 400);
        },
        fail: () => resolve(false),
      });
    });
    if (ok) this._stepPkgReady = true;
    return ok;
  },
  async runSplit() {
    if (this.data.running) return;
    const { runSplit } = require('../../core/worker-tests.js');
    this.setData({ running: true, splitResult: 'P0.5 拆分模式准备中…' });
    const pkgOk = await this.ensureStepPackage();
    if (!pkgOk) {
      this.setData({ running: false, splitResult: 'pkg-step 分包下载失败（无法加载 secondary）' });
      return;
    }
    this.setData({ splitResult: 'P0.5 拆分模式运行中…（最长 120s；含两阶段实例化 + 8 件解析）' });
    const env = await runSplit({
      timeoutMs: 120000,
      onStage: (m) => {
        this.setData({ splitResult: 'P0.5 阶段: ' + m.stage + ' ' + JSON.stringify(m).slice(0, 160) });
      },
      onProgress: (name, ok) => {
        this.setData({ splitResult: 'P0.5 进行中: ' + name + ' ' + (ok ? 'PASS' : 'FAIL') });
      },
    });
    const s = env.summary || {};
    const lines = [
      'P0.5 拆分模式: ' + (env.results && env.results.length && s.total === s.pass ? 'PASS' : (env.timeout ? '超时' : 'FAIL')) +
        '（' + (s.pass != null ? s.pass + '/' + s.total : '?') + ' 件）',
      '两阶段实例化: ' + (env.instantiateMs != null ? env.instantiateMs + 'ms' : 'n/a'),
      'placeholder 转发次数: ' + (env.placeholderCalls != null ? env.placeholderCalls : 'n/a'),
      '解析总耗时: ' + (s.totalParseMs != null ? s.totalParseMs + 'ms' : 'n/a') +
        ' / 测量: ' + (s.totalMeasureMs != null ? s.totalMeasureMs + 'ms' : 'n/a'),
    ];
    if (env.error) lines.push('错误: ' + env.error);
    if (env.stages) env.stages.forEach((st) => lines.push('  [' + st.stage + '] ' + JSON.stringify(st).slice(0, 120)));
    this.setData({ running: false, splitResult: lines.join('\n') });
    this.lastSplit = env;
  },
  copySplit() {
    if (!this.lastSplit) return;
    const { copyResult } = require('../../core/report.js');
    copyResult(this.lastSplit);
  },
  async runCombo(which) {
    if (this.data.running) return;
    const { COMBOS } = require('../../core/worker-tests.js');
    const combo = COMBOS[which];
    this.setData({ running: true, comboResult: which + ' 运行中…（含 worker 实例化 + 8 件解析，最长 2 分钟）' });
    const env = await runCombo(combo, {
      onProgress: (name, ok) => {
        this.setData({ comboResult: which + ' 进行中：' + name + ' ' + (ok ? 'PASS' : 'FAIL') });
      },
      onStage: (m) => {
        this.setData({ comboResult: which + ' 阶段：' + JSON.stringify(m) });
      },
    });
    const summary = env.summary || { total: '?', pass: '?' };
    const lines = [
      which + ' 结果：' + (env.ok ? 'PASS' : 'FAIL') +
        '（' + summary.pass + '/' + summary.total + ' 件）',
      'worker 实例化耗时: ' + (summary.instantiateMs != null ? summary.instantiateMs + 'ms' : 'n/a'),
      '解析总耗时: ' + (summary.totalParseMs != null ? summary.totalParseMs + 'ms' : 'n/a'),
      '测量总耗时: ' + (summary.totalMeasureMs != null ? summary.totalMeasureMs + 'ms' : 'n/a'),
    ];
    if (env.error) lines.push('错误: ' + env.error);
    if (env.timeout) lines.push('（超时）');
    this.setData({ running: false, comboResult: lines.join('\n'), lastEnv: env });
    this.lastEnv = env;
  },
  copyComboResult() {
    if (!this.lastEnv) return;
    const { copyResult } = require('../../core/report.js');
    copyResult(this.lastEnv);
  },
});
