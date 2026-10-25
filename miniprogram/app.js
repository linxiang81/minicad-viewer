const log = require('./core/log');

// pkg-cad 占位页激活等待上限。刻意比 ensurePkgStep 的 20s 短：这条路径只在
// 「Worker 已经实例化失败」之后才走，用户此刻已经在等一个明确结果，
// 卡满 20 秒比早点失败更糟。
const PKG_CAD_WARM_TIMEOUT_MS = 8000;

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
    // pkg-cad 分包就绪 Promise（primary wasm；从聊天等非首页入口冷启动时需要）
    _pkgCadReady: null,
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

  // 确保 pkg-cad（primary wasm，OCCT BREP 核心）分包已下载。
  //
  // 为什么必须有它（真机实测 Android / 体验版，从聊天打开 .step）：
  // pkg-cad 原本**只**挂在 welcome 的 preloadRule 上，于是「从聊天冷启动直进 viewer」
  // 这条路径上页面栈里从未出现过 welcome 页 ⇒ preloadRule 不触发 ⇒ primary wasm
  // 从未下载 ⇒ Worker 报 `split instantiate failed: all paths failed:
  // pkg-cad/occt-primary.wasm.br=>load wasm failed!`（卡在 placeholder-ns 之后）。
  // 症状与「首页进同一个文件正常」同形极像，容易误判成 wasm 坏了。
  //
  // 为什么不能靠 preloadRule 解决：受平台约束 #9，同一条 preloadRule 的所有分包总和
  // ≤2MB，而 pkg-cad 自己就 1801KB —— 不能再加别的包进去；而 preloadRule 本身是
  // 「进入页面后空闲时静默下载」，不保证在 viewer 加载内核之前完成。
  //
  // ⚠️ 与 ensurePkgStep 的关键区别：**前置检查绝不能触发页面跳转**。
  // pkg-cad 与其它两个分包不同——它在 welcome 的 preloadRule 里，首页路径下**早就
  // 下载好了**，此时再调 wx.loadSubpackage 属于「重复加载已加载的分包」，会 fail。
  // 若把导航兜底挂在 fail 上，每次 STEP 加载都会被带进二级导航：占位页压到正在加载的
  // viewer 之上（日志 `navigateTo with an already exist webviewId`），
  // 实测 initMs 从 ~1.2s 涨到 ~13s，自动化直接 0/10。
  //
  // ⚠️「已经问过一次」必须置 _pkgCadDone（哪怕结果是 load-failed）：否则每次 viewer
  // 加载都会重新 loadSubpackage、再失败、再进二级导航 —— 占位页反复压上去又返回，
  // 用户看到的就是「界面不停加载闪烁」（真机 iOS 症状）。真正需要激活时由
  // warmupPkgCadByNavigation() 显式清掉这个标记再强制走一遍。
  ensurePkgCad() {
    if (this.globalData._pkgCadDone) return Promise.resolve('already');
    if (this.globalData._pkgCadReady) return this.globalData._pkgCadReady;
    const self = this;
    const p = new Promise((resolve) => {
      if (typeof wx.loadSubpackage !== 'function') { resolve('no-api'); return; }
      let settled = false;
      const ok = (tag) => {
        if (settled) return;
        settled = true;
        self.globalData._pkgCadDone = true;
        resolve(tag);
      };
      const done = (tag) => {
        if (settled) return;
        settled = true;
        // 失败也算「已尝试过」：标记置位，避免每次加载都重问一遍并再次触发导航
        self.globalData._pkgCadDone = true;
        resolve(tag);
      };
      try {
        wx.loadSubpackage({
          name: 'pkg-cad',
          success: () => ok('loaded'),
          // 失败（含「已加载」这种重复 load）不算错：交由实例化失败后的导航兜底处理
          fail: () => done('load-failed'),
        });
        setTimeout(() => ok('timeout-fallback'), 20000); // 真机兜底
      } catch (e) {
        done('throw');
      }
    });
    this.globalData._pkgCadReady = p;
    return p;
  },

  // 二级：强制导航到 pkg-cad 占位页以下载/激活。**仅在 Worker 实例化失败后调用** ——
  // 语义与 warmupPkgStepByNavigation 一致（这是真正让 Worker 读得到分包 wasm 的动作）。
  //
  // ⚠️ 两个标记职责不同，别混用：
  //   _pkgCadDone   = 「前置 loadSubpackage 已经问过了」——用它短路会**误杀**冷启动兜底
  //                  （冷启动时它必然是 true，正是最需要导航激活的时候）
  //   _pkgCadWarmed = 「已经导航过一次」——**只有它**用来防重复导航
  // 每次会话**只导航一次**：可无限重入会让 iOS 上（ensureReady 失败率更高）出现
  // 「导航→占位页→返回→再导航…」循环，用户看到的就是界面不停加载闪烁。
  // 第二次起直接放行，让实例化给出明确错误而不是继续闪。
  warmupPkgCadByNavigation() {
    const self = this;
    return new Promise((resolve) => {
      if (self.globalData._pkgCadWarmed) { resolve('already'); return; }
      self.globalData._pkgCadWarmed = true;
      self.globalData._pkgCadReady = null; // 强制重走一级
      self._warmupPkgCadByNavigation(resolve, () => resolve('fallback-fail'));
    });
  },

  _warmupPkgCadByNavigation(resolve, reject) {
    this.globalData._pkgCadResolve = resolve;
    this.globalData._pkgCadReject = reject;
    wx.navigateTo({
      url: '/pkg-cad/pages/warmup/index',
      fail: (e) => {
        this.globalData._pkgCadReady = null;
        this.globalData._pkgCadResolve = null;
        if (reject) reject(new Error('navigateTo pkg-cad 失败：' + (e && e.errMsg)));
        else resolve('nav-fail');
      },
    });
    // 占位页若因任何原因没回调 notifyPkgCadReady，**不能一直挂着**：观感上是
    // 「卡在准备中不动」。给一个短超时直接放行，让随后的实例化给出明确错误。
    setTimeout(() => {
      if (this.globalData._pkgCadResolve === resolve) {
        this.globalData._pkgCadResolve = null;
        this.globalData._pkgCadDone = true;
        resolve('timeout-fallback');
      }
    }, PKG_CAD_WARM_TIMEOUT_MS);
  },

  // 占位页 onLoad 调用：说明 pkg-cad **已被导航激活**（这是最强信号，强于 loadSubpackage）
  notifyPkgCadReady() {
    this.globalData._pkgCadDone = true;
    this.globalData._pkgCadWarmed = true;
    if (this.globalData._pkgCadResolve) {
      this.globalData._pkgCadResolve('ready');
      this.globalData._pkgCadResolve = null;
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

  // 确保 pkg-dev（开发自测分包）已下载。
  //
  // 与 ensurePkgStep / ensurePkgDwg 不同：pkg-dev **不含 wasm**，只是普通 JS 分包
  // （测试页 + 测试项注册表 + 测试样本），所以 wx.loadSubpackage 成功即可用，
  // 不需要「导航到占位页激活」那一套兜底。
  //
  // 为什么不进 preloadRule：约束 #9 —— 同一 preloadRule 的分包总和 ≤ 2MB，
  // 而 pkg-cad 自己就 1790KB，再加 pkg-dev 会超限、工具打包时直接报错。
  // dev 入口本来就低频，按需下载即可。
  ensurePkgDev() {
    if (this.globalData._pkgDevReady) return this.globalData._pkgDevReady;
    const self = this;
    const p = new Promise((resolve, reject) => {
      if (typeof wx.loadSubpackage !== 'function') {
        reject(new Error('当前环境不支持分包加载'));
        return;
      }
      let settled = false;
      const ok = (tag) => {
        if (settled) return;
        settled = true;
        self.globalData._pkgDevReady = null; // 允许下次重试（成功也不缓存，避免脏状态）
        resolve(tag);
      };
      try {
        wx.loadSubpackage({
          name: 'pkg-dev',
          success: () => ok('loaded'),
          fail: (e) => {
            if (settled) return;
            settled = true;
            self.globalData._pkgDevReady = null;
            reject(new Error('加载 pkg-dev 失败：' + (e && e.errMsg)));
          },
        });
        setTimeout(() => ok('timeout-fallback'), 15000); // 真机兜底
      } catch (e) {
        if (!settled) { settled = true; reject(e); }
      }
    });
    this.globalData._pkgDevReady = p;
    return p;
  },
});
