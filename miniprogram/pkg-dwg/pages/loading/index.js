// pkg-dwg 加载占位页：被导航到即意味着 pkg-dwg 分包（含 LibreDWG wasm）已下载。
// 立即通知 app 放行，然后返回上一页（由 viewer 在 await 后触发实例化）。
// 与 pkg-step 同形：不加 preloadRule（约束 #9：多分包预下载合计 ≤2MB）。
const app = getApp();
Page({
  onLoad() {
    app.notifyPkgDwgReady && app.notifyPkgDwgReady();
  },
  onReady() {
    // 留一点时间让分包资源落盘，再返回
    setTimeout(() => {
      wx.navigateBack({ delta: 1, fail: () => {} });
    }, 200);
  },
});
