// pkg-cad 预热占位页。两种到达方式：
//
// 1) 首页路径：welcome 的 preloadRule 会静默预下载 pkg-cad，本页通常永不显示。
// 2) 冷启动/非首页入口（从聊天打开）：preloadRule 不触发，app.ensurePkgCad() 的
//    loadSubpackage 在「已加载」情形下会失败，此时由 warmupPkgCadByNavigation()
//    导航到本页来强制下载/激活。app 侧在等本页的 onLoad 回调。
//
// ⚠️ 本页的 onLoad 回调是冷启动路径唯一的「分包已激活」信号，不要删。
// ⚠️ 返回时机：必须等分包资源真正落盘。太早 navigateBack（原来固定 200ms）会让
//    上层过早重建 Worker，又读不到 wasm，于是反复重试 → 界面不停闪烁。
const app = getApp();
Page({
  data: { tip: '正在准备 3D 内核…' },
  onLoad() {
    app.notifyPkgCadReady && app.notifyPkgCadReady();
  },
  onReady() {
    // 给分包留出下载与落盘时间；仍留一个上限，避免卡死在这里
    setTimeout(() => {
      wx.navigateBack({ delta: 1, fail: () => {} });
    }, 800);
  },
  back() { wx.navigateBack({ delta: 1, fail: () => wx.switchTab({ url: '/pages/welcome/index', fail: () => {} }) }); },
});
