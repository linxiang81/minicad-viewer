// history.js — 文件历史记录（F2）。仅存元信息 + 本地路径（F2.3），
// 文件内容存 USER_DATA_PATH（由 file-intake.saveToUserData 落盘）——即离线查看用的本地备份。
// 元信息用 wx.setStorageSync；最多保留 MAX 条：
//   - 同名文件（按 name 判断）视为同一份，重复打开只保留最新一条，旧记录与旧本地备份一并删除；
//   - 超出上限时淘汰「最久没打开过」的一条（从历史再次打开会刷新其时间），并删除本地备份。
const KEY = 'minicad:history';
const MAX = 16;

function load() {
  try { return wx.getStorageSync(KEY) || []; } catch (e) { return []; }
}

function save(list) {
  try { wx.setStorageSync(KEY, list); } catch (e) { /* 空间不足忽略 */ }
}

// 按「最近打开」排序：ts 越大（越近）越靠前
function sortRecent(list) {
  return (list || []).slice().sort((a, b) => (b.ts || 0) - (a.ts || 0));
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
  // 展示统一按最近打开排序（列表越靠前 = 越近打开）
  return sortRecent(list).map((e) => ({
    ...e,
    sizeText: fmtSize(e.size),
    timeText: fmtTime(e.ts),
  }));
}

// 删除本地备份文件（容错）
function removeFile(path) {
  if (!path) return;
  try { wx.getFileSystemManager().unlink({ filePath: path, fail: () => {} }); } catch (e) {}
}

// 规范化：先按「最近打开」从新到旧排序，同名只保留最新一条，超出 MAX 的丢弃。
// 被丢弃条目的本地备份一并删除（若其 savedPath 仍被保留的记录引用则不动，避免误删）。
function normalize(list) {
  const seenNames = new Set();
  const keptPaths = new Set();
  const kept = [];
  for (const e of sortRecent(list)) {
    const dupName = seenNames.has(e.name);
    const overCap = kept.length >= MAX;
    if (dupName || overCap) {
      if (!keptPaths.has(e.savedPath)) removeFile(e.savedPath);
      continue;
    }
    seenNames.add(e.name);
    keptPaths.add(e.savedPath);
    kept.push(e);
  }
  return kept;
}

// 在历史中再次打开：刷新最近打开时间并置顶（「最久没打开过」的淘汰依据）
function touch(savedPath) {
  const list = load();
  const i = list.findIndex((e) => e.savedPath === savedPath);
  if (i < 0) return decorate(list);
  const e = list.splice(i, 1)[0];
  e.ts = Date.now();
  list.unshift(e);
  save(list);
  return decorate(list);
}

// 入库一条记录：同名去重（删除旧备份）+ 超限淘汰最久未打开（删除其备份）
function add(entry) {
  // entry: {name, format, size, ts, savedPath, savedName}
  const list = load();
  list.unshift(entry);
  const kept = normalize(list);
  save(kept);
  return decorate(kept);
}

function list() {
  return decorate(load());
}

function remove(savedPath) {
  const kept = load().filter((e) => e.savedPath !== savedPath);
  removeFile(savedPath);
  save(kept);
  return decorate(kept);
}

// 校验历史中的文件是否仍存在（真机可能被清理），并顺带清理旧数据里的重名/超限记录
function pruneMissing() {
  const list = load();
  const existed = [];
  list.forEach((e) => {
    try {
      wx.getFileSystemManager().accessSync(e.savedPath);
      existed.push(e);
    } catch (err) {
      // 文件已不存在，丢弃该条
    }
  });
  const kept = normalize(existed);
  if (kept.length !== list.length) save(kept);
  return decorate(kept);
}

module.exports = { add, list, remove, touch, pruneMissing, fmtSize, fmtTime };
