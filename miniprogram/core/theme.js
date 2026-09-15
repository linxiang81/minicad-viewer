// theme.js — 亮/暗主题（F6.4），持久化到本地存储。
const KEY = 'minicad:theme';
const DEFAULT = 'dark';

function getTheme() {
  try { return wx.getStorageSync(KEY) || DEFAULT; } catch (e) { return DEFAULT; }
}
function setTheme(t) {
  const v = t === 'light' ? 'light' : 'dark';
  try { wx.setStorageSync(KEY, v); } catch (e) {}
  return v;
}
function toggle() { return setTheme(getTheme() === 'dark' ? 'light' : 'dark'); }

module.exports = { getTheme, setTheme, toggle };
