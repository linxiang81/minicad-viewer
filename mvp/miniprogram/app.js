App({
  globalData: {
    memoryWarnings: [],
  },
  onLaunch() {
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
});
