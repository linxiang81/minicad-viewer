// viewer — 3D 查看器：canvas + 工具栏 + 信息面板 + Worker 桥 + 生命周期释放
const { createViewer } = require('../../render/viewer-render');
const { createBridge } = require('../../core/worker-bridge');
const { loadModel } = require('../../core/model');
const { translate } = require('../../core/errors');
const history = require('../../core/history');

const EDGE_TYPE_ZH = { line: '直线', circle: '圆', arc: '圆弧', bspline: 'B样条', bezier: '贝塞尔', other: '其它' };
const UNIT_FACTOR = { mm: 1, cm: 0.1, inch: 1 / 25.4 };

function fmtLen(v, unit) {
  if (v == null || isNaN(v)) return '—';
  const f = UNIT_FACTOR[unit] || 1;
  return (v * f).toFixed(3) + ' ' + unit;
}
function fmtVec3(arr, unit) {
  if (!arr) return '—';
  const f = UNIT_FACTOR[unit] || 1;
  return `(${(arr[0] * f).toFixed(2)}, ${(arr[1] * f).toFixed(2)}, ${(arr[2] * f).toFixed(2)})`;
}
function fmtSize(b) {
  if (b == null) return '';
  if (b < 1024) return b + 'B';
  if (b < 1048576) return (b / 1024).toFixed(1) + 'KB';
  return (b / 1048576).toFixed(1) + 'MB';
}

Page({
  data: {
    fileName: '', fileFormat: '', fileSizeText: '',
    loading: true, progressText: '准备中…', percent: 0,
    ready: false, error: '',
    triangleCount: 0, edgeCount: 0, positionCount: 0,
    mode: 'shaded',
    showModes: false, showViews: false,
    measureMode: false,
    gridOn: false,
    unit: 'mm',
    edgeInfo: null,
    canvasW: 0, canvasH: 0,
    measurePanel: false,
  },

  onLoad(options) {
    const app = getApp();
    this.bridge = null;
    this.viewer = null;
    this.rect = null;
    this.parsed = null;
    this.touchStart = null;
    this.params = {
      savedPath: options.savedPath ? decodeURIComponent(options.savedPath) : (options.path || ''),
      name: options.name ? decodeURIComponent(options.name) : (options.name || '模型'),
      format: options.format || '',
      size: Number(options.size) || 0,
    };
    if (!this.params.savedPath && options.path) {
      // supportedMaterials 聊天打开：临时文件，格式由扩展名推断
      this.params.format = require('../../core/file-intake').detectFormat(options.path) || this.params.format;
    }
    this.setData({
      fileName: this.params.name,
      fileFormat: (this.params.format || '').toUpperCase(),
      fileSizeText: fmtSize(this.params.size),
    });
    // 暂存 app 引用，避免后续 getApp 为空
    this.app = app;
  },

  onReady() {
    this.initCanvas();
  },

  onUnload() { this.cleanup(); },
  onHide() { /* 留在后台；不释放以支持快速返回 */ },

  initCanvas() {
    try {
      const q = wx.createSelectorQuery();
      q.select('#gl').fields({ node: true, size: true, rect: true }).exec((res) => {
        const r = res && res[0];
        if (!r || !r.node) { this.fail('canvas 节点未取到'); return; }
        this.rect = { left: r.left, top: r.top, width: r.width, height: r.height };
        this.canvas = r.node;
        this.viewer = createViewer(r.node, { width: r.width, height: r.height });
        this.setData({ canvasW: r.width, canvasH: r.height });
        this.startLoad();
      });
    } catch (e) {
      this._initErr = (e && e.message) || String(e);
      this.fail('渲染初始化失败：' + this._initErr);
    }
  },

  __diag() {
    return {
      hasCanvas: !!this.canvas,
      hasViewer: !!this.viewer,
      rect: this.rect,
      params: this.params,
      error: this.data.error,
      progressText: this.data.progressText,
      ready: this.data.ready,
      initErr: this._initErr || null,
      hasBridge: !!this.bridge,
      bridgeReady: !!(this.bridge && this.bridge.isReady()),
      rawError: this.data.rawError || null,
    };
  },

  __measures() {
    if (!this.parsed) return null;
    return {
      measures: this.parsed.measures,
      bbox: this.parsed.bbox,
      metadata: this.parsed.metadata,
      edgeCount: this.parsed.edges ? this.parsed.edges.length : 0,
      edgeSample: (this.parsed.edges || []).slice(0, 2),
    };
  },

  __probeRender() {
    if (!this.viewer) return { err: 'no viewer' };
    return this.viewer.probeRender();
  },

  async startLoad() {
    const p = this.params;
    try {
      // STEP/BREP 需要 secondary 分包；STL 不需要 wasm
      if (p.format === 'step' || p.format === 'brep') {
        this.setProgress('下载 STEP 解析模块…', 2);
        await this.app.ensurePkgStep();
      }
      this.bridge = createBridge();
      this.bridge.onProgress((m) => this.onWorkerProgress(m));
      this.setProgress('初始化 3D 内核…', 5);
      if (p.format === 'step' || p.format === 'brep') {
        await this.bridge.ensureReady();
      }
      this.setProgress('读取文件…', 20);
      this.parsed = await loadModel({
        savedPath: p.savedPath, name: p.name, format: p.format, size: p.size,
        bridge: this.bridge,
      });
      this.setProgress('构建 3D 模型…', 99);
      this.viewer.setModel(this.parsed);
      const ms = this.parsed.measures || {};
      this.setData({
        loading: false, ready: true, percent: 100,
        triangleCount: ms.triangleCount || 0,
        edgeCount: ms.edgeCount || 0,
        positionCount: ms.positionCount || 0,
      });
    } catch (e) {
      const t = e && e.translated ? e : translate(e);
      console.warn('[viewer] startLoad failed:', t.raw || (e && e.message));
      this.setData({ rawError: t.raw || (e && e.message) });
      this.fail(t.zh || (e && e.message) || '加载失败');
    }
  },

  stageText(s) {
    return ({
      decode: '解码文件…',
      parse: '解析几何…',
      measure: '计算测量…',
      edges: '提取边线…',
      tessellate: '网格化…',
      done: '整理结果…',
    })[s] || (s ? ('处理中：' + s) : '处理中…');
  },

  // worker 阶段 → 进度文案/百分比
  onWorkerProgress(m) {
    if (!m || !this.data.loading) return;
    const map = {
      capability: [6, '初始化 3D 内核…'],
      'shared-globals': [7, '初始化 3D 内核…'],
      'placeholder-ns': [8, '初始化 3D 内核…'],
      'primary-ready': [10, '初始化 3D 内核…'],
      'secondary-ready': [13, '初始化 3D 内核…'],
      'kernel-ready': [16, '初始化 3D 内核…'],
      decode: [25, '解码文件…'],
      parse: [40, '解析几何…'],
      measure: [55, '计算测量…'],
      edges: [68, '提取边线…'],
      tessellate: [82, '网格化…'],
      done: [95, '整理结果…'],
    };
    const e = map[m.stage];
    if (e) this.setProgress(e[1], e[0]);
  },

  setProgress(text, percent) { this.setData({ progressText: text, percent: percent || 0 }); },
  fail(msg) { this.setData({ loading: false, ready: false, error: msg }); },

  cleanup() {
    try { if (this.viewer) { this.viewer.dispose(); this.viewer = null; } } catch (e) {}
    try { if (this.bridge) { this.bridge.dispose(); this.bridge = null; } } catch (e) {}
  },

  // ── 触摸 ──
  relTouches(e) {
    const r = this.rect; if (!r) return [];
    const ts = e.touches || [];
    const out = [];
    for (let i = 0; i < ts.length; i++) {
      out.push({ x: ts[i].clientX - r.left, y: ts[i].clientY - r.top });
    }
    return out;
  },
  onTouchStart(e) {
    const ts = this.relTouches(e);
    this.touchStart = { x: ts[0] ? ts[0].x : 0, y: ts[0] ? ts[0].y : 0, t: Date.now() };
    this.viewer && this.viewer.touchStart(ts);
  },
  onTouchMove(e) {
    this.viewer && this.viewer.touchMove(this.relTouches(e));
  },
  onTouchEnd(e) {
    const ts = this.relTouches(e);
    this.viewer && this.viewer.touchEnd(ts);
    // 判定点击（单指、移动小、时长短）
    if (this.touchStart && ts.length === 0) {
      const moved = Math.hypot((e.changedTouches[0].clientX - this.rect.left) - this.touchStart.x,
        (e.changedTouches[0].clientY - this.rect.top) - this.touchStart.y);
      const dt = Date.now() - this.touchStart.t;
      if (moved < 10 && dt < 300) this.handleTap(this.touchStart.x, this.touchStart.y);
    }
    this.touchStart = null;
  },

  handleTap(x, y) {
    if (!this.viewer || !this.data.ready) return;
    if (!this.data.measureMode) return;
    const idx = this.viewer.pickEdge(x, y);
    if (idx < 0) { this.setData({ edgeInfo: null }); return; }
    const edge = this.parsed.edges[idx];
    if (!edge) { this.setData({ edgeInfo: null }); return; }
    const u = this.data.unit;
    this.setData({
      edgeInfo: {
        index: idx,
        type: EDGE_TYPE_ZH[edge.type] || edge.type || '其它',
        lengthText: fmtLen(edge.length, u),
        v0Text: fmtVec3(edge.vertices && edge.vertices[0], u),
        v1Text: fmtVec3(edge.vertices && edge.vertices[1], u),
        raw: edge.length,
      },
      measurePanel: true,
    });
  },

  // ── 工具栏 ──
  toggleModes() { this.setData({ showModes: !this.data.showModes, showViews: false }); },
  toggleViews() { this.setData({ showViews: !this.data.showViews, showModes: false }); },
  setMode(e) {
    const mode = e.currentTarget.dataset.mode;
    this.viewer && this.viewer.setMode(mode);
    this.setData({ mode, showModes: false });
  },
  setView(e) {
    const v = e.currentTarget.dataset.view;
    this.viewer && (v === 'fit' ? this.viewer.fitView() : this.viewer.setView(v));
    this.setData({ showViews: false });
  },
  toggleMeasure() { this.setData({ measureMode: !this.data.measureMode, measurePanel: false }); if (!this.data.measureMode) this.viewer && this.viewer.clearPick(); },
  toggleGrid() { const g = !this.data.gridOn; this.viewer && this.viewer.setGrid(g); this.setData({ gridOn: g }); },
  cycleUnit() {
    const order = ['mm', 'cm', 'inch'];
    const i = order.indexOf(this.data.unit);
    const u = order[(i + 1) % order.length];
    this.setData({ unit: u });
    if (this.data.edgeInfo) {
      const edge = this.parsed.edges[this.data.edgeInfo.index];
      this.setData({ 'edgeInfo.lengthText': fmtLen(edge.length, u), 'edgeInfo.v0Text': fmtVec3(edge.vertices[0], u), 'edgeInfo.v1Text': fmtVec3(edge.vertices[1], u) });
    }
  },
  closeMeasurePanel() { this.setData({ measurePanel: false }); },
  clearEdge() { this.viewer && this.viewer.clearPick(); this.setData({ edgeInfo: null, measurePanel: false }); },
  copyResult() {
    const e = this.data.edgeInfo; if (!e) return;
    wx.setClipboardData({ data: `边类型: ${e.type}\n长度: ${e.lengthText}\n端点1: ${e.v0Text}\n端点2: ${e.v1Text}` });
  },
});
