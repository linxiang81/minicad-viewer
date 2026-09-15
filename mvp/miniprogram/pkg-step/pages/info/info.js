Page({
  data: {
    info: [
      '本分包承载「STEP 侧」wasm（wasm-split 的 secondary / 未来的 MiniSTEP 模块）。',
      '',
      '当前内容：split-secondary.wasm（Gate 0 验证用）',
      '',
      '存在的意义：',
      '  1. 让 primary 与 secondary 分属不同分包（各自 < 2MB）',
      '  2. 验证 Worker 可跨分包实例化 secondary 并以 primary.exports 作为 imports',
      '  3. 无需在页面中做任何事 —— 由首页/G3 测试按钮驱动',
      '',
      '若此页可见，说明 pkg-step 分包已完成下载。',
    ].join('\n'),
  },
});
