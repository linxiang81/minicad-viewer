// viewer — 3D 查看器：canvas + 工具栏 + 测量面板 + 信息面板 + Worker 桥 + 生命周期释放
const { createViewer } = require('../../render/viewer-render');
const { createBridge } = require('../../core/worker-bridge');
const { createDwgBridge } = require('../../core/dwg-bridge');
const { loadModel, normalizeResult } = require('../../core/model');
const { classify, unsupportedFormat } = require('../../core/errors');
const { detectFormat, saveToUserData, readStepText } = require('../../core/file-intake');
const { createDiag, markRunStart, markRunEnd, readUnfinishedRun, persistTrail, readTrail, stampDiag } = require('../../core/diag');
const { experimentList } = require('../../core/diag-experiments');
const history = require('../../core/history');
const guide = require('../../core/guide');
const log = require('../../core/log');
const feedback = require('../../core/feedback');
const debug = require('../../core/debug');

// 聊天素材（supportedMaterials）的 MimeType → 内部格式
const MIME_FMT = { 'application/step': 'step', 'application/dxf': 'dxf' };
// 诊断构建标记：回传证据里据此判断当前跑的代码版本（护栏覆盖范围等）
const DIAG_BUILD = 'diag-20260916-churn-release-v1';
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
    // 选边是否穿透遮挡。默认 true（穿透）= 旧行为；false 时只选未被面挡住的边。
    ignoreOcclusion: true,
    gridOn: true,
    unit: 'mm',
    theme: 'light',
    showGuide: false,
    showSolidNotice: false,
    edgeInfo: null, faceInfo: null, distanceInfo: null, lineInfo: null,
    hasPanel: false,
    showInfo: false, modelInfo: null,
    modelKind: 'occt',
    canvasW: 0, canvasH: 0,
    navTop: 26, navRight: 24, panelTop: 84, statusBarHeight: 20,
    // 选边引导提示：进入选边时出现，5 秒后自动消失（一次会话只提示一次）
    edgeTip: false,
    // 运行版本水印（体验版/正式版；develop 不显示）。iOS 的聊天素材入口只显示
    // 一个图标，肉眼分不出打开的是体验版还是正式版 —— 而从聊天打开**直进本页**，
    // 根本看不到首页水印，所以这里必须也标一份。
    verBadge: null,
  },

  onLoad(options) {
    this.app = getApp();
    this.bridge = null;
    this.dwgBridge = null;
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
    const modelKind = (fmt === 'dxf' || fmt === 'dwg') ? 'dxf' : ((fmt === 'stl' || fmt === 'gltf' || fmt === 'glb') ? 'mesh' : 'occt');
    // 诊断模式（plan-IOS D1）：不加载模型，直接对该文件跑 B0/B1/G1/T1 实验。
    // 进程在加载中被杀时错误页不可达，此入口由首页历史长按进入。
    this.diagMode = options.diag === '1';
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
    // 运行版本水印（develop/trial；正式版不渲染）—— 从聊天素材打开直进本页时，
    // 首页看不到，这里是唯一能确认「我现在验的是哪一版」的地方。
    const vb = debug.versionBadge();
    if (vb.text) this.setData({ verBadge: vb });
    // 本次加载的会话标识（不可逆，避免文件名进日志）；load.* 系列事件共用
    this.loadId = log.hash8(Date.now() + ':' + Math.random());
    this.lastStage = null;
    this.passedStages = [];
    log.event('load.begin', {
      loadId: this.loadId,
      fmt: this.params.format || 'unknown',
      sizeBucket: log.sizeBucket(this.params.size),
      src: this.params.source || 'unknown',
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

  onReady() {
    if (this.diagMode) {
      // 诊断模式：跳过 Canvas/渲染，直接跑实验（结果复制到剪贴板，轨迹随报告持久化）。
      // 写入未完成标记：若实验中途（如 G1/T1）进程被杀，重启后首页横幅仍可一键取证。
      this.setProgress('诊断运行中…', 10);
      markRunStart({ gen: 0, name: this.params.name + '·诊断', format: this.params.format, size: this.params.size, build: DIAG_BUILD });
      this.runDiagExperiments().then(() => {
        markRunEnd();
        this.setData({ loading: false, ready: false, error: '诊断完成：结果已复制到剪贴板（可直接粘贴发回；若已复制过，请勿点「复制详情」覆盖）' });
      }).catch((e) => {
        this.setData({ loading: false, ready: false, error: '诊断失败：' + ((e && e.message) || e) });
      });
      return;
    }
    this.initCanvas();
  },
  onUnload() {
    try { if (this._onThemeChange) wx.offThemeChange(this._onThemeChange); } catch (e) {}
    // 定时器必须在卸载时清掉：否则 5 秒后 setData 打到已销毁的页面
    if (this._edgeTipTimer) { clearTimeout(this._edgeTipTimer); this._edgeTipTimer = null; }
    this.cleanup();
  },
  // 自定义导航栏返回：页面栈>1 时 navigateBack，否则（从聊天素材直接进入）reLaunch 回首页
  goBack() {
    const pages = getCurrentPages();
    if (pages.length > 1) {
      wx.navigateBack({ delta: 1 });
    } else {
      wx.reLaunch({ url: '/pages/welcome/index' });
    }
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
        if (!r || !r.node) {
          log.event('render.fail', { msg: 'canvas 节点未取到' });
          this.fail('canvas 节点未取到');
          return;
        }
        this.rect = { left: r.left, top: r.top, width: r.width, height: r.height };
        this.canvas = r.node;
        // 只取 Canvas 节点，不在此创建 WebGL renderer（plan-IOS C1）：
        // STEP/BREP 解析期间只显示加载 UI，避免解析与渲染资源重叠。
        this.startLoad();
      });
    } catch (e) {
      this._initErr = (e && e.message) || String(e);
      log.event('render.fail', { msg: this._initErr });
      this.fail('渲染初始化失败：' + this._initErr);
    }
  },

  // 创建 WebGL renderer（首次调用时创建，之后复用；plan-IOS C1 延迟到解析完成后）
  ensureViewer() {
    if (this.viewer) return this.viewer;
    if (!this.canvas || !this.rect) return null;
    try { persistTrail({ kind: 'stage', stage: 'render-begin' }); } catch (e) {}
    try {
      this.viewer = createViewer(this.canvas, { width: this.rect.width, height: this.rect.height });
    } catch (e2) {
      this._renderErr = (e2 && e2.message) || String(e2);
      log.event('render.fail', { msg: this._renderErr });
      return null;
    }
    this.viewer.setTheme(this.sysTheme || getSystemTheme());
    this.setData({ canvasW: this.rect.width, canvasH: this.rect.height });
    return this.viewer;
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
    // 与「正在打开的那个」是同一个文件 → 不重建页面。
    // 跨页面实例的去重在 app.consumeForwardMaterial 里做（本次启动的进入参数只交付一次）；
    // 这里只挡「本页面实例内、onLoad 已经消费过同一条」的情况，否则 onLoad→onShow
    // 会把刚准备好的文件又推倒重来一次。
    if (this.forward && this.forward.tempPath === fm.path) return;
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
    const KNOWN = ['step', 'brep', 'stl', 'dxf', 'dwg', 'gltf', 'glb'];
    if (!p.format || KNOWN.indexOf(p.format) < 0) {
      const zh = unsupportedFormat(p.name);
      log.event('load.fail', {
        loadId: this.loadId, fmt: p.format || 'unknown', stage: 'format',
        category: zh, raw: zh, bridgeReady: false, wire: 'n/a', fatal: '',
      });
      this.fail(zh);
      return;
    }
    const tLoad = Date.now();
    let initMs = 0;
    this.diag = createDiag({ scope: 'main' });
    markRunStart({ gen, name: p.name, format: p.format, size: p.size, build: DIAG_BUILD });
    const stg = this.diag.beginStage('load');
    try {
      // 聊天转发进来的文件：先落盘到 USER_DATA_PATH（持久化 + 离线 + 统一 .json 后缀）
      if (this.forward && !p.savedPath) {
        this.setProgress('保存聊天文件…', 3);
        p.savedPath = await this.prepareForward();
        if (!alive()) { stg.end('cancelled'); return; }
      }
      // DWG：只创建转换 Worker，不创建 OCCT Worker（同一页面同时只需一个 Worker）
      if (p.format === 'dwg') {
        this.dwgBridge = createDwgBridge();
        this.dwgBridge.onProgress((m) => { if (alive()) this.onWorkerProgress(m); });
        this.setProgress('初始化转换内核…', 5);
        const tInit = Date.now();
        try {
          // 分包已缓存时一次成功；缺失/下载中则导航占位页触发下载后重建 Worker 重试一次
          await this.dwgBridge.ensureReady();
        } catch (e1) {
          if (!alive()) { stg.end('cancelled'); return; }
          this.lastStage = 'init-retry';
          log.event('pkg.fail', {
            loadId: this.loadId, mode: 'nav-dwg', err: (e1 && e1.message) || String(e1),
          });
          this.setProgress('准备转换组件…', 8);
          try { if (this.app && this.app.ensurePkgDwg) await this.app.ensurePkgDwg(); } catch (_) {}
          try { this.dwgBridge.dispose(); } catch (_) {}
          if (!alive()) { stg.end('cancelled'); return; }
          this.dwgBridge = createDwgBridge();
          this.dwgBridge.onProgress((m) => { if (alive()) this.onWorkerProgress(m); });
          await this.dwgBridge.ensureReady();
        }
        initMs = Date.now() - tInit;
      } else {
        this.bridge = createBridge();
        this.bridge.onProgress((m) => { if (alive()) this.onWorkerProgress(m); });
        this.bridge.onDiag((d) => { this.lastWorkerDiag = d; });
        this.setProgress('初始化 3D 内核…', 5);
        if (p.format === 'step' || p.format === 'brep') {
          const tInit = Date.now();
          // 零级：pkg-cad（primary wasm）。**必须**在实例化之前确保 ——
          // 它原本只挂在 welcome 的 preloadRule 上，从聊天冷启动直进 viewer 时
          // 页面栈里没有 welcome ⇒ 从未下载 ⇒ load wasm failed（真机实测）。
          // 语义与 pkg-step 一致：导航到分包占位页激活（loadSubpackage 不够）。
          try { if (this.app && this.app.ensurePkgCad) await this.app.ensurePkgCad(); } catch (_) {}
          if (!alive()) { stg.end('cancelled'); return; }
          // 一级：程序化加载分包（不跳页，避免加载期闪烁）
          try { if (this.app && this.app.ensurePkgStep) await this.app.ensurePkgStep(); } catch (_) {}
          if (!alive()) { stg.end('cancelled'); return; }
          try {
            await this.bridge.ensureReady();
          } catch (e1) {
            if (!alive()) { stg.end('cancelled'); return; }
            // 二级兜底：导航预热（会短暂显示 pkg-step 页；分包已缓存时一次成功不走到这里）
            this.lastStage = 'init-retry';
            log.event('pkg.fail', {
              loadId: this.loadId, mode: 'nav', err: (e1 && e1.message) || String(e1),
            });
            this.setProgress('准备解析组件…', 8);
            try { this.bridge.dispose(); } catch (_) {}
            // 两个分包都要再兜一次：primary 可能就是缺 pkg-cad 激活。
            // 用 warmup*（导航激活）而不是 ensure*（可能只是重复 loadSubpackage）
            try { if (this.app && this.app.warmupPkgCadByNavigation) await this.app.warmupPkgCadByNavigation(); } catch (_) {}
            try { if (this.app && this.app.warmupPkgStepByNavigation) await this.app.warmupPkgStepByNavigation(); } catch (_) {}
            if (!alive()) { stg.end('cancelled'); return; }
            this.bridge = createBridge();
            this.bridge.onProgress((m) => { if (alive()) this.onWorkerProgress(m); });
            this.bridge.onDiag((d) => { this.lastWorkerDiag = d; });
            await this.bridge.ensureReady();
          }
          initMs = Date.now() - tInit;
        }
        if (!alive()) { stg.end('cancelled'); return; }
      }
      this.setProgress(p.format === 'dwg' ? '转换图纸…' : '读取文件…', 20);
      this.parsed = await loadModel({
        savedPath: p.savedPath, name: p.name, format: p.format, size: p.size,
        bridge: p.format === 'dwg' ? this.dwgBridge : this.bridge,
      });
      if (!alive()) { stg.end('cancelled'); return; }
      this._cacheParsedForDiag();
      // 桥关闭后 wire 不可查，先记录（load.ok 埋点用）
      const wireKind = this.bridge ? this.bridge.getWire() : (this.dwgBridge ? this.dwgBridge.getWire() : 'n/a');
      // 真正等待 Worker 关闭完成（releaseAll → 回执 → terminate），再创建渲染资源（plan-IOS C2）
      await this._closeBridge();
      if (!alive()) { stg.end('cancelled'); return; }
      this.setProgress('构建 3D 模型…', 99);
      const viewer = this.ensureViewer();
      if (!viewer) throw new Error('渲染初始化失败：' + (this._renderErr || 'canvas 不可用'));
      if (this.data.modelKind === 'dxf') {
        viewer.setDXF(this.parsed);
      } else {
        viewer.setModel(this.parsed);
        // 默认显示网格地面（2D 图纸不适用）
        viewer.setGrid(true);
      }
      const ms = this.parsed.measures || {};
      const meta = this.parsed.metadata || {};
      const timings = this.parsed.timings || {};
      const tri = ms.triangleCount || 0;
      const edges = ms.edgeCount || 0;
      const faces = this.parsed.faces ? this.parsed.faces.length : 0;
      log.event('load.ok', {
        loadId: this.loadId, fmt: p.format, ms: Date.now() - tLoad,
        readMs: timings.readMs, initMs, parseMs: timings.parseMs, convertMs: timings.convertMs,
        tri, edges, faces, lod: meta.lod, remesh: meta.remesh,
        wire: wireKind,
      });
      // 解析「成功但空」：高价值单条（各格式的“空”判定不同，见 isEmptyResult）
      if (this.isEmptyResult(p.format)) {
        log.event('measure.zero', { loadId: this.loadId, fmt: p.format });
      }
      this.buildModelInfo(ms, this.parsed.bbox);
      // lite 档：边/面拾取数据不存在，入口整体隐藏（不留「点了没反应」的按钮）
      if (meta.lite) {
        this.setData({ liteMode: true });
        log.event('load.lite', { loadId: this.loadId, fmt: p.format, tri, lod: meta.lod });
      }
      // DWG 含 3D 实体（ACIS）：当前无法渲染实体，给出可关闭的一次性提示。
      // 首次引导（showGuide）优先，避免两个弹层叠在一起。
      if (meta.solids > 0) {
        this._solidNoticePending = true;
        log.event('dwg.solid', { loadId: this.loadId, fmt: p.format, solids: meta.solids });
      }
      if (this._solidNoticePending && !this.data.showGuide) {
        this._solidNoticePending = false;
        this.setData({ showSolidNotice: true });
      }
      // 默认进入「测量-选边」：OCCT 且非 lite 档才有边几何（lite 隐藏入口，mesh 走测距，
      // DXF 的点击拾取不依赖 measureMode），复刻 chooseMeasureKind('edge') 的副作用链。
      if (this.data.modelKind === 'occt' && !this.data.liteMode) {
        this.viewer && (this.viewer.clearPick(), this.viewer.clearPickFace(), this.viewer.clearMeasure());
        this.measurePts = [];
        this.clearPanel();
        this.setData({ measureMode: true, measureKind: 'edge' });
        this.showEdgeTip();
        log.event('measure.autoOn', { loadId: this.loadId, fmt: p.format });
      }
      this.setData({
        loading: false, ready: true, percent: 100,
        triangleCount: tri,
        edgeCount: edges,
        positionCount: ms.positionCount || 0,
        faceCount: faces,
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
      const b = this.activeBridge();
      const wire = b ? b.getWire() : 'n/a';
      const bridgeReady = b ? b.isReady() : false;
      const fatal = (b && (b.getFatal() || b.getLastError())) || '';
      const zh = e && e.translated ? e.message : ((e && e.zh) || classify(raw).zh);
      const detail = [
        'stage=' + (this.lastStage || '?'),
        'category=' + category,
        'format=' + p.format,
        'wire=' + wire,
        'bridgeReady=' + bridgeReady,
        'fatal=' + (fatal || 'n/a'),
        'raw=' + raw,
      ].join('\n');
      if (this.diag) { this.diag.fail(category, raw, this.lastStage || '?'); this.diag.event('error-detail', { detail }); }
      this.setData({ rawError: raw, errorDetail: detail, errorCategory: category });
      log.event('load.fail', {
        loadId: this.loadId, fmt: p.format, stage: this.lastStage || 'unknown',
        category: zh, raw,
        bridgeReady, wire, fatal,
      });
      // 内核致命错误：只在此刻回放已过的阶段里程碑（正常路径不单独发，省额度）
      if (fatal) {
        log.event('kernel.milestone', {
          loadId: this.loadId, passed: this.passedStages.slice(), failAt: this.lastStage || 'unknown',
        });
      }
      this.fail(zh || raw || '加载失败');
      stg.end('error', { category });
      this._closeBridge();
      markRunEnd();
    }
  },

  // 解析成功但无几何：DXF/DWG 看图元数，其余看三角面（STEP/BREP 另看边数）——避免 STL 无边的误报
  isEmptyResult(fmt) {
    if (fmt === 'dxf' || fmt === 'dwg') {
      const ents = this.parsed && this.parsed.entities;
      return !ents || ents.length === 0;
    }
    const ms = (this.parsed && this.parsed.measures) || {};
    if ((ms.triangleCount || 0) === 0) return true;
    if ((fmt === 'step' || fmt === 'brep') && !((ms.edgeCount || 0) > 0)) return true;
    return false;
  },

  // 关闭并丢弃当前桥接层；解析结束后无需 Worker，释放其 Wasm 实例。
  // 返回 Promise：调用方可等待关闭真正完成（plan-IOS C2）。
  _closeBridge() {
    const b = this.bridge;
    if (!b) return Promise.resolve();
    this.bridge = null;
    try { return Promise.resolve(b.close ? b.close() : b.dispose()).catch(() => {}); }
    catch (e) { return Promise.resolve(); }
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
    // 阶段里程碑只入内存，不单独上报（load.ok 聚合；fatal 时才回放）
    if (m.stage && this.passedStages && this.passedStages.indexOf(m.stage) < 0) {
      this.passedStages.push(m.stage);
    }
    if (!this.data.loading) return;
    const map = {
      capability: [6, '初始化 3D 内核…'], 'shared-globals': [7, '初始化 3D 内核…'],
      'placeholder-ns': [8, '初始化 3D 内核…'], 'primary-ready': [10, '初始化 3D 内核…'],
      'secondary-ready': [13, '初始化 3D 内核…'], 'kernel-ready': [16, '初始化 3D 内核…'],
      'dwg-capability': [6, '初始化转换内核…'], 'dwg-wasm-ready': [10, '初始化转换内核…'],
      'dwg-kernel-ready': [14, '初始化转换内核…'], 'dwg-convert': [45, '转换图纸…'],
      'dwg-done': [95, '整理结果…'],
      decode: [25, '解码文件…'], parse: [40, '解析几何…'], measure: [50, '计算测量…'],
      edges: [60, '提取边线…'], faces: [66, '分析曲面…'], tessellate: [82, '网格化…'], done: [95, '整理结果…'],
    };
    const e = map[m.stage];
    if (e) this.setProgress(e[1], e[0]);
  },

  setProgress(text, percent) { this.setData({ progressText: text, percent: percent || 0 }); },
  fail(msg) { this.setData({ loading: false, ready: false, error: msg }); },

  // 当前格式对应的 Worker 桥：DWG 走转换桥，其余走 OCCT 桥（同一页面只存在一个）
  activeBridge() {
    return (this.params && this.params.format === 'dwg') ? this.dwgBridge : this.bridge;
  },

  cleanup() {
    // 先失效所有在途异步任务，再释放资源；重复调用安全
    this.destroyed = true;
    this.loadGen++;
    try { if (this.viewer) { this.viewer.dispose(); this.viewer = null; } } catch (e) {}
    this._closeBridge();
    try { if (this.dwgBridge) { this.dwgBridge.dispose(); this.dwgBridge = null; } } catch (e) {}
    // 诊断实验桥兜底关闭
    try {
      (this._diagBridges || []).forEach((b) => { try { b.close({ force: true }); } catch (e) {} });
    } catch (e) {}
    this._diagBridges = null;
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
    // 记录最近一次点击（遮挡模式切换后要重投同一个点，让差异立刻可见）
    this._lastTap = [x, y];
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
    // lite 档没有边几何（edges 阶段被跳过）：入口已隐藏，这里再挡一次，
    // 避免残留 UI 变成「点了没反应」的按钮
    if (this.data.liteMode) { this.clearPanel(); return; }
    const idx = this.viewer.pickEdge(x, y, { ignoreOcclusion: this.data.ignoreOcclusion });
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
    // lite 档没有面表（faces 阶段被跳过）→ 无面积/类型可展示。
    // 测距仍可用：pickFace 在无面表时退化为「只取命中点」的伪面。
    if (this.data.liteMode) { this.clearPanel(); return; }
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
      this.hideEdgeTip();
      this.clearPanel();
      return;
    }
    this.viewer && (this.viewer.clearPick(), this.viewer.clearPickFace(), this.viewer.clearMeasure());
    this.measurePts = [];
    this.clearPanel();
    this.setData({ measureMode: true, measureKind: kind, showMeasureMenu: false });
    if (kind === 'edge') this.showEdgeTip();
  },

  // 选边引导提示：5 秒自动消失。
  // 为什么需要它：默认着色模式下模型是**实心**的，边被表面遮住，
  // 用户很难判断线到底在哪、也难以点中；切到线框才看得见全部边。
  // 这不是缺陷说明，是**操作引导** —— 用户能自己解决，不必当成故障。
  showEdgeTip() {
    this.hideEdgeTip();
    this.setData({ edgeTip: true });
    this._edgeTipTimer = setTimeout(() => {
      this._edgeTipTimer = null;
      this.setData({ edgeTip: false });
    }, 5000);
  },
  hideEdgeTip() {
    if (this._edgeTipTimer) { clearTimeout(this._edgeTipTimer); this._edgeTipTimer = null; }
    if (this.data.edgeTip) this.setData({ edgeTip: false });
  },

  toggleGrid() { const g = !this.data.gridOn; this.viewer && this.viewer.setGrid(g); this.setData({ gridOn: g }); },

  // 选边「穿透遮挡」开关：穿透=true 时背面的边也能选中（旧行为，也是选不中/选错的主因）；
  // 关闭后只选未被面挡住的边。切换后立即重投当前选择，让用户立刻看到差异。
  toggleOcclusion() {
    const v = !this.data.ignoreOcclusion;
    this.setData({ ignoreOcclusion: v });
    if (this.viewer) {
      this.viewer.setPickOptions({ ignoreOcclusion: v });
      // 选中态可能因模式切换失效（被挡的边不再可选），重新拾取当前点
      if (this.data.edgeInfo && this._lastTap) {
        const r = this.viewer.pickEdgeDetail(this._lastTap[0], this._lastTap[1], { ignoreOcclusion: v });
        if (r) this.setHighlightOnly(r.edgeIndex); else this.clearPanel();
      }
    }
  },

  // 只更新高亮（不重算面板文本）：遮挡模式切换后同一条边仍是同一条边
  setHighlightOnly(idx) {
    this.viewer.setHighlightEdge(idx);
    const edge = this.parsed && this.parsed.edges[idx];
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

  dismissGuide() {
    guide.markSeen();
    this.setData({ showGuide: false });
    // 首次引导关闭后再弹出 3D 实体提示，避免两个弹层叠在一起
    if (this._solidNoticePending) {
      this._solidNoticePending = false;
      this.setData({ showSolidNotice: true });
    }
  },

  dismissSolidNotice() { this.setData({ showSolidNotice: false }); },

  copyError() {
    // 一键取证：错误 + 崩溃前持久化轨迹（最后 enter 阶段 = 崩溃时正在执行的阶段）+ 设备/构建信息 + 诊断报告
    // 盖上 _diag：哪台机器、哪个文件、第几次取证、本地几点 —— 崩溃取证要与本机 .ips 对时间线，
    // 且多份结果贴回来时不能靠猜哪份是哪台机器的。
    const evidence = stampDiag('viewer-error', {
      build: DIAG_BUILD,
      file: { name: this.params.name || '', format: this.params.format || '', size: this.params.size || 0 },
      unfinished: this.unfinished || null,
      device: createDiag({ scope: 'main' }).toJSON().device,
      report: this.lastDiagReport || null,
      trail: readTrail(),
    });
    const text = this.data.error + '\n---\n' + (this.data.errorDetail || '') + '\n---\n' + JSON.stringify(evidence);
    wx.setClipboardData({ data: text });
  },

  // 手动反馈：把本机最近轨迹上报（可补充描述），展示 reportId 并复制全文兜底
  reportLog() {
    feedback.confirmReport('viewer-error', { title: '上报日志' });
  },

  // 常驻反馈入口（正常使用中也可提交问题）
  feedback() {
    feedback.confirmReport('viewer-toolbar', { title: '反馈问题' });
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
      shapeType: ms.shapeType || ((this.params && this.params.format === 'dwg')
        ? 'DWG 图纸（线框）'
        : (this.data.modelKind === 'dxf' ? 'DXF 2D 图纸' : (this.data.modelKind === 'mesh' ? '网格模型' : '—'))),
      tri: ms.triangleCount || 0,
      edges: ms.edgeCount || 0,
      faces: this.parsed && this.parsed.faces ? this.parsed.faces.length : 0,
      // 逐行可用性，而不是合并成一个 isSolid：
      // area/length 现在是逐面/逐边求和得来的，lite 档整段跳过 edges/faces 时拿不到，
      // 这时「有实体但表面积是 —」比「干脆不显示这一行」更让人困惑。
      hasVol: ms.volume != null && !isNaN(ms.volume),
      hasArea: ms.area != null && !isNaN(ms.area),
      hasLength: ms.length != null && !isNaN(ms.length),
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

  // ── 诊断实验（plan-IOS §五-B；仅诊断用，不进入正常用户流程）──
  // 每次实验使用独立新 Worker；B0 无 Worker；B1–B5 不创建 WebGL（错误态下 renderer 尚未创建）。
  __runExperiment(name, times) {
    if (this.bridge) return Promise.resolve({ err: '加载进行中，稍后再试' });
    times = Math.max(1, Math.min(5, Number(times) || 1));
    const list = experimentList(name);
    const runs = [];
    const self = this;
    async function loop() {
      for (let i = 0; i < times; i++) {
        for (const n of list) {
          if (self.destroyed) break;
          persistTrail({ kind: 'diag-start', experiment: n, seq: i + 1 });
          const r = await self._runOneExperiment(n, i + 1);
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
  },

  // 创建桥并完成初始化：分包未激活时先程序化加载分包（不跳页），再退化到导航预热
  // （与 startLoad 一致；诊断模式必须复用）
  async _createReadyBridge() {
    const make = () => {
      const b = createBridge();
      (this._diagBridges = this._diagBridges || []).push(b);
      return b;
    };
    let b = make();
    try { await b.ensureReady(); return b; }
    catch (e1) {
      try { b.close({ force: true }); } catch (_) {}
      // 一级：wx.loadSubpackage（无页面跳转，避免加载期闪烁）
      try { if (this.app && this.app.ensurePkgStep) await this.app.ensurePkgStep(); } catch (_) {}
      b = make();
      try { await b.ensureReady(); return b; }
      catch (e2) {
        try { b.close({ force: true }); } catch (_) {}
        // 二级：导航预热（会短暂显示 pkg-step 页，仅作兜底）
        try { if (this.app && this.app.warmupPkgStepByNavigation) await this.app.warmupPkgStepByNavigation(); } catch (_) {}
        b = make();
        await b.ensureReady();
        return b;
      }
    }
  },

  async _runOneExperiment(name, seq) {
    this.lastWorkerDiag = null;
    const p = this.params;
    const rep = { experiment: name, seq, at: Date.now(), viewerExisted: !!this.viewer };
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
        const app = this.app || getApp();
        const cached = app && app.globalData && app.globalData.__diagParsed;
        if (!cached) { rep.ok = false; rep.err = '无缓存解析结果（先运行 B5/B6 或正常加载）'; return rep; }
        this.parsed = cached;
        const viewer = this.ensureViewer();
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
      const bridge = await this._createReadyBridge();
      bridge.onDiag((d) => { this.lastWorkerDiag = d; });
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
          const sampleText = this._boxSampleText();
          if (!sampleText) { rep.ok = false; rep.err = '缺少 box.step 样本'; return rep; }
          if (name === 'G2' || name === 'G2R') {
            const mode = name === 'G2R' ? 'retain' : 'release';
            bridge.onProgress((o) => {
              if (typeof o.iterations === 'number') this.setProgress('内存诊断：' + o.iterations + ' / 200000', Math.round(o.iterations / 2000));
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
              b2 = await this._createReadyBridge();
              item.initMs = Date.now() - ti;
              b2.onDiag((d) => { this.lastWorkerDiag = d; });
              try {
                const r = await b2.parse({ fileName: p.name, method, text: text.slice(0, n), stopAfter: 'import' });
                item.ok = true;
                item.stage = r.stage;
                item.stats = r.stats || null;
                item.wasmBytes = this.lastWorkerDiag && this.lastWorkerDiag.memory ? this.lastWorkerDiag.memory.bytes : null;
                item.placeholderCalls = this.lastWorkerDiag && this.lastWorkerDiag.geometry ? this.lastWorkerDiag.geometry.placeholderCalls : null;
              } catch (e) {
                // 截断的 STEP 大概率在 EOF 处报错 —— 需要的是错误诊断里的 wasmBytes / 跳板计数（增长量化）
                item.ok = false;
                item.err = String((e && e.message) || e).slice(0, 120);
                item.wasmBytes = this.lastWorkerDiag && this.lastWorkerDiag.memory ? this.lastWorkerDiag.memory.bytes : null;
                item.placeholderCalls = this.lastWorkerDiag && this.lastWorkerDiag.geometry ? this.lastWorkerDiag.geometry.placeholderCalls : null;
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
          this._cacheParsedForDiag(r);
          rep.ok = true;
          rep.tri = r.measures && r.measures.triangleCount;
          rep.resultBytes = this._approxResultBytes(r);
        } else if (name === 'B6') {
          const r = await bridge.parse({ fileName: p.name, method, text });
          normalizeResult(r);
          r.metadata = r.metadata || {};
          r.metadata.sourceFile = p.name;
          this.parsed = r;
          this._cacheParsedForDiag(r);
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
      if (name === 'B6' && !this.destroyed) {
        const viewer = this.ensureViewer();
        if (!viewer) { rep.ok = false; rep.err = 'renderer 创建失败'; }
        else { viewer.setModel(this.parsed); viewer.setGrid(true); rep.rendered = true; }
      }
      rep.wasmBytes = rep.churn && rep.churn.afterReleaseAll ? rep.churn.afterReleaseAll.wasmBytes
        : (this.lastWorkerDiag && this.lastWorkerDiag.memory ? this.lastWorkerDiag.memory.bytes : null);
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
  },

  // 内置 box.step 样本文本（G2/G3 探针用；text 或 base64 两种存储）
  _boxSampleText() {
    try {
      const samples = require('../../assets/samples');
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
  },

  _approxResultBytes(r) {
    let n = 0;
    const add = (x) => {
      if (!x) return;
      if (typeof x.byteLength === 'number') n += x.byteLength;
      else if (typeof x.length === 'number') n += x.length * 4;
    };
    if (r.mesh) { add(r.mesh.positions); add(r.mesh.normals); add(r.mesh.indices); }
    add(r.edgePoints); add(r.edgeGroups); add(r.faceGroups);
    return n;
  },

  // 诊断夹具缓存（B7）：与传入对象同一引用，不产生数据副本
  _cacheParsedForDiag(parsed) {
    try {
      const app = this.app || getApp();
      if (app && app.globalData) app.globalData.__diagParsed = parsed || this.parsed;
    } catch (e) {}
  },

  // 先独立验证修正后的 G2，拿到真机结果后再选择下一项，避免后续实验崩溃覆盖证据。
  async runDiagExperiments() {
    if (this._diagRunning) return;
    this._diagRunning = true;
    markRunStart({ gen: 0, name: this.params.name + '·诊断', format: this.params.format, size: this.params.size, build: DIAG_BUILD });
    try {
      const report = await this.__runExperiment('DIAG', 1);
      const trail = readTrail(); // 崩溃前阶段证据随报告一起回传
      try { persistTrail({ kind: 'diag-report', pass: report.pass, total: report.total }); } catch (e) {}
      markRunEnd();
      // 盖章：诊断类型 + 机型 + 本地时间，别让多份报告贴回来时分不清哪份是哪台机器跑的
      const stamped = stampDiag('viewer-diag-report', Object.assign({}, report, {
        unfinished: this.unfinished || null,
        device: createDiag({ scope: 'main' }).toJSON().device,
        trail,
      }));
      wx.setClipboardData({
        data: JSON.stringify(stamped),
        success: () => wx.showToast({ title: '诊断结果已复制', icon: 'none' }),
        fail: () => {},
      });
    } catch (e) {
      wx.showToast({ title: '诊断失败：' + ((e && e.message) || e), icon: 'none' });
    } finally {
      this._diagRunning = false;
    }
  },

  // ── 自动化诊断 ──
  __diag() {
    return {
      hasCanvas: !!this.canvas, hasViewer: !!this.viewer, rect: this.rect, params: this.params,
      error: this.data.error, progressText: this.data.progressText, ready: this.data.ready,
      rawError: this.data.rawError || null,
      hasBridge: !!(this.bridge || this.dwgBridge),
      bridgeReady: !!(this.activeBridge() && this.activeBridge().isReady()),
      scene: (() => { try { return wx.getEnterOptionsSync().scene; } catch (e) { return null; } })(),
      forward: this.forward ? { name: this.forward.name, format: this.forward.format, size: this.forward.size } : null,
      source: this.params && this.params.source,
      solidNotice: !!this.data.showSolidNotice,
      navInsets: { navTop: this.data.navTop, navRight: this.data.navRight, statusBarHeight: this.data.statusBarHeight, panelTop: this.data.panelTop },
    };
  },
  // 可导出的诊断 JSON（只读，不触发渲染/像素读取 —— plan-IOS A3）
  // 渲染探针请单独调用 __probeRender，避免内存故障记录被主动探针污染。
  __diagExport() {
    return {
      at: new Date().toISOString(),
      build: DIAG_BUILD,
      unfinished: this.unfinished || null,
      trail: readTrail(),
      run: this.diag ? this.diag.toJSON() : null,
      worker: this.lastWorkerDiag || null,
      stage: this.lastStage || null,
      errorCategory: this.data.errorCategory || null,
      bridgeState: this.bridge ? this.bridge.getState() : 'closed',
      lastDiagReport: this.lastDiagReport || null,
      diag: this.__diag(),
      measures: this.__measures(),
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

  // 选边质量专项：两种遮挡模式各跑一遍，对每条边用**沿线多点采样**做拾取。
  //
  // 为什么不能只看 __pickAll 的「命中率」：中点拾取只测「点在边上」，
  // 测不到「点在边上但选错了旁边那条」这个真实故障（旧实现正是这样）。
  // 沿线多点采样把每条边拆成若干点，逐点验「拾到的边是否属于该边」，
  // 于是「选错」与「选不中」被分别计数（exact / wrong / miss）。
  //
  // ⚠️ **必须分批跑**：T1.stp 有 664 条边，664×9×2 ≈ 12k 次拾取，
  //    每次都要扫 664 段 ⇒ 单次调用远超 automator 的 ~19s 响应上限（IDE 侧，改不了）。
  //    与 bigstep-import 同一套路：__pickQualityStart 发起后立刻返回，
  //    驱动侧轮询 __pickQualityPoll 取结果（设备侧已在页面方法里记着，无需 IPC）。
  __pickQualityStart(samplesPerEdge, batchEdges) {
    this.__pq = {
      samples: Math.max(3, samplesPerEdge || 9),
      batch: Math.max(1, batchEdges || 40),
      cursor: 0,
      done: false,
      error: null,
      startedAt: Date.now(),
      modes: {
        thru: { total: 0, exact: 0, wrong: 0, miss: 0, wrongSamples: [], ms: 0 },
        cull: { total: 0, exact: 0, wrong: 0, miss: 0, wrongSamples: [], ms: 0 },
      },
      edgeCount: (this.parsed && this.parsed.edges ? this.parsed.edges.length : 0),
    };
    // 后台跑完；不 await（否则撞 IDE 响应上限）
    const drive = () => this.__pqStep();
    try { setTimeout(drive, 0); } catch (e) { drive(); }
    return { started: true, edgeCount: this.__pq.edgeCount, samples: this.__pq.samples, batch: this.__pq.batch };
  },

  // 一批：每批处理 batchEdges 条边，两个模式各扫一遍，然后立刻续下一批
  __pqStep() {
    const q = this.__pq;
    if (!q || q.done) return;
    try {
      const edges = (this.parsed && this.parsed.edges) || [];
      const N = q.samples;
      const end = Math.min(edges.length, q.cursor + q.batch);
      const modes = [
        { key: 'thru', ignoreOcclusion: true },
        { key: 'cull', ignoreOcclusion: false },
      ];
      for (const mode of modes) {
        const acc = q.modes[mode.key];
        const t0 = Date.now();
        for (let i = q.cursor; i < end; i++) {
          for (let k = 0; k < N; k++) {
            const p = this.viewer.edgePointScreen(i, k / (N - 1));
            if (!p) continue;
            acc.total++;
            const r = this.viewer.pickEdgeDetail(p[0], p[1], { ignoreOcclusion: mode.ignoreOcclusion });
            if (!r || r.edgeIndex < 0) { acc.miss++; continue; }
            if (r.edgeIndex === i) acc.exact++;
            else {
              acc.wrong++;
              if (acc.wrongSamples.length < 12) {
                acc.wrongSamples.push({ want: i, got: r.edgeIndex, at: k, px: +p[0].toFixed(1), py: +p[1].toFixed(1), cands: r.candidates, occl: r.occluded });
              }
            }
          }
        }
        acc.ms += Date.now() - t0;
      }
      q.cursor = end;
      q.progress = end / Math.max(1, edges.length);
      if (end >= edges.length) {
        q.done = true;
        q.finishedAt = Date.now();
        return;
      }
      const drive = () => this.__pqStep();
      try { setTimeout(drive, 0); } catch (e) { drive(); }
    } catch (e) {
      q.error = (e && e.message) || String(e);
      q.done = true;
    }
  },

  __pickQualityPoll() {
    const q = this.__pq;
    if (!q) return { err: 'not started' };
    const out = { done: q.done, progress: q.progress || 0, cursor: q.cursor, edgeCount: q.edgeCount, error: q.error, elapsedMs: q.finishedAt ? q.finishedAt - q.startedAt : Date.now() - q.startedAt };
    if (q.done && !q.error) {
      out.modes = {};
      for (const k of ['thru', 'cull']) {
        const m = q.modes[k];
        out.modes[k] = {
          total: m.total, exact: m.exact, wrong: m.wrong, miss: m.miss,
          exactRate: m.total ? m.exact / m.total : 0,
          wrongRate: m.total ? m.wrong / m.total : 0,
          missRate: m.total ? m.miss / m.total : 0,
          ms: m.ms, wrongSamples: m.wrongSamples,
        };
      }
    }
    return out;
  },

  // 同步版：只在小模型（边数少）上用；大模型请用 __pickQualityStart + __pickQualityPoll
  __pickQuality(samplesPerEdge) {
    if (!this.viewer || !this.parsed) return { err: 'no viewer' };
    const N = Math.max(3, samplesPerEdge || 9);
    const edges = this.parsed.edges || [];
    if (edges.length > 120) return { err: '模型边数 ' + edges.length + ' 过多，请改用 __pickQualityStart（会撞 automator 响应上限）' };
    this.__pickQualityStart(samplesPerEdge, 1e9);
    // 同步驱动到完成
    let guard = 0;
    while (this.__pq && !this.__pq.done && guard++ < 1000) this.__pqStep();
    return this.__pickQualityPoll();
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
  // 旧实现的对照基线：固定 14px + 遍历顺序首个最小 + 无深度。
  // 只在**自动化**里跑，用来量化「改前 vs 改后」的差距（用户报的是手感，数字要能追溯）。
  // ⚠️ 必须复刻**旧逻辑**，不是再实现一遍新逻辑；否则两组数同源、差异恒为 0。
  // ⚠️ 同样分批：12k 次 × 664 段会撞 automator 响应上限（同 __pickQuality）。
  __pickQualityBaselineStart(samplesPerEdge, batchEdges) {
    this.__pqb = {
      samples: Math.max(3, samplesPerEdge || 9),
      batch: Math.max(1, batchEdges || 40),
      cursor: 0, done: false, error: null, startedAt: Date.now(),
      total: 0, exact: 0, wrong: 0, miss: 0, wrongSamples: [], ms: 0,
      edgeCount: (this.parsed && this.parsed.edges ? this.parsed.edges.length : 0),
    };
    const drive = () => this.__pqbStep();
    try { setTimeout(drive, 0); } catch (e) { drive(); }
    return { started: true, edgeCount: this.__pqb.edgeCount, samples: this.__pqb.samples, batch: this.__pqb.batch };
  },

  __pqbStep() {
    const q = this.__pqb;
    if (!q || q.done) return;
    try {
      const seg = this.viewer.__segments();
      if (!seg) { q.error = 'viewer 未暴露线段'; q.done = true; return; }
      const { segPos, segCount, segEdgeId } = seg;
      const edges = (this.parsed && this.parsed.edges) || [];
      const N = q.samples;
      const end = Math.min(edges.length, q.cursor + q.batch);
      const thr2 = 14 * 14; // 旧实现的固定阈值
      const t0 = Date.now();
      for (let i = q.cursor; i < end; i++) {
        for (let k = 0; k < N; k++) {
          const p = this.viewer.edgePointScreen(i, k / (N - 1));
          if (!p) continue;
          q.total++;
          // 旧裁决：屏幕距离最小者胜（相等则先来者胜），无任何深度概念
          let best = -1, bestD2 = thr2;
          for (let s = 0; s < segCount; s++) {
            const o = s * 6;
            const a = this.viewer.projectScreen(segPos[o], segPos[o + 1], segPos[o + 2]);
            const b = this.viewer.projectScreen(segPos[o + 3], segPos[o + 4], segPos[o + 5]);
            if (!a || !b) continue;
            const d = this.viewer.pointSegDist2(p[0], p[1], a[0], a[1], b[0], b[1]);
            if (d < bestD2) { bestD2 = d; best = segEdgeId[s]; }
          }
          if (best < 0) q.miss++;
          else if (best === i) q.exact++;
          else { q.wrong++; if (q.wrongSamples.length < 12) q.wrongSamples.push({ want: i, got: best, at: k }); }
        }
      }
      q.ms += Date.now() - t0;
      q.cursor = end;
      q.progress = end / Math.max(1, edges.length);
      if (end >= edges.length) { q.done = true; q.finishedAt = Date.now(); return; }
      const drive = () => this.__pqbStep();
      try { setTimeout(drive, 0); } catch (e) { drive(); }
    } catch (e) {
      q.error = (e && e.message) || String(e);
      q.done = true;
    }
  },

  __pickQualityBaselinePoll() {
    const q = this.__pqb;
    if (!q) return { err: 'not started' };
    const out = {
      done: q.done, progress: q.progress || 0, cursor: q.cursor, edgeCount: q.edgeCount, error: q.error,
      elapsedMs: q.finishedAt ? q.finishedAt - q.startedAt : Date.now() - q.startedAt,
    };
    if (q.done && !q.error) {
      out.modes = {
        old: {
          total: q.total, exact: q.exact, wrong: q.wrong, miss: q.miss,
          exactRate: q.total ? q.exact / q.total : 0,
          wrongRate: q.total ? q.wrong / q.total : 0,
          missRate: q.total ? q.miss / q.total : 0,
          ms: q.ms, tolerance: 14, wrongSamples: q.wrongSamples,
        },
      };
    }
    return out;
  },

  // 同步版（仅小模型）：大模型请用 __pickQualityBaselineStart + Poll
  __pickQualityBaseline(samplesPerEdge) {
    if (!this.viewer || !this.parsed) return { err: 'no viewer' };
    const edges = this.parsed.edges || [];
    if (edges.length > 120) return { err: '模型边数 ' + edges.length + ' 过多，请改用 __pickQualityBaselineStart' };
    this.__pickQualityBaselineStart(samplesPerEdge, 1e9);
    let guard = 0;
    while (this.__pqb && !this.__pqb.done && guard++ < 1000) this.__pqbStep();
    return this.__pickQualityBaselinePoll();
  },

  // 选边几何诊断：把「边在屏幕上到底挤成什么样」量化出来。
  // 为什么需要：选边精确率低有**两种完全不同的成因**——
  //   ① 裁决错（实现问题）② 判据不可分（两条边在屏幕上重合到 <1px，人眼也分不出）。
  // 只报精确率时两者同形，必须先把「可分性」量出来才知道该修哪边。
  __pickGeometryProbe() {
    if (!this.viewer || !this.parsed) return { err: 'no viewer' };
    const edges = this.parsed.edges || [];
    const pts = [];
    for (let i = 0; i < edges.length; i++) {
      const p = this.viewer.edgePointScreen(i, 0.5);
      if (p) pts.push({ i, x: p[0], y: p[1] });
    }
    if (!pts.length) return { err: '没有边能投影到屏幕', edgeCount: edges.length };
    const W = this.data.canvasW, H = this.data.canvasH;
    const outside = pts.filter((p) => p.x < 0 || p.x > W || p.y < 0 || p.y > H).length;
    const TOL = 18, INDIST = 2; // CSS px
    const nearestList = [];
    const crowd = pts.map((p) => {
      let n = 0, nearest = Infinity;
      for (const q of pts) {
        if (q.i === p.i) continue;
        const d = Math.hypot(q.x - p.x, q.y - p.y);
        if (d < nearest) nearest = d;
        if (d <= TOL) n++;
      }
      nearestList.push(nearest);
      return { i: p.i, crowd: n, nearest: +nearest.toFixed(2), x: +p.x.toFixed(1), y: +p.y.toFixed(1) };
    });
    nearestList.sort((a, b) => a - b);
    const pct = (q) => nearestList[Math.min(nearestList.length - 1, Math.floor(nearestList.length * q))];
    const indist = nearestList.filter((d) => d < INDIST).length;
    const xs = pts.map((p) => p.x), ys = pts.map((p) => p.y);
    return {
      edgeCount: edges.length, canvas: { W, H }, withMid: pts.length, outside,
      bbox: {
        minX: +Math.min.apply(null, xs).toFixed(1), maxX: +Math.max.apply(null, xs).toFixed(1),
        minY: +Math.min.apply(null, ys).toFixed(1), maxY: +Math.max.apply(null, ys).toFixed(1),
      },
      nearest: { min: +nearestList[0].toFixed(2), p10: +pct(0.1).toFixed(2), median: +pct(0.5).toFixed(2), p90: +pct(0.9).toFixed(2) },
      INDIST,
      indistinguishableCount: indist,
      indistinguishableRate: +(indist / Math.max(1, nearestList.length)).toFixed(4),
      worstCrowd: crowd.slice().sort((a, b) => b.crowd - a.crowd).slice(0, 8),
      closestPairs: crowd.slice().sort((a, b) => a.nearest - b.nearest).slice(0, 12),
    };
  },

  // 两套裁决的**同点对照**：在同一批采样点上同时跑「新裁决」与「旧裁决」，
// 逐点比较并只报告不一致的那些。
// 为什么要有它：新旧精确率差了 5 倍（92.45% vs 24.85%）但两者的裁决公式看起来一样，
//   光看公式推不出来。必须把**第一个不一致的点**连同该点的全部中间量一起吐出来，
//   否则只能猜。（第一版就猜错了三轮：先怪阈值、再怪 tie-break、最后怪矩阵幂等。）
__pickCompareOldNew(limit) {
    if (!this.viewer || !this.parsed) return { err: 'no viewer' };
    const seg = this.viewer.__segments();
    if (!seg) return { err: 'no segments' };
    const { segPos, segCount, segEdgeId } = seg;
    const edges = this.parsed.edges || [];
    const tol2 = 14 * 14;
    let checked = 0, agree = 0, differ = 0;
    const diffs = [];
    for (let i = 0; i < edges.length && diffs.length < (limit || 6); i++) {
      const p = this.viewer.edgePointScreen(i, 0.5);
      if (!p) continue;
      const [px, py] = p;
      checked++;
      // 旧：projectScreen + pointSegDist2 + 严格 <
      let oldBest = -1, oldD2 = tol2, oldSeg = -1;
      for (let s = 0; s < segCount; s++) {
        const o = s * 6;
        const a = this.viewer.projectScreen(segPos[o], segPos[o + 1], segPos[o + 2]);
        const b = this.viewer.projectScreen(segPos[o + 3], segPos[o + 4], segPos[o + 5]);
        if (!a || !b) continue;
        const d = this.viewer.pointSegDist2(px, py, a[0], a[1], b[0], b[1]);
        if (d < oldD2) { oldD2 = d; oldBest = segEdgeId[s]; oldSeg = s; }
      }
      // 新：同一个点走生产裁决
      const r = this.viewer.pickEdgeDetail(px, py, { ignoreOcclusion: true });
      const newBest = r ? r.edgeIndex : -1;
      if (newBest === oldBest) { agree++; continue; }
      differ++;
      // 把该点上「目标边」与「两边各自选中段」的 d2 / 深度全吐出来
      const targetSeg = [];
      for (let s = 0; s < segCount; s++) if (segEdgeId[s] === i) targetSeg.push(s);
      const targetD2 = targetSeg.map((s) => {
        const o = s * 6;
        const a = this.viewer.projectScreen(segPos[o], segPos[o + 1], segPos[o + 2]);
        const b = this.viewer.projectScreen(segPos[o + 3], segPos[o + 4], segPos[o + 5]);
        if (!a || !b) return null;
        return +this.viewer.pointSegDist2(px, py, a[0], a[1], b[0], b[1]).toFixed(3);
      });
      diffs.push({
        want: i, oldBest, newBest,
        px: +px.toFixed(2), py: +py.toFixed(2),
        oldD2: +oldD2.toFixed(3), oldSeg,
        newD2: r ? +r.screenDistPx.toFixed(3) : null, newSeg: r ? r.segIndex : null,
        newDepth: r ? +r.depth.toFixed(2) : null,
        newCands: r ? r.candidates : null,
        targetSegCount: targetSeg.length,
        targetD2,
      });
    }
    return { checked, agree, differ, diffs };
  },

  // 遮挡容差扫描：在**同一批采样点**上试若干 slop，量出每档的 exact/wrong/miss。
  // 为什么必须扫：slop 的合理值依赖「三角形面内部 vs 面交线」的几何差，
  // 它随模型尺度、网格化密度、相机距离而变 —— 拍一个常数必然在某个模型上失效。
  // 实测 T1.stp 用 1% 时遮挡模式精确率只有 38.97%（728/1409 候选被误判）。
  __pickOcclusionSweep(samplesPerEdge, edgeLimit) {
    if (!this.viewer || !this.parsed) return { err: 'no viewer' };
    const edges = (this.parsed && this.parsed.edges) || [];
    const N = Math.max(3, samplesPerEdge || 5);
    const limit = Math.min(edges.length, edgeLimit || 120);
    const R = this.viewer.getOrbitRadius ? this.viewer.getOrbitRadius() : 100;
    const SLOP_FACTORS = [0.005, 0.01, 0.02, 0.05, 0.1, 0.25];
    const out = { edgeLimit: limit, samples: N, radius: R, rows: [] };
    // 先收集采样点（一次投影，供所有档复用）
    const pts = [];
    for (let i = 0; i < limit; i++) {
      for (let k = 0; k < N; k++) {
        const p = this.viewer.edgePointScreen(i, k / (N - 1));
        if (p) pts.push([i, p[0], p[1]]);
      }
    }
    for (const f of SLOP_FACTORS) {
      let exact = 0, wrong = 0, miss = 0;
      for (const [i, px, py] of pts) {
        const r = this.viewer.pickEdgeDetail(px, py, { ignoreOcclusion: false, occlusionSlop: Math.max(1e-4, R * f) });
        if (!r || r.edgeIndex < 0) { miss++; continue; }
        if (r.edgeIndex === i) exact++; else wrong++;
      }
      const total = pts.length;
      out.rows.push({
        factor: f, slop: Math.max(1e-4, R * f), total, exact, wrong, miss,
        exactRate: total ? exact / total : 0,
      });
    }
    out.best = out.rows.reduce((a, b) => (b.exactRate > a.exactRate ? b : a), out.rows[0]);
    return out;
  },

// 共享顶点歧义度量：残余失败里有多少是**几何上无法区分**的。
  //
  // 为什么还要再拆一层：__pickOcclusionBlame 把「目标边没被选中」记成 wrongVisible，
  // 实测残余全部落在边的**端点**（k=0）且 tD2===winD2===0。但「点落在共享顶点上」
  // 并不自动等于「拾取错了」—— 相邻两条边**都**经过那个顶点，两条边的 d² 都精确为 0，
  // 裁决走到「d² 相等」这一支时由深度决胜，选中哪条都是合法的。
  //
  // 换句话说：**如果点恰好落在共享顶点上，「必须选中边 i」这个判据本身是病态的**，
  // 它要求拾取器做到几何上不可能的区分。这类样本不该计入精确率分母。
  //
  // 判据（逐点）：
  //   sharedVertex = 点是否精确落在目标边的端点上（t=0 或 t=1）
  //   同屏重合    = 目标边与胜出边在**屏幕像素尺度**上不可分辨（d² 同为 0）
  // 两者同时成立 ⇒ 该样本对「选中边 i」没有唯一正确答案 ⇒ 计入 ambiguous，不计 defect。
  //
  // ⚠️ 这仍然是**判据**，不是修复。是否要用它修正精确率口径，
  //    取决于本轮量出来的 ambiguous 占比 —— 若占比极高，说明「92%」这类数字
  //    本身就掺了不可判定的样本，需要一并说明而不是假装是精确率。
  // 共享顶点歧义 + 遮挡正确性审计（**统一口径**，取代分别用两个探针复核）
  //
  // ⚠️ 这段曾经有过一个严重错误：歧义审计只排除了「共享顶点无解」，
  //    却**从未判断目标边是否被实体面遮挡** ⇒ 遮挡模式下被正确剔除的**背边**
  //    全被记成 wrongReal。于是出现了自相矛盾的两个读数：
  //      __pickOcclusionBlame  ⇒ front wrong=170，其中 150(88%) 是「目标边本就在背后」
  //      __pickAmbiguityAudit  ⇒ front/interior wrongReal=150（判为「真实缺陷」）
  //    同一批样本，两个探针给出互斥的归因。
  //    ⇒ **任何"审计未选中"的口径，都必须同时区分「歧义」与「被挡」两件事**，
  //      只拆一层会把下一层重新混进来。下面四类互斥且穷尽：
  //
  //      exact          选中目标边
  //      miss           什么都没选中
  //      wrongAmbiguous 选错，且该点两条边屏幕距离都≈0 ⇒ 判据无唯一解（不可判定）
  //      wrongBehind    选错，且目标边本就在射线首个命中面之后 ⇒ **正确剔除**
  //      wrongReal      选错，且目标边既无歧义也未被挡 ⇒ 真实缺陷
  //
  // 只有 wrongReal 才是「该修的东西」。
  __pickAmbiguityAudit(samplesPerEdge, edgeLimit, viewName, interiorOnly, ignoreOcc) {
    if (!this.viewer || !this.parsed) return { err: 'no viewer' };
    const edges = (this.parsed && this.parsed.edges) || [];
    const N = Math.max(3, samplesPerEdge || 5);
    const limit = Math.min(edges.length, edgeLimit || 60);
    if (viewName) this.viewer.setView(viewName);
    // interiorOnly：只采**内点**（t 避开两端）。
    // 为什么需要：t=0/1 恰好落在相邻边共用的顶点上，那里两条边的屏幕距离都精确为 0，
    //   「必须选中边 i」在几何上无唯一解 —— 实测 iso/top/left 三个视角的失败
    //   100% 属于此类（ambiguousShare=1，可判定精确率 100%）。
    //   端点采样统计的是「用户根本分不清自己点了哪条边」的样本，不代表点击手感。
    //   ⚠️ 两组数字都要保留：内点数是用户实际手感，端点数暴露共享顶点密度。
    const tLo = interiorOnly ? 0.15 : 0;
    const tHi = interiorOnly ? 0.85 : 1;
    let exact = 0, wrongBehind = 0, wrongAmbiguous = 0, wrongReal = 0, miss = 0;
    const realSamples = [];
    const R = this.viewer.getOrbitRadius ? this.viewer.getOrbitRadius() : 100;
    const slop = Math.max(1e-4, R * 0.2);
    for (let i = 0; i < limit; i++) {
      for (let k = 0; k < N; k++) {
        const t = tLo + (tHi - tLo) * (k / (N - 1));
        const p = this.viewer.edgePointScreen(i, t);
        if (!p) continue;
        const [px, py] = p;
        const res = this.viewer.pickEdgeDetail(px, py, { ignoreOcclusion: ignoreOcc });
        if (!res || res.edgeIndex < 0) { miss++; continue; }
        if (res.edgeIndex === i) { exact++; continue; }

        // ① 先判「是否歧义」：目标边在��点的 d² 与胜出边的 d² 都≈0 ⇒ 屏幕上不可分辨。
        //    注意：**内点也可能歧义** —— 相邻边在屏幕上贴合到亚像素时同样无唯一解，
        //    所以这里不能靠 k===0 判定，必须实测 d²。
        const rr = this.viewer.edgeRange(i);
        let tD2 = null, tDepth = null;
        if (rr) {
          const [start, count] = rr;
          let best = Infinity, bestDepth = null;
          for (let q = 0; q < count; q++) {
            const r = this.viewer.__segNearestFor(px, py, start + q);
            if (r && r.d2 < best) { best = r.d2; bestDepth = r.depth; }
          }
          tD2 = best; tDepth = bestDepth;
        }
        const winD2 = res.screenDistPx * res.screenDistPx;
        if (tD2 != null && tD2 <= 1e-6 && winD2 <= 1e-6) { wrongAmbiguous++; continue; }

        // ② 再判「是否被挡」：目标边本就在射线首个命中面之后 ⇒ 剔除它是正确行为。
        //    穿透模式下没有剔除发生，此时 behind 不该算作失败的一部分 ——
        //    穿透选中别的边只可能是「更近的另一条边在屏幕上更贴」，那是正常的歧义/覆盖。
        if (ignoreOcc === false) {
          const probe = this.viewer.frontSurfaceProbe(px, py);
          const front = probe ? probe.depth : null;
          if (front != null && tDepth != null && tDepth > front + slop) { wrongBehind++; continue; }
        }

        // ③ 都不成立 ⇒ 真实的过度剔除 / 拾取缺陷（唯一该修的东西）
        wrongReal++;
        if (realSamples.length < 10) realSamples.push({ edge: i, k, picked: res.edgeIndex, tD2, winD2, tDepth });
      }
    }
    const total = exact + wrongBehind + wrongAmbiguous + wrongReal + miss;
    const wrongTotal = wrongBehind + wrongAmbiguous + wrongReal;
    return {
      view: viewName || 'iso', interiorOnly: !!interiorOnly, tRange: [tLo, tHi],
      mode: ignoreOcc === false ? 'cull' : 'thru',
      total, exact, miss,
      wrongBehind, wrongAmbiguous, wrongReal,
      // 残余失败里「几何上无唯一解」的占比 —— 越高说明精确率口径本身需要说明
      ambiguousShare: wrongTotal ? wrongAmbiguous / wrongTotal : 0,
      // 只计「可判定」样本后的精确率
      exactRateDeterminable: (exact + wrongReal) ? exact / (exact + wrongReal) : null,
      exactRateRaw: total ? exact / total : 0,
      realSamples,
    };
  },

  // 选边模式诊断：验证「默认着色模式下 segPos 未构建 ⇒ 选不中」。
  //
  // ⚠️ 这三个方法**不得**经过 viewer.__segments()/edgePointScreen/edgeRange ——
  //    那些接口会替调用方构建 segPos，把待测状态修好。
  //    __pickModeState 只读 __segState()（无构建副作用）。
  __pickModeState() {
    if (!this.viewer) return { err: 'no viewer' };
    const st = this.viewer.__segState();
    return Object.assign({ mode: this.data.mode, ready: !!this.data.ready }, st);
  },
  // 只读方式量取「纯延迟构建耗时」：不预先调用 edgePointScreen（它自己会构建）。
  // 这是判断「方案A 首次卡顿 vs 方案C 预热」的唯一依据。
  // ⚠️ 必须走一条**不构建**的取点路径：这里直接用只读 __segState 前后对比计时。
  __pickModeBuildCost() {
    if (!this.viewer) return { err: 'no viewer' };
    const before = this.viewer.__segState();
    if (!before.segPosNull) return { skipped: 'already built', segCount: before.segCount };
    const t0 = Date.now();
    // 生产路径：第一次选边必然触发 ensureEdgeLines
    this.viewer.pickEdgeDetail(1, 1, { ignoreOcclusion: true });
    const pickMs = Date.now() - t0;
    const after = this.viewer.__segState();
    return { pickMs, buildMs: after.buildMs, segCountAfter: after.segCount, segPosNullAfter: after.segPosNull };
  },

  // 走**真实生产链路** pickEdgeDetail，不用任何诊断替代路径。
  // ⚠️ 调用方必须传**确实落在某条边上的**屏幕坐标：空白处点选返回 null 是正确行为，
  //    不能据此判断「选不中」。取点请用 __pickModePickAtEdge（它用只读投影，不触发构建）。
  __pickModePickAtEdge(edgeIndex, t) {
    if (!this.viewer || !this.data.ready) return { err: 'not ready' };
    const p = this.viewer.edgePointScreen(edgeIndex == null ? 0 : edgeIndex, t == null ? 0.5 : t);
    if (!p) return { err: 'edge not projectable', edgeIndex };
    return this.__pickModeTap(p[0], p[1]);
  },
  __pickModeTap(x, y) {
    if (!this.viewer || !this.data.ready) return { err: 'not ready' };
    const before = this.viewer.__segState();
    const t0 = Date.now();
    const detail = this.viewer.pickEdgeDetail(x, y, { ignoreOcclusion: this.data.ignoreOcclusion });
    const pickMs = Date.now() - t0;
    const after = this.viewer.__segState();
    return {
      mode: this.data.mode,
      segPosNullBefore: before.segPosNull,
      segCountBefore: before.segCount,
      picked: detail ? detail.edgeIndex : null,
      hitPanel: !!this.data.hasPanel,
      // 关键：点选前后 segPos 是否发生构建（若构建了，说明被测路径自己救了场）
      segPosNullAfter: after.segPosNull,
      segCountAfter: after.segCount,
      // 首次点选（含延迟构建）与后续点选分别耗时
      buildMs: after.buildMs,
      pickMs,
    };
  },
  __pickSetMode(mode) {
    if (!this.viewer) return { err: 'no viewer' };
    this.viewer.setMode(mode);
    return { ok: true, mode };
  },

  // 遮挡剔除「wrong」归因：把每个未选中目标边的采样点按**目标边自身**是否
  // 落在遮挡面之后拆开。
  //
  // 为什么必须这么拆：__pickQualityViews 把「没选中目标边」一律记成 wrong，
  // 但在遮挡剔除模式下存在一个**指标自身的盲区**：
  // 采样点是从目标边的几何上取的，若这条边本身就在实体面背后（背边），
  // 那么「剔除它、改为选中挡在它前面的那条边」正是遮挡剔除的**定义行为**，
  // 把它记成 wrong 会得出「遮挡模式退化」的错误结论。
  //
  // 判据（逐点、只看目标边自身，不依赖最终选中谁）：
  //   frontDepth       = 该屏幕点的射线首个实体面深度
  //   targetDepth      = 目标边在该点的相机距离
  //   behind           = frontDepth!=null && targetDepth > frontDepth + slop
  // 归因：
  //   behind=true  ⇒ 剔除是正确行为，wrong 属**指标误判**（不计入选边失败）
  //   behind=false ⇒ 目标边本该可选却没被选中 ⇒ 真实的**过度剔除缺陷**
  //
  // ⚠️ 这是判据不是修复：先量清楚「43.3% 里有多少是真缺陷」再决定要不要动判据。
  __pickOcclusionBlame(samplesPerEdge, edgeLimit, viewName) {
    if (!this.viewer || !this.parsed) return { err: 'no viewer' };
    const edges = (this.parsed && this.parsed.edges) || [];
    const N = Math.max(3, samplesPerEdge || 5);
    const limit = Math.min(edges.length, edgeLimit || 60);
    if (viewName) this.viewer.setView(viewName);
    const R = this.viewer.getOrbitRadius ? this.viewer.getOrbitRadius() : 100;
    const slop = Math.max(1e-4, R * 0.2);
    let exact = 0, wrongBehind = 0, wrongVisible = 0, miss = 0, noFront = 0;
    const wrongVisibleSamples = [];
    for (let i = 0; i < limit; i++) {
      for (let k = 0; k < N; k++) {
        const p = this.viewer.edgePointScreen(i, k / (N - 1));
        if (!p) continue;
        const [px, py] = p;
        const probe = this.viewer.frontSurfaceProbe(px, py);
        const front = probe ? probe.depth : null;
        // 目标边在该采样点的相机距离：用逐段最近点取「落在目标边上的那一段」
        const segs = this.viewer.__segments();
        let targetDepth = null, bd2 = null;
        const rr = this.viewer.edgeRange(i);
        if (rr && segs && segs.segPos) {
          const [start, count] = rr;
          // 复用渲染层零分配的 segNearest：逐段找屏幕上最贴近点击点的那段，
          // 但只在目标边自己的段里找，避免被别的边「代答」。
          let bestD2 = Infinity, bD = null;
          for (let q = 0; q < count; q++) {
            const r = this.viewer.__segNearestFor(px, py, start + q);
            if (!r) continue;
            if (r.d2 < bestD2) { bestD2 = r.d2; bD = r.depth; }
          }
          bd2 = bestD2; targetDepth = bD;
        }
        const behind = (front != null && targetDepth != null) ? (targetDepth > front + slop) : (front == null);
        const res = this.viewer.pickEdgeDetail(px, py, { ignoreOcclusion: false, occlusionSlop: slop });
        if (!res || res.edgeIndex < 0) { miss++; continue; }
        if (res.edgeIndex === i) { exact++; continue; }
        if (front == null) noFront++;
        if (behind) wrongBehind++;
        else { wrongVisible++; if (wrongVisibleSamples.length < 12) wrongVisibleSamples.push({ edge: i, k, px: Math.round(px), py: Math.round(py), picked: res.edgeIndex, front: front == null ? null : Math.round(front), tDepth: targetDepth == null ? null : Math.round(targetDepth), tD2: bd2 == null ? null : Math.round(bd2 * 100) / 100, winD2: Math.round(res.screenDistPx * res.screenDistPx * 100) / 100 }); }
      }
    }
    const total = exact + wrongBehind + wrongVisible + miss;
    return {
      view: viewName || 'iso', slop, total,
      exact, wrongBehind, wrongVisible, miss, noFront,
      // 真实缺陷率：目标边本可被选中却没选中
      realDefectRate: total ? wrongVisible / total : 0,
      // 剔除正确率：被剔除的确实是背边
      correctCullRate: (wrongBehind + wrongVisible) ? wrongBehind / (wrongBehind + wrongVisible) : 0,
      wrongVisibleSamples,
    };
  },

// 多视角选边质量：同一模型在若干**典型视角**下各跑一遍两种模式。
  //
  // 为什么必须多视角：用户抱怨的是「有些边根本选不中」，而默认等轴视图下
  // T1.stp 的 miss 率是 0% —— 也就是说**默认视角复现不出用户的故障**。
  // 真实使用会旋转/缩放；某些视角下模型会侧视、边会退化成「屏幕上极短的点」
  // 或「深度层次拉开」，那才是 miss 的来源。测不出来就等于没测。
  //
  // 视角选「用户真的会转到的」那几个：等轴 / 正视 / 俯视 / 侧视，
  // 外加一个**拉远 3 倍**（模拟用户缩小看全貌）。
  __pickQualityViews(samplesPerEdge, edgeLimit) {
    if (!this.viewer || !this.parsed) return { err: 'no viewer' };
    const edges = (this.parsed && this.parsed.edges) || [];
    const N = Math.max(3, samplesPerEdge || 5);
    const limit = Math.min(edges.length, edgeLimit || 80);
    const VIEWS = ['iso', 'front', 'top', 'left', 'back'];
    const ZOOMS = [1, 3];
    const rows = [];
    const origView = this.data.mode;
    for (const zoom of ZOOMS) {
      for (const v of VIEWS) {
        this.viewer.setView(v);
        if (zoom !== 1) this.viewer.zoomBy(zoom);
        const pts = [];
        for (let i = 0; i < limit; i++) {
          for (let k = 0; k < N; k++) {
            const p = this.viewer.edgePointScreen(i, k / (N - 1));
            if (p) pts.push([i, p[0], p[1]]);
          }
        }
        const acc = { thru: { e: 0, w: 0, m: 0 }, cull: { e: 0, w: 0, m: 0 } };
        for (const [i, px, py] of pts) {
          for (const mode of [{ k: 'thru', occ: true }, { k: 'cull', occ: false }]) {
            const r = this.viewer.pickEdgeDetail(px, py, { ignoreOcclusion: mode.occ });
            const a = acc[mode.k];
            if (!r || r.edgeIndex < 0) a.m++;
            else if (r.edgeIndex === i) a.e++;
            else a.w++;
          }
        }
        const t = pts.length || 1;
        rows.push({
          view: v, zoom, samples: pts.length,
          thru: { exact: acc.thru.e, wrong: acc.thru.w, miss: acc.thru.m, exactRate: acc.thru.e / t },
          cull: { exact: acc.cull.e, wrong: acc.cull.w, miss: acc.cull.m, exactRate: acc.cull.e / t },
        });
      }
    }
    // 复位视角
    this.viewer.fitView();
    this.viewer.setMode(origView || 'shaded');
    const worst = rows.reduce((a, b) => (b.thru.exactRate < a.thru.exactRate ? b : a), rows[0]);
    return { edgeLimit: limit, samples: N, rows, worst };
  },

// 定位「某个视角下遮挡模式精确率塌陷」的原因：是容差不够，还是射线本身失效。
  // 量三个东西：被剔除候选的深度差分布（相对 front）、射线是否命中、以及
  // 若把容差放大到 0.5R 是否恢复。
  __pickOcclusionDiagnose(view) {
    if (!this.viewer || !this.parsed) return { err: 'no viewer' };
    this.viewer.setView(view || 'front');
    const edges = this.parsed.edges || [];
    const limit = Math.min(edges.length, 40);
    const N = 5;
    const pts = [];
    for (let i = 0; i < limit; i++) {
      for (let k = 0; k < N; k++) {
        const p = this.viewer.edgePointScreen(i, k / (N - 1));
        if (p) pts.push([i, p[0], p[1]]);
      }
    }
    const R = this.viewer.getOrbitRadius() * 0.5;
    const run = (slop) => {
      let e = 0, w = 0, m = 0;
      for (const [i, px, py] of pts) {
        const r = this.viewer.pickEdgeDetail(px, py, { ignoreOcclusion: false, occlusionSlop: slop });
        if (!r || r.edgeIndex < 0) m++; else if (r.edgeIndex === i) e++; else w++;
      }
      return { slop, exact: e, wrong: w, miss: m, exactRate: e / Math.max(1, pts.length) };
    };
    const rows = [0.02, 0.05, 0.1, 0.2, 0.35, 0.5, 1.0].map((f) => run(Math.max(1e-4, R * f * 2)));
    // 射线命中率：遮挡判定依赖射线，若射线在某些视角打不中，front=Infinity ⇒ 全放行
    const probe = this.viewer.frontSurfaceProbe ? this.viewer.frontSurfaceProbe(pts[0][1], pts[0][2]) : null;
    this.viewer.fitView();
    return { view: view || 'front', R, samples: pts.length, rows, probe };
  },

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
