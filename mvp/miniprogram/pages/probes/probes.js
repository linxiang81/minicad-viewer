const { runAll, copyResult, restore } = require('../../core/probes.js');

function label(status) {
  const map = {
    pass: { status: 'pass', statusLabel: 'PASS', statusClass: 'pass' },
    fail: { status: 'fail', statusLabel: 'FAIL', statusClass: 'fail' },
    skip: { status: 'skip', statusLabel: 'SKIP（平台不支持）', statusClass: 'skip' },
    info: { status: 'info', statusLabel: 'INFO（边界项）', statusClass: 'info' },
    running: { status: 'running', statusLabel: 'RUNNING…', statusClass: 'warn' },
  };
  return map[status] || map.running;
}

function buildRows(results) {
  return results.map((r) => {
    let status;
    let detail;
    if (r.skipped) {
      status = 'skip';
      detail = '已跳过：' + (r.reason || '（平台不支持）');
    } else if (r.info) {
      status = 'info';
      detail = r.conclusion || ('结果: ' + JSON.stringify(r.detail || r.error));
    } else if (r.ok) {
      status = 'pass';
      detail = (typeof r.detail.value !== 'undefined' ? ('值=' + r.detail.value) : 'OK') +
        '，' + r.ms + 'ms，路径 ' + r.path;
    } else {
      status = 'fail';
      detail = '错误: ' + (r.error || JSON.stringify(r.detail)) +
        (r.tried ? '（尝试: ' + r.tried.map((t) => t.path).join('、') + '）' : '');
    }
    return Object.assign({ id: r.id, title: r.title, detail }, label(status));
  });
}

Page({
  data: {
    running: false,
    rows: [],
    summary: '',
    restored: '',
  },
  onLoad() {
    // 崩溃保护：若上次运行中途崩溃，恢复已完成的结果
    const saved = restore();
    if (saved && saved.results && saved.results.length) {
      const gate = saved.results.filter((r) => !r.info && !r.skipped);
      this.setData({
        rows: buildRows(saved.results),
        restored: '（上次运行结果，' + saved.at + '，平台 ' + saved.platform +
          (gate.length ? '，已完成 ' + gate.length + ' 项' : '') + ' —— 如中途崩溃即为崩溃点之前的结果）',
      });
    }
  },
  async start() {
    if (this.data.running) return;
    this.setData({ running: true, rows: [], summary: '', restored: '' });
    const self = this;
    const env = await runAll((id, status) => {
      const rows = self.data.rows.slice();
      const idx = rows.findIndex((r) => r.id === id);
      const patch = { id, status, detail: status === 'running' ? '运行中…' : '' };
      Object.assign(patch, label(status));
      if (idx >= 0) rows[idx] = patch;
      else rows.push(patch);
      self.setData({ rows });
    });
    this.lastEnv = env;
    const s = env.summary;
    this.setData({
      running: false,
      rows: buildRows(env.results),
      summary: s.pass + '/' + s.total + ' 特性 PASS' +
        (s.informational ? '（另有 ' + s.informational + ' 项 API 边界信息）' : '') +
        (s.skipped ? '（跳过 ' + s.skipped + ' 项平台不支持）' : '') +
        '（内存警告: ' + env.memoryWarnings + '）',
    });
  },
  copy() {
    if (this.lastEnv) {
      copyResult(this.lastEnv);
      return;
    }
    // 无本次结果时，复制恢复的上次结果
    const saved = restore();
    if (saved) {
      copyResult(saved);
    } else {
      wx.showToast({ title: '暂无结果', icon: 'none' });
    }
  },
});
