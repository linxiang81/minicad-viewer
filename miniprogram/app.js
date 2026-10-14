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
    // 「本次启动」的进入参数是否已被 consumeForwardMaterial 兜底扫描过（只允许一次，
    // 否则 getEnterOptionsSync 的同一份数据会被反复交出去 → viewer 无限重定向）
    _enterScanned: false,
    // 诊断夹具（plan-IOS B7）：最近一次成功解析结果（与页面同一引用）
    __diagParsed: null,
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
        // 立即持久化 + 主动回收（告警到达时通常正有一条长任务在 Worker 里跑）
        try { require('./core/mem-guard').handleMemoryWarning(res); } catch (e) {}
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
  //
  // 两条来源必须分开对待，闸只拦其中一条：
  //   · globalData.forwardMaterial —— **事件驱动**。每次 App.onShow 从聊天打开一个
  //     新文件都会写入一条新记录，那是新的打开意图，必须照常交付。
  //   · wx.getEnterOptionsSync() —— **静态**。它全程返回「同一份」本次启动的进入参数，
  //     反复重读只会把同一个文件一遍遍交出去。
  // 后者被反复消费的后果（真实用户报告，Android 聊天素材打开）：
  // 同一文件每次都触发 viewer.onShow 的「又来一个聊天文件」→ 无限 wx.redirectTo →
  // 页面被持续重建 = 空白页；原生 ⋯ 弹层刚生成即被销毁 = 菜单点不开、弹窗突现又缩回；
  // 每次重建都把页面栈弹回入口 = 回不到首页。
  //
  // ⇒ 进入参数兜底**只补一次**（_enterScanned）；交付 globalData 那条时顺带置位
  // （两者本就是同一份启动参数），此后兜底永不再补。
  consumeForwardMaterial() {
    const fm = this.globalData.forwardMaterial;
    this.globalData.forwardMaterial = null;
    if (fm && fm.path) {
      this.globalData._enterScanned = true; // 同一份启动参数，兜底不得再补
      return fm;
    }
    // 兜底：直接读进入参数（App.onShow 可能未覆盖到）。全局只扫一次。
    if (this.globalData._enterScanned) return null;
    this.globalData._enterScanned = true;
    try {
      if (typeof wx.getEnterOptionsSync === 'function') {
        const e = wx.getEnterOptionsSync();
        const arr = (e && e.forwardMaterials) || (e && e.query && e.query.forwardMaterials);
        if (arr && arr.length) return arr[0];
      }
    } catch (err) {}
    return null;
  },

  // 确保 pkg-step（secondary wasm）分包就绪。
  // 受平台约束 #9：pkg-step 不进 preloadRule（viewer 入口的 preloadRule 只负责提前静默下载）。
  // 首选 wx.loadSubpackage：程序化下载分包，**不产生页面跳转**（避免加载期闪烁 + 少建一个失败 Worker）。
  // 真机实测（bugfix/oom 轮次）：loadSubpackage 成功后 Worker 仍可能报 load wasm failed，
  // 此时由调用方（viewer 的二级兜底）经 warmupPkgStepByNavigation 导航占位页激活分包后重建 Worker。
  ensurePkgStep() {
    if (this.globalData._pkgStepReady) return this.globalData._pkgStepReady;
    const self = this;
    const p = new Promise((resolve, reject) => {
      if (typeof wx.loadSubpackage === 'function') {
        let settled = false;
        const ok = (tag) => {
          if (settled) return;
          settled = true;
          self.globalData._pkgStepDone = true;
          resolve(tag);
        };
        try {
          wx.loadSubpackage({
            name: 'pkg-step',
            success: () => ok('loaded'),
            fail: (e) => {
              if (settled) return;
              settled = true;
              self.globalData._pkgStepReady = null; // 允许下一次重试
              reject(new Error('加载 pkg-step 失败：' + (e && e.errMsg)));
            },
          });
          setTimeout(() => ok('timeout-fallback'), 20000); // 真机兜底
          return;
        } catch (e) {
          // 落到导航兜底
        }
      }
      this._warmupByNavigation(resolve, reject);
    });
    this.globalData._pkgStepReady = p;
    return p;
  },

  // 兜底：导航到 pkg-step 占位页触发下载/激活（会短暂显示该页，故仅作二级回退）
  warmupPkgStepByNavigation() {
    const self = this;
    return new Promise((resolve) => {
      if (self.globalData._pkgStepDone) { resolve('already'); return; }
      self._warmupByNavigation(resolve, () => resolve('fallback-fail'));
    });
  },

  _warmupByNavigation(resolve, reject) {
    this.globalData._pkgStepResolve = resolve;
    this.globalData._pkgStepReject = reject;
    wx.navigateTo({
      url: '/pkg-step/pages/loading/index',
      fail: (e) => {
        this.globalData._pkgStepReady = null;
        if (reject) reject(new Error('navigateTo pkg-step 失败：' + (e && e.errMsg)));
      },
    });
    // 真机兜底：loading 页若未回调，20s 超时放行（wasm 实例化会再报错）
    setTimeout(() => {
      if (!this.globalData._pkgStepDone) {
        this.globalData._pkgStepDone = true;
        resolve('timeout-fallback');
      }
    }, 20000);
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
