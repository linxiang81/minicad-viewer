// guide.js — 首次使用引导（F6.3），一次性展示。
const KEY = 'minicad:guideSeen';

function hasSeen() {
  try { return !!wx.getStorageSync(KEY); } catch (e) { return false; }
}
function markSeen() {
  try { wx.setStorageSync(KEY, 1); } catch (e) {}
}

module.exports = { hasSeen, markSeen };
