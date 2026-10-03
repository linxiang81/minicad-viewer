// feedback.js — 手动反馈 UI 统一入口：可选填写描述 → 分片上报 → 展示编号并在剪贴板放全文兜底。
// 用户填写的描述是显式授权内容，随 fb.dump 上报（仅截断，不做路径脱敏，保留原话）。
const log = require('./log');
const { stampDiag } = require('./diag');

const NOTE_MAX = 200; // 与 log 内部 note 字段上限对齐

// reason：触发来源（viewer-toolbar / viewer-error / welcome-longpress）；opts.title 弹窗标题
function confirmReport(reason, opts) {
  const o = opts || {};
  wx.showModal({
    title: o.title || '反馈问题',
    editable: true,
    placeholderText: '可补充问题描述（选填，最多 ' + NOTE_MAX + ' 字）',
    confirmText: '上报',
    cancelText: '取消',
    success(res) {
      if (!res.confirm) return;
      // 老基础库不支持 editable → res.content 为空，退化为只上报轨迹
      const note = String(res.content || '').slice(0, NOTE_MAX);
      const id = log.report(reason, note);
      showResult(id, note);
    },
  });
}

function showResult(id, note) {
  wx.showModal({
    title: '日志已上报',
    content: '反馈编号：' + id + '\n可凭编号联系开发者排查。',
    confirmText: '复制',
    cancelText: '关闭',
    success(res) {
      if (!res.confirm) return;
      wx.setClipboardData({
        // 首行带机型与本机时间：用户反馈常常说不清是哪台设备、什么时候遇到的
        data: id + '\n' + stampDiag('feedback-log', { id: id }).tag
          + (note ? '\n[描述] ' + note : '') + '\n' + log.dumpText(),
        success: () => wx.showToast({ title: '已复制', icon: 'none' }),
      });
    },
  });
}

module.exports = { confirmReport, NOTE_MAX };
