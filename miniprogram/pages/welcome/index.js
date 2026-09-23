// welcome — 首页：文件历史 + 选文件入口（F1.3 / F2）
const history = require('../../core/history');
const { pickFile, saveToUserData, writeBufferToUserData, detectFormat, UnsupportedError } = require('../../core/file-intake');
const { createDiag, readTrail, readUnfinishedRun } = require('../../core/diag');
const samples = require('../../assets/samples');
const debug = require('../../core/debug');
const log = require('../../core/log');
const feedback = require('../../core/feedback');

function strToBuf(s) {
  const a = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) a[i] = s.charCodeAt(i) & 0xff;
  return a.buffer;
}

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
  data: { history: [], hasHistory: false, loading: false, tip: '', showSelfTest: false, hasDiag: false, diagText: '' },

  onLoad() {
    // 开发态（develop）才显示底部自测区；体验版/正式版（客户使用）隐藏，见 core/debug.js
    this.setData({ showSelfTest: debug.isDebug() });
    this.refresh();
  },
  onShow() { this.refresh(); },

  refresh() {
    const list = history.pruneMissing();
    // 上次加载未正常结束（崩溃/被杀会留下标记）→ 首页给一键取证入口（plan-IOS A3）
    const unfinished = readUnfinishedRun();
    const trail = unfinished ? readTrail() : [];
    // 摘要显示最后【进入】的高风险阶段与告警次数（轨迹末尾可能是告警/错误，不是阶段）
    const lastStage = trail.filter((x) => x && x.kind === 'stage' && x.phase === 'enter').slice(-1)[0];
    const warnCount = trail.filter((x) => x && x.kind === 'warning').length;
    let diagText = lastStage ? `最后进入阶段：${lastStage.stage}` : '未记录到阶段';
    if (warnCount > 0) diagText += ` · 内存告警 ${warnCount} 次`;
    this.setData({
      history: list,
      hasHistory: list.length > 0,
      tip: list.length ? '最近文件' : '还没有打开过的模型',
      hasDiag: !!unfinished,
      diagText: `上次加载未正常结束 · ${diagText}`,
    });
  },

  // 一键复制崩溃前诊断（持久化轨迹 + 告警 + 设备信息），不依赖查看器页面存活
  copyDiag() {
    const evidence = {
      unfinished: readUnfinishedRun(),
      device: createDiag({ scope: 'main' }).toJSON().device,
      trail: readTrail(),
    };
    wx.setClipboardData({
      data: JSON.stringify(evidence),
      success: () => this.toast('诊断信息已复制，请粘贴发给开发者', 2600),
      fail: () => this.toast('复制失败'),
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

  async onLoadSample(e) {
    const key = e.currentTarget.dataset.key;
    const s = samples[key];
    if (!s) return this.toast('示例不可用');
    this.setData({ loading: true });
    let format = '';
    try {
      format = detectFormat('.' + key.split('.').pop());
      const name = key.replace(/\./g, '_') + '.' + format;
      let buf;
      if (s.text != null) buf = strToBuf(s.text);
      else if (s.b64) buf = wx.base64ToArrayBuffer(s.b64);
      else throw new Error('示例数据缺失');
      const { savedPath } = await writeBufferToUserData(buf, name, format);
      history.add({ name, format, size: buf.byteLength, ts: Date.now(), savedPath });
      wx.navigateTo({ url: this.viewerUrl(savedPath, name, format, buf.byteLength, 'sample') });
    } catch (err) {
      this.toast(err.message || '加载示例失败');
      fileReadEvent('write', format, err);
    } finally {
      this.setData({ loading: false });
      this.refresh();
    }
  },

  // dev：模拟「聊天素材打开（scene=1173）」链路 —— 把示例写成临时文件并注入 forwardMaterial
  async onForwardTest() {
    this.setData({ loading: true });
    try {
      const s = samples['box.step'];
      const buf = strToBuf(s.text);
      const { savedPath } = await writeBufferToUserData(buf, 'fwd.step', 'step');
      const app = getApp();
      app.globalData.forwardMaterial = {
        type: 'application/step',
        name: 'fwd.step',
        path: savedPath,
        size: buf.byteLength,
      };
      wx.reLaunch({ url: '/pages/viewer/index' });
    } catch (e) {
      this.toast(e.message || '模拟转发失败');
    } finally {
      this.setData({ loading: false });
      this.refresh();
    }
  },

  // dev：进入独立测试页（测试项注册在 core/worker-tests.js，便于后续扩展）
  goTestPage() {
    wx.navigateTo({ url: '/pages/test/index' });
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
