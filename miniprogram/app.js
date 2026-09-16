const log = require('./core/log');

// 当前页面 route（仅用于定位异常来源，不含路径/文件名）
function currentRoute() {
  try {
    const ps = getCurrentPages();
    return (ps && ps.length && ps[ps.length - 1].route) || '';
  } catch (e) { return ''; }
}

App({
  globalData: {
    // 运行期产生的内存告警，便于排查真机 OOM
    memoryWarnings: [],
    // pkg-step 分包就绪 Promise（首次导航到 loading 占位页后 resolve）
    _pkgStepReady: null,
    // pkg-dwg 分包就绪 Promise（同上语义；仅打开 DWG 时使用）
    _pkgDwgReady: null,
    // 聊天素材（supportedMaterials）转发文件，scene=1173
    forwardMaterial: null,
  },
  onLaunch(options) {
    this._captureForward(options);
    log.init();
    log.event('app.launch', this._launchInfo(options));
    try {
      wx.onMemoryWarning((res) => {
        this.globalData.memoryWarnings.push({
          level: res && res.level,
          at: Date.now(),
        });
        log.event('mem.warning', { level: res && res.level, t: Date.now() });
      });
    } catch (e) {
      // 老基础库无此 API，忽略
    }
  },

  onShow(options) {
    this._captureForward(options);
  },

  // 运行期未捕获异常 / 未处理的 Promise rejection（去重与截断在 log 内处理）
  onError(err) {
    const msg = (err && err.message) ? err.message : String(err == null ? 'onError' : err);
    log.event('err.global', { page: currentRoute(), msg });
  },
  onUnhandledRejection(res) {
    const r = res && res.reason;
    const msg = (r && (r.message || r.errMsg)) || String(r == null ? 'unhandledRejection' : r);
    log.event('err.global', { page: currentRoute(), msg });
  },

  _launchInfo(options) {
    const info = { build: log.LOG_BUILD, env: '', ver: '', brand: '', model: '', sys: '', scene: 0 };
    try {
      const ai = wx.getAccountInfoSync();
      const mp = ai && ai.miniProgram;
      info.env = (mp && mp.envVersion) || '';
      info.ver = (mp && mp.version) || '';
    } catch (e) {}
    try {
      const s = wx.getSystemInfoSync();
      info.brand = s.brand || '';
      info.model = s.model || '';
      info.sys = s.system || '';
    } catch (e) {}
    info.scene = (options && options.scene) || 0;
    return info;
  },

  // 聊天素材打开（scene=1173）：启动参数与 query 同级有 forwardMaterials 数组
  _captureForward(opts) {
    try {
      const arr = (opts && opts.forwardMaterials)
        || (opts && opts.query && opts.query.forwardMaterials);
      if (arr && arr.length) this.globalData.forwardMaterial = arr[0];
    } catch (e) {}
  },

  // 取出并消费一条转发文件（避免后续普通导航被旧数据误触发）
  consumeForwardMaterial() {
    const fm = this.globalData.forwardMaterial;
    this.globalData.forwardMaterial = null;
    if (fm && fm.path) return fm;
    // 兜底：直接读进入参数（App.onShow 可能未覆盖到）
    try {
      if (typeof wx.getEnterOptionsSync === 'function') {
        const e = wx.getEnterOptionsSync();
        const arr = (e && e.forwardMaterials) || (e && e.query && e.query.forwardMaterials);
        if (arr && arr.length) return arr[0];
      }
    } catch (err) {}
    return null;
  },

  // 确保 pkg-step（secondary wasm）分包已下载。
  // 受平台约束 #9：pkg-step 不进 preloadRule，改为按需下载。
  // 平台实测：只有「导航进入分包页面」才会让 Worker 内的 WXWebAssembly.instantiate
  // 读到分包 wasm —— wx.loadSubpackage 会 success 但随后仍报 load wasm failed，
  // 故这里保留导航触发；闪烁问题改为把占位页做成与查看器加载态同色同形来消除。
  // 调用方 await app.ensurePkgStep()。
  ensurePkgStep() {
    if (this.globalData._pkgStepReady) return this.globalData._pkgStepReady;
    const p = new Promise((resolve, reject) => {
      this.globalData._pkgStepResolve = resolve;
      this.globalData._pkgStepReject = reject;
      wx.navigateTo({
        url: '/pkg-step/pages/loading/index',
        fail: (e) => {
          this.globalData._pkgStepReady = null;
          reject(new Error('navigateTo pkg-step 失败：' + (e && e.errMsg)));
        },
      });
      // 真机兜底：占位页若未回调，20s 超时放行（随后的实例化会给出明确错误）
      setTimeout(() => {
        if (!this.globalData._pkgStepDone) {
          this.globalData._pkgStepDone = true;
          resolve('timeout-fallback');
        }
      }, 20000);
    });
    this.globalData._pkgStepReady = p;
    return p;
  },

  notifyPkgStepReady() {
    this.globalData._pkgStepDone = true;
    if (this.globalData._pkgStepResolve) {
      this.globalData._pkgStepResolve('ready');
      this.globalData._pkgStepResolve = null;
    }
  },

  // 确保 pkg-dwg（LibreDWG wasm）分包已下载。语义与 ensurePkgStep 完全一致：
  // 只有导航进分包页面才会让 Worker 内的 WXWebAssembly.instantiate 读到分包 wasm；
  // wx.loadSubpackage 会 success 但随后仍报 load wasm failed（pkg-step 实测）。
  // pkg-dwg 不进 preloadRule：仅在真的打开 DWG 时才下载，避免 STEP/DXF 用户白下 738KB。
  ensurePkgDwg() {
    if (this.globalData._pkgDwgReady) return this.globalData._pkgDwgReady;
    const p = new Promise((resolve, reject) => {
      this.globalData._pkgDwgResolve = resolve;
      this.globalData._pkgDwgReject = reject;
      wx.navigateTo({
        url: '/pkg-dwg/pages/loading/index',
        fail: (e) => {
          this.globalData._pkgDwgReady = null;
          reject(new Error('navigateTo pkg-dwg 失败：' + (e && e.errMsg)));
        },
      });
      // 真机兜底：占位页若未回调，20s 超时放行（随后的实例化会给出明确错误）
      setTimeout(() => {
        if (!this.globalData._pkgDwgDone) {
          this.globalData._pkgDwgDone = true;
          resolve('timeout-fallback');
        }
      }, 20000);
    });
    this.globalData._pkgDwgReady = p;
    return p;
  },

  notifyPkgDwgReady() {
    this.globalData._pkgDwgDone = true;
    if (this.globalData._pkgDwgResolve) {
      this.globalData._pkgDwgResolve('ready');
      this.globalData._pkgDwgResolve = null;
    }
  },
});
