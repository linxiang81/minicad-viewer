// viewer — 3D 查看器：canvas + 工具栏 + 测量面板 + 信息面板 + Worker 桥 + 生命周期释放
const { createViewer } = require('../../render/viewer-render');
const { createBridge } = require('../../core/worker-bridge');
const { loadModel } = require('../../core/model');
const { classify, unsupportedFormat } = require('../../core/errors');
const { detectFormat, saveToUserData } = require('../../core/file-intake');
const { createDiag, markRunStart, markRunEnd, readUnfinishedRun } = require('../../core/diag');
const history = require('../../core/history');
const guide = require('../../core/guide');

// 聊天素材（supportedMaterials）的 MimeType → 内部格式
const MIME_FMT = { 'application/step': 'step', 'application/dxf': 'dxf' };
function fmtFromForward(fm) {
  return detectFormat(fm.name || '') || MIME_FMT[String(fm.type || '').toLowerCase()] || '';
}

// 跟随系统/微信亮暗色（不提供手动切换）
function getSystemTheme() {
  try { return wx.getSystemInfoSync().theme === 'dark' ? 'dark' : 'light'; } catch (e) { return 'light'; }
}

const EDGE_TYPE_ZH = {
  line: '直线', circle: '圆', ellipse: '椭圆', arc: '圆弧',
  hyperbola: '双曲线', parabola: '抛物线', bezier: '贝塞尔', bspline: 'B 样条',
  offset: '偏置曲线', other: '其它',
};
const SURFACE_TYPE_ZH = {
  plane: '平面', cylinder: '圆柱面', cone: '圆锥面', sphere: '球面', torus: '环面',
  bezier: '贝塞尔曲面', bspline: 'B 样条曲面', other: '其它',
};
// 单位换算：长度 mm 基准；面积 mm²；体积 mm³
const LEN_F = { mm: 1, cm: 0.1, inch: 1 / 25.4 };
const AREA_F = { mm: 1, cm: 0.01, inch: 1 / 645.16 };
const VOL_F = { mm: 1, cm: 0.001, inch: 1 / 16387.064 };
const UNIT_AREA = { mm: 'mm²', cm: 'cm²', inch: 'in²' };
const UNIT_VOL = { mm: 'mm³', cm: 'cm³', inch: 'in³' };

function fmtLen(v, unit) {
  if (v == null || isNaN(v)) return '—';
  return (v * LEN_F[unit]).toFixed(3) + ' ' + unit;
}
function fmtArea(v, unit) {
  if (v == null || isNaN(v)) return '—';
  return (v * AREA_F[unit]).toFixed(3) + ' ' + UNIT_AREA[unit];
}
function fmtVol(v, unit) {
  if (v == null || isNaN(v)) return '—';
  return (v * VOL_F[unit]).toFixed(2) + ' ' + UNIT_VOL[unit];
}
function fmtVec3(arr, unit) {
  if (!arr) return '—';
  const f = LEN_F[unit];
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
    fileName: '', fileFormat: '', fileSizeText: '', sourceText: '',
    loading: true, progressText: '准备中…', percent: 0,
    ready: false, error: '', errorDetail: '', rawError: '', errorCategory: '',
    triangleCount: 0, edgeCount: 0, positionCount: 0, faceCount: 0,
    mode: 'shaded',
    showModes: false, showViews: false, showMeasureMenu: false,
    measureMode: false, measureKind: 'edge',
    gridOn: true,
    unit: 'mm',
    theme: 'light',
    showGuide: false,
    edgeInfo: null, faceInfo: null, distanceInfo: null, lineInfo: null,
    hasPanel: false,
    showInfo: false, modelInfo: null,
    modelKind: 'occt',
    canvasW: 0, canvasH: 0,
    navTop: 26, navRight: 24, panelTop: 84, statusBarHeight: 20,
  },

  onLoad(options) {
    this.app = getApp();
    this.bridge = null;
    this.viewer = null;
    this.rect = null;
    this.parsed = null;
    this.touchStart = null;
    this.measurePts = [];
    this.raw = { edge: null, face: null, distance: null, line: null };
    // 加载代次 + 销毁标记：卸载/重载后旧异步任务必须失效，不能再 setData 或建资源
    this.loadGen = 0;
    this.destroyed = false;
    this.diag = null;
    this.lastWorkerDiag = null;
    this.unfinished = readUnfinishedRun(); // 上次任务是否异常中断（仅说明中断，不等于系统 OOM）
    // 聊天素材打开（scene=1173）：文件信息在启动参数 forwardMaterials 中
    const fm = this.app && this.app.consumeForwardMaterial ? this.app.consumeForwardMaterial() : null;
    this.forward = null;
    if (fm && fm.path) {
      const name = fm.name || '模型';
      this.forward = { tempPath: fm.path, name, size: fm.size || 0, format: fmtFromForward(fm) };
      this.params = { savedPath: '', name, format: this.forward.format, size: this.forward.size, source: 'chat' };
    } else {
      this.params = {
        savedPath: options.savedPath ? decodeURIComponent(options.savedPath) : (options.path || ''),
        name: options.name ? decodeURIComponent(options.name) : '模型',
        format: options.format || '',
        size: Number(options.size) || 0,
        source: options.source || '',
      };
      if (!this.params.savedPath && options.path) {
        this.params.format = detectFormat(options.path) || this.params.format;
        this.params.source = 'chat';
      }
    }
    const SOURCE_ZH = { chat: '聊天文件', local: '本地选择', history: '历史记录', sample: '示例模型' };
    const fmt = this.params.format;
    const modelKind = fmt === 'dxf' ? 'dxf' : ((fmt === 'stl' || fmt === 'gltf' || fmt === 'glb') ? 'mesh' : 'occt');
    this.sysTheme = getSystemTheme();
    this.setData({
      fileName: this.params.name,
      fileFormat: (fmt || '').toUpperCase(),
      fileSizeText: fmtSize(this.params.size),
      sourceText: SOURCE_ZH[this.params.source] || '',
      theme: this.sysTheme,
      showGuide: !guide.hasSeen(),
      modelKind,
      measureKind: modelKind === 'mesh' ? 'distance' : 'edge',
    });
    // 跟随系统亮暗色切换（3D 场景需要同步清屏色/材质/网格）
    this._onThemeChange = (res) => {
      const t = res && res.theme === 'dark' ? 'dark' : 'light';
      this.sysTheme = t;
      this.setData({ theme: t });
      if (this.viewer) this.viewer.setTheme(t);
    };
    try { wx.onThemeChange(this._onThemeChange); } catch (e) {}
    try { wx.showShareMenu({ menus: ['shareAppMessage'] }); } catch (e) {}
    // 自定义导航栏避让：状态栏（时间/电量）与微信胶囊无法隐藏，改为下移 + 让出胶囊宽度
    this._applyNavInsets();
  },

  _applyNavInsets() {
    let statusBarHeight = 20;
    let navRight = 24;
    let winW = 375;
    try {
      const win = (typeof wx.getWindowInfo === 'function') ? wx.getWindowInfo() : wx.getSystemInfoSync();
      statusBarHeight = win.statusBarHeight || 20;
      winW = win.windowWidth || 375;
    } catch (e) {}
    try {
      if (typeof wx.getMenuButtonBoundingClientRect === 'function') {
        const cap = wx.getMenuButtonBoundingClientRect();
        if (cap && cap.width) navRight = Math.max(24, (winW - cap.left) + 8);
      }
    } catch (e) {}
    const navTop = statusBarHeight + 6;
    this.setData({ navTop, navRight, panelTop: navTop + 58, statusBarHeight });
  },

  onReady() { this.initCanvas(); },
  onUnload() {
    try { if (this._onThemeChange) wx.offThemeChange(this._onThemeChange); } catch (e) {}
    this.cleanup();
  },
  onShareAppMessage() {
    let title = '数模快读 · ' + (this.data.fileName || '3D 模型');
    if (this.data.edgeInfo) title += ' | 边长 ' + this.data.edgeInfo.lengthText;
    else if (this.data.faceInfo) title += ' | 面积 ' + this.data.faceInfo.areaText;
    else if (this.data.distanceInfo && this.raw.distance) title += ' | 距离 ' + this.data.distanceInfo.distText;
    return { title, path: '/pages/welcome/index' };
  },

  initCanvas() {
    try {
      const q = wx.createSelectorQuery();
      q.select('#gl').fields({ node: true, size: true, rect: true }).exec((res) => {
        const r = res && res[0];
        if (!r || !r.node) { this.fail('canvas 节点未取到'); return; }
        this.rect = { left: r.left, top: r.top, width: r.width, height: r.height };
        this.canvas = r.node;
        this.viewer = createViewer(r.node, { width: r.width, height: r.height });
        this.viewer.setTheme(this.sysTheme || getSystemTheme());
        this.setData({ canvasW: r.width, canvasH: r.height });
        this.startLoad();
      });
    } catch (e) {
      this._initErr = (e && e.message) || String(e);
      this.fail('渲染初始化失败：' + this._initErr);
    }
  },

  // 聊天转发文件 → USER_DATA_PATH（URL 先下载）
  async prepareForward() {
    const fm = this.forward;
    let srcPath = fm.tempPath;
    if (/^https?:/i.test(srcPath)) {
      const res = await new Promise((resolve, reject) => {
        wx.downloadFile({ url: srcPath, success: resolve, fail: (e) => reject(new Error('下载转发文件失败：' + (e && e.errMsg))) });
      });
      srcPath = res.tempFilePath;
    }
    const saved = await saveToUserData(srcPath, fm.name, fm.format);
    history.add({ name: fm.name, format: fm.format, size: fm.size, ts: Date.now(), savedPath: saved.savedPath });
    return saved.savedPath;
  },

  // 小程序已在运行中再次从聊天打开文件 → 保存后重开页面
  onShow() {
    const app = this.app || getApp();
    const fm = app && app.consumeForwardMaterial ? app.consumeForwardMaterial() : null;
    if (!fm || !fm.path || this._forwardRedirecting) return;
    this._forwardRedirecting = true;
    const name = fm.name || '模型';
    const format = fmtFromForward(fm);
    const save = /^https?:/i.test(fm.path)
      ? new Promise((resolve, reject) => wx.downloadFile({ url: fm.path, success: (r) => resolve(r.tempFilePath), fail: reject }))
      : Promise.resolve(fm.path);
    save.then((tempPath) => saveToUserData(tempPath, name, format))
      .then((saved) => {
        history.add({ name, format, size: fm.size || 0, ts: Date.now(), savedPath: saved.savedPath });
        wx.redirectTo({
          url: `/pages/viewer/index?savedPath=${encodeURIComponent(saved.savedPath)}&name=${encodeURIComponent(name)}&format=${format}&size=${fm.size || 0}&source=chat`,
        });
      })
      .catch((e) => { this._forwardRedirecting = false; this.fail('打开聊天文件失败：' + ((e && e.errMsg) || (e && e.message) || e)); });
  },

  async startLoad() {
    const p = this.params;
    const gen = ++this.loadGen;
    // 每次异步恢复后检查代次：卸载/重载后旧任务必须彻底失效
    const alive = () => !this.destroyed && gen === this.loadGen;
    const KNOWN = ['step', 'brep', 'stl', 'dxf', 'gltf', 'glb'];
    if (!p.format || KNOWN.indexOf(p.format) < 0) {
      this.fail(unsupportedFormat(p.name));
      return;
    }
    this.diag = createDiag({ scope: 'main' });
    markRunStart({ gen, name: p.name, format: p.format, size: p.size });
    const stg = this.diag.beginStage('load');
    try {
      // 聊天转发进来的文件：先落盘到 USER_DATA_PATH（持久化 + 离线 + 统一 .json 后缀）
      if (this.forward && !p.savedPath) {
        this.setProgress('保存聊天文件…', 3);
        p.savedPath = await this.prepareForward();
        if (!alive()) { stg.end('cancelled'); return; }
      }
      this.bridge = createBridge();
      this.bridge.onProgress((m) => { if (alive()) this.onWorkerProgress(m); });
      this.bridge.onDiag((d) => { this.lastWorkerDiag = d; });
      this.setProgress('初始化 3D 内核…', 5);
      if (p.format === 'step' || p.format === 'brep') {
        try {
          await this.bridge.ensureReady();
        } catch (e1) {
          if (!alive()) { stg.end('cancelled'); return; }
          // 分包可能未下载：导航预热后重试一次（POC 实测通常无需此步）
          this.lastStage = 'init-retry';
          this.setProgress('下载解析组件…', 8);
          try { if (this.app && this.app.ensurePkgStep) await this.app.ensurePkgStep(); } catch (_) {}
          if (!alive()) { stg.end('cancelled'); return; }
          try { this.bridge.dispose(); } catch (_) {}
          this.bridge = createBridge();
          this.bridge.onProgress((m) => { if (alive()) this.onWorkerProgress(m); });
          this.bridge.onDiag((d) => { this.lastWorkerDiag = d; });
          await this.bridge.ensureReady();
        }
        if (!alive()) { stg.end('cancelled'); return; }
      }
      this.setProgress('读取文件…', 20);
      this.parsed = await loadModel({
        savedPath: p.savedPath, name: p.name, format: p.format, size: p.size,
        bridge: this.bridge,
      });
      if (!alive()) { stg.end('cancelled'); return; }
      // 解析结果已全部拷出 → Worker 使命结束，立即关闭以结束其 Wasm 实例生命周期
      this._closeBridge();
      this.setProgress('构建 3D 模型…', 99);
      if (this.data.modelKind === 'dxf') {
        this.viewer.setDXF(this.parsed);
      } else {
        this.viewer.setModel(this.parsed);
        // 默认显示网格地面（2D 图纸不适用）
        this.viewer.setGrid(true);
      }
      const ms = this.parsed.measures || {};
      this.buildModelInfo(ms, this.parsed.bbox);
      this.setData({
        loading: false, ready: true, percent: 100,
        triangleCount: ms.triangleCount || 0,
        edgeCount: ms.edgeCount || 0,
        positionCount: ms.positionCount || 0,
        faceCount: this.parsed.faces ? this.parsed.faces.length : 0,
      });
      stg.end('ok');
      markRunEnd();
    } catch (e) {
      // 卸载/重载导致的失败或用户取消：不弹错误
      const raw = (e && e.raw) || (e && e.message);
      const category = (e && e.category) || classify(raw).category;
      if (!alive() || category === 'cancelled') {
        stg.end('cancelled');
        markRunEnd();
        return;
      }
      const zh = e && e.translated ? e.message : ((e && e.zh) || classify(raw).zh);
      const detail = [
        'stage=' + (this.lastStage || '?'),
        'category=' + category,
        'format=' + p.format,
        'wire=' + (this.bridge ? this.bridge.getWire() : 'n/a'),
        'bridgeReady=' + (this.bridge ? this.bridge.isReady() : false),
        'fatal=' + (this.bridge ? this.bridge.getFatal() : 'n/a'),
        'raw=' + raw,
      ].join('\n');
      if (this.diag) { this.diag.fail(category, raw, this.lastStage || '?'); this.diag.event('error-detail', { detail }); }
      this.setData({ rawError: raw, errorDetail: detail, errorCategory: category });
      this.fail(zh || raw || '加载失败');
      stg.end('error', { category });
      this._closeBridge();
      markRunEnd();
    }
  },

  // 关闭并丢弃当前桥接层；解析结束后无需 Worker，释放其 Wasm 实例
  _closeBridge() {
    const b = this.bridge;
    if (!b) return;
    this.bridge = null;
    try { Promise.resolve(b.close ? b.close() : b.dispose()).catch(() => {}); } catch (e) {}
  },

  buildModelInfo(ms, bbox) {
    const u = this.data.unit;
    const size = bbox ? [bbox.max[0] - bbox.min[0], bbox.max[1] - bbox.min[1], bbox.max[2] - bbox.min[2]] : null;
    this.raw.model = { ms, bbox };
    this.setData({ modelInfo: this.buildModelInfoTexts(ms, bbox, u) });
  },

  stageText(s) {
    return ({
      decode: '解码文件…', parse: '解析几何…', measure: '计算测量…',
      edges: '提取边线…', tessellate: '网格化…', done: '整理结果…',
    })[s] || (s ? ('处理中：' + s) : '处理中…');
  },

  onWorkerProgress(m) {
    if (!m) return;
    this.lastStage = m.stage;
    if (!this.data.loading) return;
    const map = {
      capability: [6, '初始化 3D 内核…'], 'shared-globals': [7, '初始化 3D 内核…'],
      'placeholder-ns': [8, '初始化 3D 内核…'], 'primary-ready': [10, '初始化 3D 内核…'],
      'secondary-ready': [13, '初始化 3D 内核…'], 'kernel-ready': [16, '初始化 3D 内核…'],
      decode: [25, '解码文件…'], parse: [40, '解析几何…'], measure: [50, '计算测量…'],
      edges: [60, '提取边线…'], faces: [66, '分析曲面…'], tessellate: [82, '网格化…'], done: [95, '整理结果…'],
    };
    const e = map[m.stage];
    if (e) this.setProgress(e[1], e[0]);
  },

  setProgress(text, percent) { this.setData({ progressText: text, percent: percent || 0 }); },
  fail(msg) { this.setData({ loading: false, ready: false, error: msg }); },

  cleanup() {
    // 先失效所有在途异步任务，再释放资源；重复调用安全
    this.destroyed = true;
    this.loadGen++;
    try { if (this.viewer) { this.viewer.dispose(); this.viewer = null; } } catch (e) {}
    this._closeBridge();
    this.parsed = null;
    this.raw = { edge: null, face: null, distance: null, line: null };
    this.measurePts = [];
    markRunEnd();
  },

  // ── 触摸 ──
  relTouches(e) {
    const r = this.rect; if (!r) return [];
    const ts = e.touches || [];
    const out = [];
    for (let i = 0; i < ts.length; i++) out.push({ x: ts[i].clientX - r.left, y: ts[i].clientY - r.top });
    return out;
  },
  onTouchStart(e) {
    const ts = this.relTouches(e);
    this.touchStart = { x: ts[0] ? ts[0].x : 0, y: ts[0] ? ts[0].y : 0, t: Date.now() };
    this.viewer && this.viewer.touchStart(ts);
  },
  onTouchMove(e) { this.viewer && this.viewer.touchMove(this.relTouches(e)); },
  onTouchEnd(e) {
    const ts = this.relTouches(e);
    this.viewer && this.viewer.touchEnd(ts);
    if (this.touchStart && ts.length === 0 && e.changedTouches && e.changedTouches[0]) {
      const moved = Math.hypot(
        (e.changedTouches[0].clientX - this.rect.left) - this.touchStart.x,
        (e.changedTouches[0].clientY - this.rect.top) - this.touchStart.y);
      const dt = Date.now() - this.touchStart.t;
      if (moved < 10 && dt < 300) this.handleTap(this.touchStart.x, this.touchStart.y);
    }
    this.touchStart = null;
  },

  handleTap(x, y) {
    if (!this.viewer || !this.data.ready) return;
    if (this.data.modelKind === 'dxf') return this.tapLine(x, y);
    if (!this.data.measureMode) return;
    const kind = this.data.measureKind;
    if (kind === 'edge' && this.data.modelKind === 'occt') return this.tapEdge(x, y);
    if (kind === 'face' && this.data.modelKind === 'occt') return this.tapFace(x, y);
    if (kind === 'distance') return this.tapDistance(x, y);
  },

  // DXF：点击图元显示类型/图层/长度
  tapLine(x, y) {
    const idx = this.viewer.pickEdge(x, y);
    if (idx < 0) { this.clearPanel(); return; }
    const ent = this.parsed.entities[idx];
    if (!ent) { this.clearPanel(); return; }
    this.raw.line = ent;
    this.setData({
      lineInfo: {
        type: ent.type,
        layer: ent.layer || '0',
        lengthText: fmtLen(ent.length, this.data.unit),
        closedText: ent.closed ? '是' : '否',
      },
      hasPanel: true,
    });
  },

  tapEdge(x, y) {
    const idx = this.viewer.pickEdge(x, y);
    if (idx < 0) { this.clearPanel(); return; }
    const edge = this.parsed.edges[idx];
    if (!edge) { this.clearPanel(); return; }
    this.raw.edge = edge;
    this.setData({
      edgeInfo: {
        type: EDGE_TYPE_ZH[edge.type] || edge.type || '其它',
        lengthText: fmtLen(edge.length, this.data.unit),
        v0Text: fmtVec3(edge.vertices && edge.vertices[0], this.data.unit),
        v1Text: fmtVec3(edge.vertices && edge.vertices[1], this.data.unit),
        closedText: edge.closed ? '是' : '否',
      },
      hasPanel: true,
    });
  },

  tapFace(x, y) {
    const r = this.viewer.pickFace(x, y);
    if (!r) { this.clearPanel(); return; }
    this.raw.face = { area: r.face.area, surfaceType: r.face.surfaceType };
    this.setData({
      faceInfo: {
        typeText: SURFACE_TYPE_ZH[r.face.surfaceType] || r.face.surfaceType || '其它',
        areaText: fmtArea(r.face.area, this.data.unit),
        hitText: fmtVec3(r.point, this.data.unit),
        triCount: r.face.triCount / 3,
      },
      hasPanel: true,
    });
  },

  tapDistance(x, y) {
    const r = this.viewer.pickFace(x, y);
    if (!r) return;
    if (this.measurePts.length >= 2) this.measurePts = [];
    this.measurePts.push(r.point);
    this.viewer.setMeasurePoints(this.measurePts);
    const u = this.data.unit;
    if (this.measurePts.length === 2) {
      const a = this.measurePts[0], b = this.measurePts[1];
      const d = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
      this.raw.distance = { d, a, b };
      this.setData({ distanceInfo: { distText: fmtLen(d, u), aText: fmtVec3(a, u), bText: fmtVec3(b, u) }, hasPanel: true });
    } else {
      this.raw.distance = null;
      this.setData({ distanceInfo: { distText: '请选择第二个点', aText: fmtVec3(this.measurePts[0], u), bText: '—' }, hasPanel: true });
    }
  },

  clearPanel() {
    this.setData({ edgeInfo: null, faceInfo: null, distanceInfo: null, lineInfo: null, hasPanel: false });
  },

  // ── 工具栏 ──
  toggleSide(e) {
    const which = e.currentTarget.dataset.which;
    const cur = this.data[which];
    this.setData({ showModes: false, showViews: false, showMeasureMenu: false });
    this.setData({ [which]: !cur });
  },
  setMode(e) { const mode = e.currentTarget.dataset.mode; this.viewer && this.viewer.setMode(mode); this.setData({ mode, showModes: false }); },
  setView(e) { const v = e.currentTarget.dataset.view; this.viewer && (v === 'fit' ? this.viewer.fitView() : this.viewer.setView(v)); this.setData({ showViews: false }); },

  chooseMeasureKind(e) {
    const kind = e.currentTarget.dataset.kind;
    if (kind === 'off') {
      this.setData({ measureMode: false, measureKind: this.data.measureKind, showMeasureMenu: false });
      this.viewer && (this.viewer.clearPick(), this.viewer.clearPickFace(), this.viewer.clearMeasure());
      this.measurePts = [];
      this.clearPanel();
      return;
    }
    this.viewer && (this.viewer.clearPick(), this.viewer.clearPickFace(), this.viewer.clearMeasure());
    this.measurePts = [];
    this.clearPanel();
    this.setData({ measureMode: true, measureKind: kind, showMeasureMenu: false });
  },

  toggleGrid() { const g = !this.data.gridOn; this.viewer && this.viewer.setGrid(g); this.setData({ gridOn: g }); },

  dismissGuide() { guide.markSeen(); this.setData({ showGuide: false }); },

  copyError() {
    const text = this.data.error + '\n---\n' + (this.data.errorDetail || '');
    wx.setClipboardData({ data: text });
  },

  cycleUnit() {
    const order = ['mm', 'cm', 'inch'];
    const u = order[(order.indexOf(this.data.unit) + 1) % order.length];
    this.setData({ unit: u });
    this.refreshUnits(u);
  },
  refreshUnits(u) {
    const d = {};
    if (this.raw.edge) {
      d.edgeInfo = {
        type: this.data.edgeInfo.type,
        lengthText: fmtLen(this.raw.edge.length, u),
        v0Text: fmtVec3(this.raw.edge.vertices[0], u),
        v1Text: fmtVec3(this.raw.edge.vertices[1], u),
        closedText: this.data.edgeInfo.closedText,
      };
    }
    if (this.raw.face) {
      d.faceInfo = {
        typeText: this.data.faceInfo.typeText,
        areaText: fmtArea(this.raw.face.area, u),
        hitText: this.data.faceInfo.hitText,
        triCount: this.data.faceInfo.triCount,
      };
    }
    if (this.raw.distance) {
      d.distanceInfo = {
        distText: fmtLen(this.raw.distance.d, u),
        aText: fmtVec3(this.raw.distance.a, u),
        bText: fmtVec3(this.raw.distance.b, u),
      };
    }
    if (this.raw.line) {
      d.lineInfo = {
        type: this.data.lineInfo.type,
        layer: this.data.lineInfo.layer,
        lengthText: fmtLen(this.raw.line.length, u),
        closedText: this.data.lineInfo.closedText,
      };
    }
    if (this.raw.model && this.data.modelInfo) {
      const mi = this.buildModelInfoTexts(this.raw.model.ms, this.raw.model.bbox, u);
      d.modelInfo = mi;
    }
    this.setData(d);
  },
  buildModelInfoTexts(ms, bbox, u) {
    const size = bbox ? [bbox.max[0] - bbox.min[0], bbox.max[1] - bbox.min[1], bbox.max[2] - bbox.min[2]] : null;
    return {
      volumeText: fmtVol(ms.volume, u),
      areaText: fmtArea(ms.area, u),
      edgeLenText: fmtLen(ms.length, u),
      bboxSizeText: size ? `${fmtLen(size[0], u)} × ${fmtLen(size[1], u)} × ${fmtLen(size[2], u)}` : '—',
      shapeType: ms.shapeType || (this.data.modelKind === 'dxf' ? 'DXF 2D 图纸' : (this.data.modelKind === 'mesh' ? '网格模型' : '—')),
      tri: ms.triangleCount || 0,
      edges: ms.edgeCount || 0,
      faces: this.parsed && this.parsed.faces ? this.parsed.faces.length : 0,
      isSolid: ms.volume != null || ms.area != null,
      entities: (this.parsed && this.parsed.entities) ? this.parsed.entities.length : 0,
      layers: (this.parsed && this.parsed.layers) ? this.parsed.layers.length : 0,
    };
  },

  clearSelection() {
    this.viewer && (this.viewer.clearPick(), this.viewer.clearPickFace(), this.viewer.clearMeasure());
    this.measurePts = [];
    this.clearPanel();
  },

  copyResult() {
    const d = this.raw.distance, e = this.raw.edge, f = this.raw.face, l = this.raw.line;
    let text = '';
    if (e) text = `边类型: ${this.data.edgeInfo.type}\n长度: ${this.data.edgeInfo.lengthText}\n端点1: ${this.data.edgeInfo.v0Text}\n端点2: ${this.data.edgeInfo.v1Text}`;
    else if (f) text = `面类型: ${this.data.faceInfo.typeText}\n面积: ${this.data.faceInfo.areaText}`;
    else if (d) text = `两点距离: ${this.data.distanceInfo.distText}\n点1: ${this.data.distanceInfo.aText}\n点2: ${this.data.distanceInfo.bText}`;
    else if (l) text = `图元: ${this.data.lineInfo.type}\n图层: ${this.data.lineInfo.layer}\n长度: ${this.data.lineInfo.lengthText}`;
    if (!text) return;
    wx.setClipboardData({ data: text });
  },

  // ── 自动化诊断 ──
  __diag() {
    return {
      hasCanvas: !!this.canvas, hasViewer: !!this.viewer, rect: this.rect, params: this.params,
      error: this.data.error, progressText: this.data.progressText, ready: this.data.ready,
      rawError: this.data.rawError || null, hasBridge: !!this.bridge, bridgeReady: !!(this.bridge && this.bridge.isReady()),
      scene: (() => { try { return wx.getEnterOptionsSync().scene; } catch (e) { return null; } })(),
      forward: this.forward ? { name: this.forward.name, format: this.forward.format, size: this.forward.size } : null,
      source: this.params && this.params.source,
      navInsets: { navTop: this.data.navTop, navRight: this.data.navRight, statusBarHeight: this.data.statusBarHeight, panelTop: this.data.panelTop },
    };
  },
  // 可导出的诊断 JSON（阶段/对象计数/wasm 内存/数据副本/故障/渲染），供真机回传存档
  __diagExport() {
    return {
      at: new Date().toISOString(),
      unfinished: this.unfinished || null,
      run: this.diag ? this.diag.toJSON() : null,
      worker: this.lastWorkerDiag || null,
      stage: this.lastStage || null,
      errorCategory: this.data.errorCategory || null,
      bridgeState: this.bridge ? this.bridge.getState() : 'closed',
      diag: this.__diag(),
      measures: this.__measures(),
      render: this.__probeRender(),
    };
  },
  __measures() {
    if (!this.parsed) return null;
    return {
      measures: this.parsed.measures, bbox: this.parsed.bbox, metadata: this.parsed.metadata,
      edgeCount: this.parsed.edges ? this.parsed.edges.length : 0,
      faceCount: this.parsed.faces ? this.parsed.faces.length : 0,
      faceSample: (this.parsed.faces || []).slice(0, 3),
      edgeSample: (this.parsed.edges || []).slice(0, 2),
    };
  },
  __probeRender() { return this.viewer ? this.viewer.probeRender() : { err: 'no viewer' }; },
  // 主题一致性：3D 清屏色应跟随系统主题
  __themeTest() {
    const sys = getSystemTheme();
    const pr = this.viewer ? this.viewer.probeRender() : {};
    return { systemTheme: sys, corner: pr.corner, mode2d: pr.mode2d };
  },
  __pickTest(edgeIndex) {
    if (!this.viewer) return { err: 'no viewer' };
    const pos = this.viewer.edgeMidScreen(edgeIndex);
    if (!pos) return { err: 'no pos', edgeIndex };
    const picked = this.viewer.pickEdge(pos[0], pos[1]);
    const edge = this.parsed.edges[picked];
    return { pos, expected: edgeIndex, picked, length: edge ? edge.length : null, type: edge ? edge.type : null };
  },
  __pickAll() {
    if (!this.viewer || !this.parsed) return null;
    const out = [];
    let totalMs = 0, maxMs = 0;
    for (let i = 0; i < this.parsed.edges.length; i++) {
      const pos = this.viewer.edgeMidScreen(i);
      if (!pos) { out.push({ i, picked: -1, hit: false, exact: false }); continue; }
      const t0 = Date.now();
      const picked = this.viewer.pickEdge(pos[0], pos[1]);
      const dt = Date.now() - t0;
      totalMs += dt; if (dt > maxMs) maxMs = dt;
      out.push({ i, picked, hit: picked >= 0, exact: picked === i });
    }
    return { items: out, totalMs, maxMs, avgMs: out.length ? totalMs / out.length : 0, edgeCount: out.length };
  },
  __pickFaceTest() {
    if (!this.viewer) return { err: 'no viewer' };
    const center = [this.data.canvasW / 2, this.data.canvasH / 2];
    const r = this.viewer.pickFace(center[0], center[1]);
    return r ? { faceIndex: r.faceIndex, area: r.face.area, surfaceType: r.face.surfaceType, point: r.point } : { miss: true };
  },
  // 走真实 tapDistance 路径验证两点测距
  __distanceTapTest() {
    if (!this.viewer) return { err: 'no viewer' };
    const cx = this.data.canvasW / 2, cy = this.data.canvasH / 2;
    this.setData({ measureMode: true, measureKind: 'distance' });
    this.measurePts = [];
    this.tapDistance(cx - 24, cy - 24);
    this.tapDistance(cx + 24, cy + 24);
    return { info: this.data.distanceInfo, raw: this.raw.distance };
  },
  // 显示模式 + 标准视图切换验证（无异常 + 可见像素）
  __modeViewTest() {
    if (!this.viewer) return { err: 'no viewer' };
    const out = { modes: [], views: [] };
    for (const m of ['shaded', 'wireframe', 'mixed', 'transparent']) {
      this.viewer.setMode(m);
      const pr = this.viewer.probeRender();
      out.modes.push({ mode: m, nonBg: pr.nonBg, err: pr.err || pr.renderErr || null });
    }
    this.viewer.setMode('shaded');
    for (const v of ['front', 'top', 'left', 'iso']) {
      this.viewer.setView(v);
      const pr = this.viewer.probeRender();
      out.views.push({ view: v, nonBg: pr.nonBg, err: pr.err || pr.renderErr || null });
    }
    this.viewer.fitView();
    this.viewer.setMode(this.data.mode || 'shaded');
    return out;
  },
});
