// pkg-cad 预热占位页：preloadRule 会在首页预下载 pkg-cad（含 primary wasm）。
// 该页通常不会展示；若被直接进入，提示组件已就绪并提供返回。
Page({
  back() { wx.navigateBack({ delta: 1, fail: () => wx.switchTab({ url: '/pages/welcome/index', fail: () => {} }) }); },
});
