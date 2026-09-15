// G2 测试页（位于 pkg-cad 分包内，避免跨包加载复杂度）
const { runAll } = require('../../../core/cad-tests.js');
const { envelope, copyResult, fmtBytes } = require('../../../core/report.js');

const WASM_PATHS = ['pkg-cad/occt.wasm.br', '/pkg-cad/occt.wasm.br'];

Page({
  data: {
    running: false,
    statusText: '待开始',
    elapsed: 0,
    stages: [],
    rows: [],
    summary: '',
    envText: '',
  },
  onLoad() {
    const env = envelope('cad-g2');
    this.setData({
      envText: env.env.platform + ' / 基础库 ' + env.env.SDKVersion + ' / 微信 ' + env.env.version,
    });
  },
  onUnload() {
    this.stopTimer();
  },
  stopTimer() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  },
  // 状态发布：同时写入独立状态行 + 阶段日志（带相对时间），便于定位卡点
  setStatus(text) {
    const dt = this._t0 ? ((Date.now() - this._t0) / 1000).toFixed(1) + 's' : '0.0s';
    console.log('[test]', dt, text);
    const stages = this.data.stages.concat([{ dt: dt, text: String(text) }]).slice(-16);
    this.setData({ statusText: String(text), stages: stages });
  },
  async start() {
    if (this.data.running) return;
    this._t0 = Date.now();
    this.setData({ running: true, elapsed: 0, stages: [], rows: [], summary: '', statusText: '实例化 wasm…' });
    this.stopTimer();
    this._timer = setInterval(() => {
      this.setData({ elapsed: Math.floor((Date.now() - this._t0) / 1000) });
    }, 1000);

    // 体积信息（stat 代码包文件，尽力而为）
    let wasmSize;
    try {
      const fs = wx.getFileSystemManager();
      const stat = await new Promise((resolve, reject) => {
        fs.stat({ path: WASM_PATHS[0], success: resolve, fail: reject });
      });
      wasmSize = stat.stats && stat.stats.size;
    } catch (e) { wasmSize = null; }

    const createOcctWasm = require('../../glue.js');

    const t0 = Date.now();
    let Module;
    try {
      Module = await createOcctWasm({
        locateFile: () => 'pkg-cad/occt.wasm.br',
      });
    } catch (e) {
      const detail = [
        'wasm 实例化失败: ' + (e && e.message),
        'stack: ' + String(e && e.stack || '').slice(0, 1200),
        'WXWebAssembly: ' + (typeof WXWebAssembly !== 'undefined'),
        'WXWebAssembly.instantiate: ' + (typeof WXWebAssembly !== 'undefined' && typeof WXWebAssembly.instantiate),
        'WebAssembly: ' + (typeof WebAssembly !== 'undefined'),
        'glue 导出类型: ' + Object.prototype.toString.call(createOcctWasm),
      ].join('\n');
      console.error('[test] instantiate failed', detail, e);
      this.stopTimer();
      this.setData({ running: false });
      this.setStatus(detail);
      return;
    }
    const instantiateMs = Date.now() - t0;
    this.setStatus('实例化 OK（' + instantiateMs + 'ms' + (wasmSize ? '，' + fmtBytes(wasmSize) : '') + '）');

    const self = this;
    let env;
    try {
      env = await runAll(Module, (name, status) => {
        self.setStatus(name + ' → ' + status);
      });
    } catch (e) {
      this.stopTimer();
      this.setData({ running: false });
      this.setStatus('测试异常: ' + (e && e.message ? e.message : e));
      return;
    }
    this.stopTimer();

    this.lastEnv = env;
    this.lastEnv.instantiateMs = instantiateMs;
    const rows = env.results.map((r) => ({
      name: r.name,
      ok: !!r.ok,
      line1: r.ok
        ? 'PASS  解析 ' + r.parseMs + 'ms / 测量 ' + r.measureMs + 'ms'
        : 'FAIL  ' + (r.error || ('误差 ' + (r.goldenDelta ? r.goldenDelta.maxErr : '?'))),
      line2: r.metrics
        ? '体积 ' + r.metrics.volume.toFixed(4) + ' 面积 ' + r.metrics.area.toFixed(4) +
          ' 边 ' + r.metrics.edgeCount + ' 三角形 ' + r.metrics.triangleCount +
          ' 最大误差 ' + (r.goldenDelta ? Number(r.goldenDelta.maxErr.toExponential(3)) : '?')
        : '',
    }));
    this.setData({
      running: false,
      rows,
      summary: (env.summary ? env.summary.pass + '/' + env.summary.total + ' PASS，解析总耗时 ' + env.summary.totalParseMs + 'ms，测量总耗时 ' + env.summary.totalMeasureMs + 'ms' : '') +
        '（变体: ' + env.buildVariant + '，内存警告: ' + env.memoryWarnings + '）',
    });
    this.setStatus('完成');
  },
  copy() {
    if (this.lastEnv) copyResult(this.lastEnv);
  },
});
