// pkg-step 加载占位页：被导航到即意味着 pkg-step 分包（含 secondary wasm）已下载。
// 立即通知 app 放行，然后返回上一页（由 viewer 在 await 后触发实例化）。
const app = getApp();
Page({
  onLoad() {
    app.notifyPkgStepReady && app.notifyPkgStepReady();
  },
  onReady() {
    // 留一点时间让分包资源落盘，再返回
    setTimeout(() => {
      wx.navigateBack({ delta: 1, fail: () => {} });
    }, 200);
  },
});
