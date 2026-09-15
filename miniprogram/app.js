App({
  globalData: {
    // 运行期产生的内存告警，便于排查真机 OOM
    memoryWarnings: [],
    // pkg-step 分包就绪 Promise（首次导航到 loading 页后 resolve）
    _pkgStepReady: null,
    // 聊天素材（supportedMaterials）转发文件，scene=1173
    forwardMaterial: null,
  },
  onLaunch(options) {
    this._captureForward(options);
    try {
      wx.onMemoryWarning((res) => {
        this.globalData.memoryWarnings.push({
          level: res && res.level,
          at: Date.now(),
        });
      });
    } catch (e) {
      // 老基础库无此 API，忽略
    }
  },

  onShow(options) {
    this._captureForward(options);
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
  // 受平台约束 #9：pkg-step 不进 preloadRule，改为按需导航触发下载。
  // 调用方 await app.ensurePkgStep()；首次调用会 navigateTo loading 页，
  // 该页 onLoad 后 resolve，再 navigateBack。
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
      // 真机兜底：loading 页若未回调，20s 超时放行（wasm 实例化会再报错）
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
});
