// history.js — 文件历史记录（F2）。仅存元信息 + 本地路径（F2.3），
// 文件内容存 USER_DATA_PATH（由 file-intake.saveToUserData 落盘）。
// 元信息用 wx.setStorageSync；超过 10 条淘汰旧文件 + 本地存储（F2.4）。
const KEY = 'minicad:history';
const MAX = 10;

function load() {
  try { return wx.getStorageSync(KEY) || []; } catch (e) { return []; }
}

function save(list) {
  try { wx.setStorageSync(KEY, list); } catch (e) { /* 空间不足忽略 */ }
}

function fmtSize(b) {
  if (b == null) return '';
  if (b < 1024) return b + 'B';
  if (b < 1024 * 1024) return (b / 1024).toFixed(1) + 'KB';
  return (b / 1024 / 1024).toFixed(1) + 'MB';
}

function fmtTime(ts) {
  const d = new Date(ts);
  const pad = (x) => (x < 10 ? '0' + x : '' + x);
  return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// 派生展示字段（不污染存储结构）
function decorate(list) {
  return (list || []).map((e) => ({
    ...e,
    sizeText: fmtSize(e.size),
    timeText: fmtTime(e.ts),
  }));
}

// 删除本地文件（容错）
function removeFile(path) {
  if (!path) return;
  try { wx.getFileSystemManager().unlink({ filePath: path, fail: () => {} }); } catch (e) {}
}

// 入库一条记录（会淘汰最旧）
function add(entry) {
  // entry: {name, format, size, ts, savedPath, savedName}
  let list = load().filter((e) => e.savedPath !== entry.savedPath);
  list.unshift(entry);
  // 淘汰
  const evicted = list.slice(MAX);
  list = list.slice(0, MAX);
  evicted.forEach((e) => removeFile(e.savedPath));
  save(list);
  return decorate(list);
}

function list() {
  return decorate(load());
}

function remove(savedPath) {
  let list = load().filter((e) => e.savedPath !== savedPath);
  removeFile(savedPath);
  save(list);
  return decorate(list);
}

// 校验历史中的文件是否仍存在（真机可能被清理），返回有效列表
function pruneMissing() {
  const list = load();
  const kept = [];
  list.forEach((e) => {
    try {
      wx.getFileSystemManager().accessSync(e.savedPath);
      kept.push(e);
    } catch (err) {
      // 文件已不存在，丢弃该条
    }
  });
  if (kept.length !== list.length) save(kept);
  return decorate(kept);
}

module.exports = { add, list, remove, pruneMissing, fmtSize, fmtTime };
