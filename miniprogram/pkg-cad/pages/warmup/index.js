// pkg-cad 预热占位页：preloadRule 会在首页预下载 pkg-cad（含 primary wasm）。
//
// ⚠️ 该页还有第二个用途（必须保留）：从聊天等**非首页入口**冷启动时，页面栈里
// 从未出现过 welcome 页 ⇒ preloadRule 不触发 ⇒ primary wasm 从未下载 ⇒
// Worker 报 load wasm failed。app.ensurePkgCad() 会导航到本页来下载/激活分包，
// 并等待 onLoad 里的 notifyPkgCadReady() 放行；随后本页自动返回上一页
// （由 app 侧的调用方继续实例化）。不要把这个 onLoad 删掉或改成静默页 ——
// 它是冷启动路径唯一的一次「分包已激活」信号。
const app = getApp();
Page({
  onLoad() {
    app.notifyPkgCadReady && app.notifyPkgCadReady();
  },
  onReady() {
    // 留一点时间让分包资源落盘，再返回上一页
    setTimeout(() => {
      wx.navigateBack({ delta: 1, fail: () => {} });
    }, 200);
  },
  back() { wx.navigateBack({ delta: 1, fail: () => wx.switchTab({ url: '/pages/welcome/index', fail: () => {} }) }); },
});
