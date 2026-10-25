// welcome — 首页：文件历史 + 选文件入口（F1.3 / F2）
const history = require('../../core/history');
const { pickFile, saveToUserData, UnsupportedError } = require('../../core/file-intake');
const debug = require('../../core/debug');
const log = require('../../core/log');
const feedback = require('../../core/feedback');

// 文件接收失败埋点（约束 #5：真机 readFile 不回调 / permission denied）。只记格式与分类，不记文件名。
function fileReadEvent(phase, ext, e) {
  const msg = (e && e.message) || String(e);
  log.event('file.read', {
    phase, ext: ext || '',
    timeout: /超时|timeout/i.test(msg) ? 12000 : 0,
    err: msg,
  });
}

Page({
  data: { history: [], hasHistory: false, loading: false, tip: '', showSelfTest: false, verBadge: null },

  onLoad() {
    // 开发态（develop）才显示底部自测区；体验版/正式版（客户使用）隐藏，见 core/debug.js
    this.setData({ showSelfTest: debug.isDebug() });
    // 运行版本水印：iOS 的聊天素材入口只显示一个图标，体验版/正式版肉眼分不出
    const b = debug.versionBadge();
    this.setData({ verBadge: b.text ? b : null });
    this.refresh();
  },
  onShow() { this.refresh(); },

  refresh() {
    const list = history.pruneMissing();
    this.setData({
      history: list,
      hasHistory: list.length > 0,
      tip: list.length ? '最近文件' : '还没有打开过的模型',
    });
  },

  async onPickFile() {
    if (this.data.loading) return;
    this.setData({ loading: true });
    let f = null;
    try {
      f = await pickFile();
      const { savedPath } = await saveToUserData(f.tempFilePath, f.name, f.format);
      history.add({ name: f.name, format: f.format, size: f.size, ts: Date.now(), savedPath });
      wx.navigateTo({ url: this.viewerUrl(savedPath, f.name, f.format, f.size, 'local') });
    } catch (e) {
      if (e instanceof UnsupportedError) this.toast(e.message, 3500);
      else if (/取消/.test(e.message)) this.toast('');
      else {
        this.toast(e.message || '打开失败');
        fileReadEvent(f ? 'save' : 'pick', f && f.format, e);
      }
    } finally {
      this.setData({ loading: false });
      this.refresh();
    }
  },

  // dev：进入独立测试页（示例模型与模拟转发已迁至测试页；测试项注册在 pkg-dev/worker-tests.js）
  // 测试页已随其资产下沉到 pkg-dev 分包（主包体积所限），故跳转前必须先下载该分包。
  async goTestPage() {
    const app = getApp();
    try {
      if (app && app.ensurePkgDev) await app.ensurePkgDev();
    } catch (e) {
      wx.showToast({ title: '测试页加载失败：' + ((e && e.message) || e), icon: 'none' });
      return;
    }
    wx.navigateTo({ url: '/pkg-dev/pages/test/index' });
  },

  onTapItem(e) {
    const item = e.currentTarget.dataset.item;
    if (!item || !item.savedPath) return;
    // 从历史打开也算「最近打开过」，刷新其时间，避免被优先淘汰
    history.touch(item.savedPath);
    wx.navigateTo({ url: this.viewerUrl(item.savedPath, item.name, item.format, item.size, 'history') });
  },

  onLongPressItem(e) {
    const item = e.currentTarget.dataset.item;
    if (!item) return;
    const self = this;
    wx.showActionSheet({
      itemList: ['运行解析诊断', '删除', '反馈问题'],
      itemColor: '#3b82f6',
      success(res) {
        if (res.tapIndex === 0) {
          // 崩溃后取证入口：进程若在加载中被杀，查看器错误页不可达（plan-IOS D1）
          wx.navigateTo({ url: self.viewerUrl(item.savedPath, item.name, item.format, item.size, 'history') + '&diag=1' });
        }
        if (res.tapIndex === 1) { history.remove(item.savedPath); self.refresh(); self.toast('已删除'); }
        else if (res.tapIndex === 2) self.reportIssue();
      },
    });
  },

  // 手动反馈：上报本机最近轨迹（可补充描述）；文件名不进日志
  reportIssue() {
    feedback.confirmReport('welcome-longpress', { title: '反馈问题' });
  },

  viewerUrl(savedPath, name, format, size, source) {
    return `/pages/viewer/index?savedPath=${encodeURIComponent(savedPath)}&name=${encodeURIComponent(name || '')}&format=${format || ''}&size=${size || 0}&source=${source || 'local'}`;
  },

  toast(msg, dur) { if (msg) wx.showToast({ title: msg, icon: 'none', duration: dur || 2200 }); },
});
