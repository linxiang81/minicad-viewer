// viewer — 3D 查看器：canvas + 工具栏 + 测量面板 + 信息面板 + Worker 桥 + 生命周期释放
const { createViewer } = require('../../render/viewer-render');
const { createBridge } = require('../../core/worker-bridge');
const { createReadyBridge } = require('../../core/bridge-factory');
const { createDwgBridge } = require('../../core/dwg-bridge');
const { createProbeSelector, PICK_TOLERANCE } = require('../../core/probe-select');
const { loadModel, normalizeResult } = require('../../core/model');
const { classify, unsupportedFormat } = require('../../core/errors');
const { detectFormat, saveToUserData, readStepText } = require('../../core/file-intake');
const { createDiag, markRunStart, markRunEnd, readUnfinishedRun, persistTrail, readTrail, stampDiag } = require('../../core/diag');
const experiments = require('../../core/experiments');
const pickDiagnostics = require('../../core/pick-diagnostics');
const history = require('../../core/history');
const guide = require('../../core/guide');
const log = require('../../core/log');
const feedback = require('../../core/feedback');
const debug = require('../../core/debug');

// 聊天素材（supportedMaterials）的 MimeType → 内部格式
const MIME_FMT = { 'application/step': 'step', 'application/dxf': 'dxf' };
// 诊断构建标记：回传证据里据此判断当前跑的代码版本（护栏覆盖范围等）
const DIAG_BUILD = experiments.DIAG_BUILD;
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
  bezier: '贝塞尔曲面', bspline: 'B 样条曲面',
  // 网格（STL/GLTF）的面是共面三角形聚合出来的**平面片** ⇒ 显示「平面」；
  // triangle 只用于「命中三角形但没落到任何面片」的兜底（拾取层的伪面）
  triangle: '三角面',
  other: '其它',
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
    viewDir: 'iso',
    // 3D 投影方式：'perspective' 透视（默认）| 'orthographic' 平行
    // DXF（2D）没有这个概念，工具栏按钮对 DXF 隐藏
    projection: 'perspective',
    measureMode: false, measureKind: 'edge',
    // 选边默认「遮挡剔除」（被表面挡住的边不可选，贴合肉眼所见）；工具栏「穿透」开关
    // 可切回纯屏幕距离裁决。恒穿透时期的归因留档见 tools/probe-ambiguity.cjs
    ignoreOcclusion: false,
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
    // 探选（按住不动 → 实时扫选边/面）：手指位置的环形进度指示。
    // probeProgress：0..1 随 600ms 走满；就绪后固定为 1（环常亮）。
    probeActive: false, probeX: 0, probeY: 0, probeProgress: 0, probeReady: false,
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
    // ── 探选状态 ──
    // 状态机在 core/probe-select.js（纯逻辑）；页面层只做宿主：
    // 定时器驱动 tick、帧内拾取、环形进度 UI、选中提交。
    this.probe = createProbeSelector({
      onStateChange: (s) => this._onProbeState(s),
      onArmProgress: (p) => this._onProbeProgress(p),
    });
    this.probeArmTimer = null;        // 60ms 间隔驱动 tick
    this._lastProbePickX = null;       // 同位置缓存（避免重复拾取）
    this._lastProbePickY = null;
    // 探选期「最后一次命中」的回落缓存：抬手位置没命中时用它
    // （滑过某条边后滑到空白处松手，仍应选那条边）。
    this._probeLastEdge = -1;
    this._probeLastFace = null;
    // 进入探选**前**就已选中的那个（边 A）。它是「统一保留最近一次的
    // 候选/选择」的初值：进探选后若一个候选都没扫到，退回它，而不是清空。
    this._probeKeepEdge = -1;
    this._probeKeepFace = null;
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
    // 探选：定时器 + 帧拾取钩子必须一起撤掉
    // （帧拾取 handler 里会 setData/写候选，页面没了还调就是往销毁的页面打数据）
    this._stopProbeTimer();
    if (this.probe) this.probe.abort();
    if (this.viewer && this.viewer.setProbePickHandler) this.viewer.setProbePickHandler(null);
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
        this.setProgress('初始化 3D 内核…', 5);
        if (p.format === 'step' || p.format === 'brep') {
          const tInit = Date.now();
          try {
            this.bridge = await createReadyBridge({
              app: this.app,
              make: () => {
                const b = createBridge();
                this.bridge = b;
                b.onProgress((m) => { if (alive()) this.onWorkerProgress(m); });
                b.onDiag((d) => { this.lastWorkerDiag = d; });
                return b;
              },
              kill: (b) => { try { b.dispose(); } catch (_) {} },
              isAlive: () => alive(),
            });
          } catch (e) {
            if (e.cancelled) { stg.end('cancelled'); return; }
            this.lastStage = 'init-retry';
            log.event('pkg.fail', {
              loadId: this.loadId, mode: 'nav', err: (e && e.message) || String(e),
            });
            this.setProgress('准备解析组件…', 8);
            throw e;
          }
          initMs = Date.now() - tInit;
        } else {
          this.bridge = createBridge();
          this.bridge.onProgress((m) => { if (alive()) this.onWorkerProgress(m); });
          this.bridge.onDiag((d) => { this.lastWorkerDiag = d; });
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
      this._onLoadSuccess({ p, tLoad, initMs, wireKind, stg });
    } catch (e) {
      this._onLoadError(e, alive, stg);
    }
  },

  _onLoadSuccess(data) {
    const { p, tLoad, initMs, wireKind, stg } = data;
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
      this.setData({ liteMode: true, measureKind: 'distance' });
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
    // 默认进入「测量-选边」：需要**确实有边几何**才有意义。
    // OCCT 的边来自 OCCT 采样；STL/GLTF 的边是从三角网格派生的（core/model.js），
    // 同样能选。lite 档没有边几何（入口整体隐藏）；DXF 的点击拾取不依赖 measureMode。
    const hasEdges = !!(this.parsed && this.parsed.edges && this.parsed.edges.length);
    if (this.data.modelKind !== 'dxf' && !this.data.liteMode && hasEdges) {
      this.applyMeasureKind('edge');
      log.event('measure.autoOn', { loadId: this.loadId, fmt: p.format });
    }
    this.setData({
      loading: false, ready: true, percent: 100,
      triangleCount: tri,
      edgeCount: edges,
      positionCount: ms.positionCount || 0,
      faceCount: faces,
    });
    // 注册探选的帧内拾取处理：渲染层每帧最多调一次（帧节流）。
    this._registerProbePickHandler();
    stg.end('ok');
    markRunEnd();
  },

  // 探选的帧内拾取：渲染层每帧最多调一次，这里做「同位置缓存 + 落候选高亮」。
  // 抬手时的最终拾取**不走这里**（见 onTouchEnd → _commitProbePick），
  // 因为高亮允许滞后一两帧，但选中的必须精确。
  //
  // 这里还负责记下「滑动过程中最后一次命中的完整结果」（含拾取点），
  // 供抬手时回落使用：滑过某条边后滑到空白处松手，仍应选中那条边。
  _registerProbePickHandler() {
    if (!this.viewer || !this.viewer.setProbePickHandler) return;
    this.viewer.setProbePickHandler((job) => {
      if (!this.viewer || !this.data.ready) return;
      if (job.x === this._lastProbePickX && job.y === this._lastProbePickY) return;
      this._lastProbePickX = job.x; this._lastProbePickY = job.y;
      if (job.kind === 'edge') {
        const idx = this.viewer.pickEdgeAt(job.x, job.y, {
          ignoreOcclusion: this.data.ignoreOcclusion, tolerance: PICK_TOLERANCE,
        });
        // ⚠️ 未命中时**不清候选高亮**：滑到空白处不代表「取消选中」，
        //    抬手仍会回落到最后命中的那条（见 _commitProbePick）。
        //    若这里把候选清掉，画面上那条淡红边会消失，而抬手却又选中它
        //    ⇒ 画面与最终结果对不上，用户以为没选中。
        //    候选只在抬手（clearCandidate）时才清。
        if (idx >= 0) {
          this.viewer.setCandidateEdge(idx);
          this._probeLastEdge = idx;
        }
      } else {
        const r = this.viewer.pickFaceAt(job.x, job.y);
        if (r && r.faceIndex >= 0) {
          this.viewer.setCandidateFace(r.faceIndex);
          this._probeLastFace = r;
        }
        // 同上：未命中时保持上一次的面候选
      }
    });
  },

  _onLoadError(err, alive, stg) {
    const e = err;
    const p = this.params;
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
    // 探选：定时器与状态机也要在此收尾（cleanup 可能在 onUnload 之外被调用）
    this._stopProbeTimer();
    if (this.probe) this.probe.reset();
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
    // 双指出现 ⇒ 取消单指预备态（双指永远是缩放/平移）
    if (ts.length >= 2) { this._stopProbeTimer(); this.probe.abort(); this._hideProbeRing(); return; }
    // 单指且探选适用 ⇒ 进入预备态（按住不动 600ms 后就绪）
    if (ts.length === 1 && this._probeEnabled()) {
      this.probe.begin(ts[0].x, ts[0].y, Date.now());
      // 新手势 ⇒ 两份缓存重置：
      //   _probeLast*  = 本次手势**尚未**扫到的候选（滑动命中后才填）
      //   _probeKeep*  = 进入探选**前**就已选中的那个（边 A），作为初值
      //
      // 语义：**统一保留最近一次的候选/选择**。
      //   - 之前选中了边 A，现在进探选但没扫到任何边 ⇒ 仍是边 A（不是清空）；
      //   - 扫到了新的边 B ⇒ 变成边 B。
      // ⚠️ 必须在 _onProbeState 的 clearPanel() 之前取：那里会清掉 this.raw。
      this._probeLastEdge = -1;
      this._probeLastFace = null;
      this._probeKeepEdge = -1;
      this._probeKeepFace = null;
      if (this.raw && this.raw.edge && this.raw.edge.idx != null) {
        this._probeKeepEdge = this.raw.edge.idx;
      } else if (this.raw && this.raw.face) {
        this._probeKeepFace = this.raw.face;
      }
      // 兜底：raw 已被清过但画面上还有选中高亮（渲染层是唯一权威）
      if (this._probeKeepEdge < 0 && this.viewer && this.viewer.selectedEdge >= 0) {
        this._probeKeepEdge = this.viewer.selectedEdge;
      }
      this._lastProbePickX = null; this._lastProbePickY = null;
      this._startProbeTimer();
      // 不立刻点亮环：等半程（HOLD_MS/2 ≈ 300ms）仍不动才显示，让「一触即拖」
      // 的旋转手势完全不闪环。环的点亮交给 _onProbeProgress 在 p≥0.5 时驱动；
      // 这里只先把锚点位置备好，环出现时落在按下点。
      this.setData({ probeActive: false, probeX: ts[0].x, probeY: ts[0].y, probeProgress: 0, probeReady: false });
    } else {
      this.probe.abort();
    }
  },
  onTouchMove(e) {
    const ts = this.relTouches(e);
    if (this.probe.isProbing()) {
      // 探选态：移动**不**转发给 viewer（否则会旋转视角）。
      // 只更新候选：位移超阈值时提交一次帧内拾取任务。
      const r = this.probe.move(ts[0] ? ts[0].x : 0, ts[0] ? ts[0].y : 0, Date.now());
      if (r === 'probing-dirty') {
        this.setData({ probeX: ts[0] ? ts[0].x : 0, probeY: ts[0] ? ts[0].y : 0 });
        this.viewer && this.viewer.requestProbePick({
          x: ts[0] ? ts[0].x : 0, y: ts[0] ? ts[0].y : 0, kind: this.data.measureKind,
        });
      }
      return;
    }
    // 预备态：转发给 viewer（想旋转的人立刻能转），probe.move 会在移动
    // 超抖动预算时自行放弃预备态。
    this.viewer && this.viewer.touchMove(ts);
    if (this.probe.isArming()) {
      const t0 = this.touchStart;
      if (t0) this.probe.move(ts[0] ? ts[0].x : t0.x, ts[0] ? ts[0].y : t0.y, Date.now());
      if (!this.probe.isArming()) this._hideProbeRing();
    }
  },
  onTouchEnd(e) {
    const ts = this.relTouches(e);
    const wasProbing = this.probe.isProbing();
    const wasArming = this.probe.isArming();
    // 抬手位置（用 changedTouches，ts 此时通常已空）
    const ct = e.changedTouches && e.changedTouches[0];
    const ex = ct ? ct.clientX - this.rect.left : (ts[0] ? ts[0].x : 0);
    const ey = ct ? ct.clientY - this.rect.top : (ts[0] ? ts[0].y : 0);
    this.viewer && this.viewer.touchEnd(ts);

    if (wasProbing) {
      // 探选态抬手：优先**维持滑动过程中最后命中的那条**（候选），
      // 抬手位置本身没命中（滑到空白处松手）时也保留它 —— 这才是
      // 「扫选」的语义：手指扫过哪条，就选中哪条。
      // 抬手位置恰好命中时，用抬手位置（更精确，指哪选哪）。
      this._stopProbeTimer();
      this.probe.reset();
      this._hideProbeRing();
      // ⚠️ 顺序要紧：**先读候选，再清候选**。反了会永远读到 -1。
      const cand = this.viewer && this.viewer.getCandidate
        ? this.viewer.getCandidate() : { edgeIndex: -1, faceIndex: -1 };
      // 页面层的回落缓存更完整（含面拾取点），优先用它；
      // 渲染层的候选索引作为兜底（两者通常一致）。
      // ⚠️ 区分两种来源：
      //    edgeIndex/face = 本次手势**滑动中扫到**的候选；
      //    keepEdge/keepFace = 进入探选**前**就已选中的（初值，边 A）。
      //    抬手时先用滑动中的候选，没有才用初值 ⇒ 「统一保留最近一次」。
      const fallback = {
        edgeIndex: this._probeLastEdge >= 0 ? this._probeLastEdge : cand.edgeIndex,
        faceIndex: this._probeLastFace && this._probeLastFace.faceIndex >= 0
          ? this._probeLastFace.faceIndex : cand.faceIndex,
        face: this._probeLastFace || null,
        keepEdge: this._probeKeepEdge,
        keepFace: this._probeKeepFace,
      };
      this.viewer && this.viewer.clearCandidate();
      this._lastProbePickX = null; this._lastProbePickY = null;
      this._commitProbePick(ex, ey, fallback);
      this.touchStart = null;
      return;
    }
    if (wasArming) {
      // 600ms 未到就抬手 ⇒ 交回既有单击规则（moved<10 && dt<300 才是单击）
      this._stopProbeTimer();
      this.probe.reset();
      this._hideProbeRing();
    }

    if (this.touchStart && ts.length === 0 && ct) {
      const moved = Math.hypot(ex - this.touchStart.x, ey - this.touchStart.y);
      const dt = Date.now() - this.touchStart.t;
      if (moved < 10 && dt < 300) this.handleTap(this.touchStart.x, this.touchStart.y);
    }
    this.touchStart = null;
  },

  // ── 探选：适用性 / 定时器 / UI ──
  // 只有「测量：选边 / 选面」档才启用探选：
  //   - 测距档不启用：测距的语义是点两个固定位置，与「持续扫过候选」冲突，
  //     且测距的单击本身要采点，混在一起会采错点。
  //   - 非测量档不启用：纯浏览时用户几乎不点选，隐式触发只会让「想旋转的人」
  //     莫名其妙进入探选态。
  //   - lite 档没有边/面几何；DXF 是 2D 图元（无边/面概念）⇒ 都不启用。
  _probeEnabled() {
    if (!this.viewer || !this.data.ready) return false;
    if (this.data.modelKind === 'dxf') return false;
    if (this.data.liteMode) return false;
    if (!this.data.measureMode) return false;
    const kind = this.data.measureKind;
    if (kind !== 'edge' && kind !== 'face') return false;
    const hasEdges = !!(this.parsed && this.parsed.edges && this.parsed.edges.length);
    const hasFaces = !!(this.parsed && this.parsed.faces && this.parsed.faces.length);
    return kind === 'edge' ? hasEdges : hasFaces;
  },
  _startProbeTimer() {
    this._stopProbeTimer();
    // 60ms 间隔：足够让进度环看起来连续，又不至于每秒 setData 16 次以上
    this.probeArmTimer = setInterval(() => {
      const r = this.probe.tick(Date.now());
      if (r.state === 'probing') this._stopProbeTimer();
    }, 60);
  },
  _stopProbeTimer() {
    if (this.probeArmTimer) { clearInterval(this.probeArmTimer); this.probeArmTimer = null; }
  },
  _onProbeState(s) {
    if (s === 'arming') {
      // 预备态（手指已按下，还没到 600ms）：此处**故意不做任何清理**。
      // 为什么不在这时隐藏上一次选择的信息框：预备态抬手仍走**单击**规则，
      // 而单击会重新弹面板 —— 若在按下就 clearPanel()，每次单击都会
      // 「面板先消失再出现」，视觉上闪一下。等 600ms 真正就绪再隐藏。
      return;
    }
    if (s === 'probing') {
      // 就绪：环常亮，并把手指锚点对齐到当前位置 —— 探选期我们不把 touchMove
      // 转发给 viewer，lastTouches 会停在按下时刻，下次拖动会猛跳一下。
      this._stopProbeTimer();
      this.setData({ probeProgress: 1, probeReady: true });
      const ts = this.touchStart ? [this.touchStart] : null;
      this.viewer && this.viewer.resetTouchAnchor(ts);
      // 进入探选（就绪）⇒ 隐藏上一次选择的信息框。
      // 为什么：探选的目的就是「换一条选」，旧信息框讲的是上一个对象，
      // 留在屏幕上会让人误以为当前探到的就是它。
      //
      // ⚠️ 为什么放在 probing 而不是 arming（按下的那一刻）：
      //    arming 阶段抬手仍走**单击**规则，而单击会重新弹面板 ——
      //    若在 arming 就 clearPanel()，每次单击都会「面板先消失再出现」，
      //    视觉上闪一下。等 600ms 真正就绪才隐藏，单击完全不受影响。
      // ⚠️ 只关面板，**不动画面上的选中高亮** —— 高亮是「已选中的东西」，
      //    抬手时才决定去留（未命中会清掉，见 _commitProbePick）。
      this.clearPanel();
      // 就绪瞬间**立刻**做一次探选（不等手指移动）。
      this._requestInitialProbePick();
    }
  },

  // 就绪瞬间立刻做一次探选。
  //
  // 为什么必须立刻做：
  //   探选的语义是「手指按住的位置就是当前候选」。若只在 touchmove 位移
  //   累计超 4px（PICK_STEP）时才触发拾取，那么「按住不动」这个最自然的
  //   操作在就绪后**什么都不发生**：
  //     ① 屏幕上没有候选高亮（用户不知道按住之后到底选中了什么）；
  //     ② 抬手时 _probeLastEdge/_probeLastFace 仍是空的 ⇒ 回落链里没有
  //        「最近命中的候选」，只能退到「进入探选前已选中的那条」。
  //   ⇒ 用户必须先挪一下手才选得中（真机反馈）。
  //
  // 走渲染层的 requestProbePick（而不是直接拾取）：
  //   帧节流（每帧至多一次）与「只算不落」的候选高亮逻辑都在渲染层那条
  //   路径上，走同一条 ⇒ 初始候选与滑动中的候选口径完全一致。
  _requestInitialProbePick() {
    if (!this.viewer || !this.data.ready) return;
    if (!this.viewer.requestProbePick) return;
    // 用状态机记下的**当前**手指位置（预备期也在更新），不是按下点。
    const p = this.probe.getLastPoint();
    const x = p.x, y = p.y;
    // 环要跟着「实际探选的位置」走，否则环在按下点、候选在手指处，二者对不上。
    this.setData({ probeX: x, probeY: y });
    this.viewer.requestProbePick({ x, y, kind: this.data.measureKind });
  },
  _onProbeProgress(p) {
    // 半程前不点亮环：手指不动达 HOLD_MS/2（≈300ms，即归一化进度 p=0.5）才显示，
    // 使「按下即拖」的旋转手势完全不闪环 —— 移动超抖动预算时状态机会自行放弃
    // 预备态（idle），此时环若还没点亮就永远不亮。半程后进度从 0.5 起填至 1.0
    // （就绪）：环一出现即半满，传达「快就绪了」，不必从空圈重头走。
    if (p < 0.5) return;
    // 只更新进度字段：整页 setData 会把 canvas 之外的都重算，代价高
    this.setData({ probeActive: true, probeProgress: p });
  },
  _hideProbeRing() {
    this.setData({ probeActive: false, probeProgress: 0, probeReady: false });
  },
  // 探选抬手的最终提交。
  //
  // 语义：**统一保留最近一次的候选/选择**。
  //   1) 抬手位置能命中 → 选它（指哪选哪，最精确）；
  //   2) 抬手位置没命中，但滑动过程中命中过 → 维持最后命中的那条；
  //   3) 全程没命中过 → **维持进入探选前就已选中的那条**（边 A）
  //      —— 不是清空！用户「进入探选又放弃」不该把原来的选择弄丢。
  //   4) 进入探选前也没有任何选中 → 清空（与单击未命中一致）。
  //
  // ⚠️ 拾取用「只算不落」的 pickEdgeAt/pickFaceAt（探选期的候选高亮不能
  //    覆盖已选中的样式），**但命中后必须显式落选中高亮** ——
  //    否则面板弹出来了、画面上却没有那条红边。
  _commitProbePick(x, y, cand) {
    if (!this.viewer || !this.data.ready) return;
    const kind = this.data.measureKind;
    const c = cand || { edgeIndex: -1, faceIndex: -1, face: null, keepEdge: -1, keepFace: null };
    if (kind === 'edge') {
      let idx = this.viewer.pickEdgeAt(x, y, {
        ignoreOcclusion: this.data.ignoreOcclusion, tolerance: PICK_TOLERANCE,
      });
      // 抬手位置没命中 ⇒ 回落到「最近一次的候选」（滑动中命中的，
      // 或进入探选前就已选中的边 A）
      if (idx < 0) idx = c.edgeIndex >= 0 ? c.edgeIndex : c.keepEdge;
      if (idx < 0) {
        // 连初值都没有 ⇒ 真的什么都没选 ⇒ 清空
        this.viewer.setHighlightEdge(-1);
        this.viewer.clearPickFace();
        this.clearPanel();
        return;
      }
      const edge = this.parsed && this.parsed.edges ? this.parsed.edges[idx] : null;
      if (!edge) {
        this.viewer.setHighlightEdge(-1);
        this.viewer.clearPickFace();
        this.clearPanel();
        return;
      }
      this.viewer.setHighlightEdge(idx);
      this.viewer.clearPickFace();
      this.clearPanel();
      this.raw.edge = { edge, idx };
      this.refreshMeasurement();
    } else {
      let r = this.viewer.pickFaceAt(x, y);
      // 抬手位置没命中 ⇒ 回落到「最近一次的候选」
      if (!r && c.face) {
        r = c.face;   // 完整结果（含拾取点），直接复用
      } else if (!r && c.faceIndex >= 0) {
        const f = this.parsed && this.parsed.faces ? this.parsed.faces[c.faceIndex] : null;
        if (f) {
          r = {
            faceIndex: f.index != null ? f.index : c.faceIndex,
            point: null,
            distance: null,
            face: f,
          };
        }
      }
      // 也没有候选 ⇒ 回落到进入探选前就已选中的面（keepFace）
      if (!r && c.keepFace) r = c.keepFace;
      if (!r) {
        this.viewer.clearPickFace();
        this.viewer.setHighlightEdge(-1);
        this.clearPanel();
        return;
      }
      // 伪面（STL/glTF 无 OCCT 面）没有可高亮的面片：只清边高亮
      if (r.faceIndex >= 0) this.viewer.setHighlightFace(r.faceIndex);
      else this.viewer.clearPickFace();
      this.viewer.setHighlightEdge(-1);
      this.clearPanel();
      this.raw.face = r;
      this.refreshMeasurement();
    }
  },

  handleTap(x, y) {
    if (!this.viewer || !this.data.ready) return;
    // 记录最近一次有效触点：穿透/遮挡切换后按它重投，让选中状态立即跟随新模式
    this._lastTap = [x, y];
    if (this.data.modelKind === 'dxf') return this.tapLine(x, y);
    if (!this.data.measureMode) return;
    const kind = this.data.measureKind;
    // 入口按「有没有边/面」判定，而不是 modelKind：STL/GLTF 的边与面是从网格派生的，
    // 同样有边可选、可选面。
    const hasEdges = !!(this.parsed && this.parsed.edges && this.parsed.edges.length);
    const hasFaces = !!(this.parsed && this.parsed.faces && this.parsed.faces.length);
    if (kind === 'edge' && hasEdges) return this.tapEdge(x, y);
    if (kind === 'face' && hasFaces) return this.tapFace(x, y);
    if (kind === 'distance') return this.tapDistance(x, y);
  },

  // DXF：点击图元显示类型/图层/长度
  tapLine(x, y) {
    const idx = this.viewer.pickEdge(x, y);
    if (idx < 0) { this.clearPanel(); return; }
    const ent = this.parsed.entities[idx];
    if (!ent) { this.clearPanel(); return; }
    this.clearPanel();
    this.raw.line = ent;
    this.refreshMeasurement();
  },

  tapEdge(x, y) {
    // lite 档没有边几何（edges 阶段被跳过）：入口已隐藏，这里再挡一次，
    // 避免残留 UI 变成「点了没反应」的按钮
    if (this.data.liteMode) { this.clearPanel(); return; }
    const idx = this.viewer.pickEdge(x, y, { ignoreOcclusion: this.data.ignoreOcclusion });
    if (idx < 0) { this.clearPanel(); return; }
    const edge = this.parsed.edges[idx];
    if (!edge) { this.clearPanel(); return; }
    this.clearPanel();
    this.raw.edge = { edge, idx };
    this.refreshMeasurement();
  },

  tapFace(x, y) {
    // lite 档没有面表（faces 阶段被跳过）→ 无面积/类型可展示。
    // 测距仍可用：pickFace 在无面表时退化为「只取命中点」的伪面。
    if (this.data.liteMode) { this.clearPanel(); return; }
    const r = this.viewer.pickFace(x, y);
    if (!r) { this.clearPanel(); return; }
    this.clearPanel();
    this.raw.face = r;
    this.refreshMeasurement();
  },

  tapDistance(x, y) {
    const r = this.viewer.pickFace(x, y);
    if (!r) return;
    if (this.measurePts.length >= 2) this.measurePts = [];
    this.measurePts.push(r.point);
    this.viewer.setMeasurePoints(this.measurePts);
    this.clearPanel();
    if (this.measurePts.length === 2) {
      const a = this.measurePts[0], b = this.measurePts[1];
      const d = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
      this.raw.distance = { d, a, b };
    } else {
      this.raw.distance = { a: this.measurePts[0] };
    }
    this.refreshMeasurement();
  },

  clearPanel() {
    this.raw.edge = this.raw.face = this.raw.distance = this.raw.line = null;
    this.refreshMeasurement();
  },

  refreshMeasurement() {
    const u = this.data.unit;
    const d = { edgeInfo: null, faceInfo: null, distanceInfo: null, lineInfo: null, hasPanel: false };
    if (this.raw.edge) {
      const { edge, idx } = this.raw.edge;
      d.edgeInfo = {
        name: edge.name || '',
        indexText: '边 #' + ((edge.index != null ? edge.index : idx) + 1),
        type: EDGE_TYPE_ZH[edge.type] || edge.type || '其它',
        lengthText: fmtLen(edge.length, u),
        v0Text: fmtVec3(edge.vertices && edge.vertices[0], u),
        v1Text: fmtVec3(edge.vertices && edge.vertices[1], u),
        closedText: edge.closed ? '是' : '否',
      };
    }
    if (this.raw.face) {
      const { face, point } = this.raw.face;
      d.faceInfo = {
        name: face.name || '',
        indexText: '面 #' + ((face.index != null ? face.index : 0) + 1),
        typeText: SURFACE_TYPE_ZH[face.surfaceType] || face.surfaceType || '其它',
        areaText: fmtArea(face.area, u),
        hitText: fmtVec3(point, u),
        triCount: face.triCount / 3,
      };
    }
    if (this.raw.distance) {
      const { d: dist, a, b } = this.raw.distance;
      d.distanceInfo = {
        distText: b ? fmtLen(dist, u) : '请选择第二个点',
        aText: fmtVec3(a, u), bText: b ? fmtVec3(b, u) : '—',
      };
    }
    if (this.raw.line) {
      const ent = this.raw.line;
      d.lineInfo = {
        type: ent.type, layer: ent.layer || '0',
        lengthText: fmtLen(ent.length, u), closedText: ent.closed ? '是' : '否',
      };
    }
    d.hasPanel = !!(d.edgeInfo || d.faceInfo || d.distanceInfo || d.lineInfo);
    this.setData(d);
  },

  // ── 工具栏 ──
  toggleSide(e) {
    const which = e.currentTarget.dataset.which;
    this.setData({ [which]: !this.data[which] });
  },
  cycleMode() {
    const order = ['shaded', 'wireframe', 'mixed', 'transparent'];
    const mode = order[(order.indexOf(this.data.mode) + 1) % order.length];
    this.viewer && this.viewer.setMode(mode);
    this.setData({ mode });
  },
  // 视图循环：等轴 → 前视 → 左视 → 后视 → 右视 → 上视 → 下视 → 回到等轴。
  // 顺序即按钮文案顺序，用户按着按钮数就能数出还有几个视图；
  // 按钮文案统一两字（等轴/前视/左视/后视/右视/上视/下视），按钮等宽、一眼扫过就知道当前是哪个视图。
  // 'iso' 放在首位，初始 viewDir 也是 'iso'，所以第一次点击进入前视。
  cycleView() {
    const order = ['iso', 'front', 'left', 'back', 'right', 'top', 'bottom'];
    const v = order[(order.indexOf(this.data.viewDir) + 1) % order.length];
    this.setData({ viewDir: v });
    this.viewer && this.viewer.setView(v);
  },
  fitView() { this.viewer && this.viewer.fitView(); },
  chooseMeasureKind(e) { this.applyMeasureKind(e.currentTarget.dataset.kind); },
  applyMeasureKind(kind) {
    if (kind !== 'edge') this.hideEdgeTip();
    // 切换测量档 ⇒ 探选对象（边↔面）变了，本次探选必须中止，
    // 且残留的候选高亮要清掉（否则旧候选会一直挂在屏幕上）。
    this._stopProbeTimer();
    if (this.probe) this.probe.reset();
    if (this.viewer && this.viewer.clearCandidate) this.viewer.clearCandidate();
    this._probeLastEdge = -1;
    this._probeLastFace = null;
    this._probeKeepEdge = -1;
    this._probeKeepFace = null;
    this._hideProbeRing();
    this.viewer && (this.viewer.clearPick(), this.viewer.clearPickFace(), this.viewer.clearMeasure());
    this.measurePts = [];
    this.clearPanel();
    this.setData({ measureMode: true, measureKind: kind });
    if (kind === 'edge') this.showEdgeTip();
  },
  cycleMeasure() {
    // 可选项按「有没有边/面」决定，而不是 modelKind：STL/GLTF 的边与面是从网格派生的，
    // 也能选边/选面。lite 档没有边/面几何，只能测距。
    const hasEdges = !!(this.parsed && this.parsed.edges && this.parsed.edges.length);
    const hasFaces = !!(this.parsed && this.parsed.faces && this.parsed.faces.length);
    if (this.data.liteMode || (!hasEdges && !hasFaces)) {
      // measureKind 可为 'distance' 而 measureMode 仍 false（初始态）：仅查 kind 会漏首次启用
      if (!this.data.measureMode || this.data.measureKind !== 'distance') this.applyMeasureKind('distance');
      return;
    }
    const order = ['edge', 'face', 'distance'].filter((k) => (k === 'edge' ? hasEdges : k === 'face' ? hasFaces : true));
    this.applyMeasureKind(order[(order.indexOf(this.data.measureKind) + 1) % order.length]);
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

  // 按最近一次触点重投选中状态（切换模式类操作之后调用）。
  // 为什么需要：切穿透/遮挡、切投影后，画面内容变了，
  // 旧的高亮/选中已经对不上新的画面 ⇒ 按最近触点重投一次，选中状态立即跟随。
  // 抽出成独立方法：两处调用点写同一行字面量会让「删掉其中一处」的退化
  // 打到错误的位置（mutation M10 的锚点会命中先出现的那行）⇒ 守护失声。
  repickLastTap() {
    if (this.data.edgeInfo && this._lastTap) this.tapEdge(this._lastTap[0], this._lastTap[1]);
  },

  // 透视 / 平行（正交）投影切换：DXF（2D）无此概念 ⇒ 直接忽略。
  // 切换后重投选中状态：投影变了，屏幕上的边位置也变了。
  toggleProjection() {
    if (this.data.modelKind === 'dxf') return;
    const p = this.data.projection === 'perspective' ? 'orthographic' : 'perspective';
    this.setData({ projection: p });
    this.viewer && this.viewer.setProjection(p);
    this.repickLastTap();
  },

  // 穿透/遮挡切换：只影响选边（tapEdge 显式传参；选面走 Raycaster 最近命中天然非穿透）。
  // 切换后按最近一次触点重投 —— 被挡的选中边在遮挡模式下应立即失效，
  // 背面的边在穿透模式下则会被重新选中。edgeInfo 非 null 已蕴含「测量模式 + 选边 + 非 lite」，
  // 无需再设门槛；没选过边时只切换，不凭空触发拾取。
  toggleOcclusion() {
    const v = !this.data.ignoreOcclusion;
    this.setData({ ignoreOcclusion: v });
    this.repickLastTap();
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
    this.refreshMeasurement();
    if (this.raw.model && this.data.modelInfo) {
      this.setData({ modelInfo: this.buildModelInfoTexts(this.raw.model.ms, this.raw.model.bbox, u) });
    }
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
      // 超大网格降级提示：面数超过阈值时只派生特征棱，线框会明显稀疏 ——
      // 说出来，免得用户以为「模型缺边」。
      topoNote: (this.parsed && this.parsed.topologyStats && this.parsed.topologyStats.degraded)
        ? '超大模型已切换为特征棱模式（仅显示棱线）' : '',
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

  // 创建桥并完成初始化：三级兜底已收编到 core/bridge-factory.js（与 startLoad 同源）
  async _createReadyBridge() {
    return createReadyBridge({
      app: this.app,
      make: () => createBridge(),
      kill: (b) => { try { b.close({ force: true }); } catch (_) {} },
      onCreate: (b) => { (this._diagBridges = this._diagBridges || []).push(b); },
    });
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
      const report = await this.__diag('__runExperiment', 'DIAG', 1);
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

  // 唯一自动化诊断入口：具体逻辑由模块执行，页面保留状态及生命周期。
  __diag(name, ...args) {
    const method = experiments[name] || pickDiagnostics[name];
    if (typeof method !== 'function') throw new Error('未知诊断方法: ' + name);
    return method(this, ...args);
  },
});
