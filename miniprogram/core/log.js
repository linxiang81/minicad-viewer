// log.js — 主线程日志门面（被动最小集 + 手动反馈）。
// 通道：wx.getRealtimeLogManager()（运维中心实时日志）+ wx.getLogManager()（本地，随微信反馈上传）。
// 约束：Worker 内无 wx API（AGENTS §3.3），只允许主线程调用；开发版默认只打 console（LOG_FORCE 可强制）。
// 隐私：不记原始文件名/文件内容；字符串统一 scrub + clip，文件名只以 hash8 形式出现。
// 对外：init([opts]) / event(tag,data) / report(reason) / dumpText() / hash8 / sizeBucket / clip
const LOG_BUILD = '1.0.0'; // 与发布版本同步手工维护（开发版 version 为空时兜底）
const LOG_FORCE = false;   // 开发期联调置 true：develop 环境也上报
const MAX_RING = 200;      // 内存轨迹条数（手动反馈重放源）
const MAX_EVENTS = 60;     // 单次会话自动上报上限（省额度）
const MAX_LINE = 300;      // 单条日志长度上限
const DEDUPE_MS = 5000;    // 全局异常同 msg 去重窗口
const CHUNK = 20;          // 手动反馈每片条数
const MAX_PART = 2000;     // 手动反馈每片字符上限
// 字段白名单：只允许这些 key 进入日志，避免误带文件名/内容
const ALLOW = {
  build: 1, env: 1, ver: 1, brand: 1, model: 1, sys: 1, scene: 1,
  loadId: 1, fmt: 1, sizeBucket: 1, src: 1,
  ms: 1, readMs: 1, initMs: 1, parseMs: 1, convertMs: 1, tri: 1, edges: 1, faces: 1, lod: 1, remesh: 1, wire: 1,
  solids: 1,
  stage: 1, category: 1, raw: 1, bridgeReady: 1, fatal: 1,
  mode: 1, err: 1, passed: 1, failAt: 1,
  page: 1, msg: 1, level: 1, t: 1,
  phase: 1, ext: 1, timeout: 1,
  reportId: 1, part: 1, parts: 1, n: 1, reason: 1, note: 1,
};
const STR_MAX = { raw: 240, msg: 200, fatal: 200, err: 160, category: 80, reason: 40, lod: 40, note: 200 };

let inited = false;
let rlog = null;
let logm = null;
let devConsoleOnly = false;
let dataDir = '';
let sessionCount = 0;
let ring = [];
const seen = new Map();
const filters = new Set();

function clip(s, n) {
  if (s == null) return '';
  const t = String(s).replace(/\s+/g, ' ').trim();
  return (!n || t.length <= n) ? t : t.slice(0, n - 1) + '…';
}
// 去掉路径/URL/临时文件名，保留可诊断的错误正文
function scrub(s) {
  let t = String(s == null ? '' : s);
  if (dataDir) t = t.split(dataDir).join('<data>');
  t = t.replace(/https?:\/\/[^\s'"]+/gi, '<url>');
  t = t.replace(/wxfile:\/\/[^\s'"]*/gi, '<tmp>');
  t = t.replace(/\S*[\/\\]\S+\.\w+/g, '<path>');
  return t.replace(/[A-Za-z0-9_\-]+\.(?:step|stp|brep|stl|dxf|dwg|gltf|glb)\b/gi, '<file>');
}
function sizeBucket(b) {
  const n = Number(b) || 0;
  if (n < 100 * 1024) return '<100K';
  if (n < 1024 * 1024) return '100K-1M';
  if (n < 5 * 1024 * 1024) return '1-5M';
  if (n < 20 * 1024 * 1024) return '5-20M';
  return '>20M';
}
function hash8(s) {
  const str = s == null ? '' : String(s);
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
  }
  return ('0000000' + h.toString(16)).slice(-8);
}

function init(opts) {
  if (inited) return;
  inited = true;
  let env = '';
  try {
    const ai = typeof wx.getAccountInfoSync === 'function' ? wx.getAccountInfoSync() : null;
    env = (ai && ai.miniProgram && ai.miniProgram.envVersion) || '';
  } catch (e) {}
  try { dataDir = (wx.env && wx.env.USER_DATA_PATH) || ''; } catch (e) {}
  try { rlog = typeof wx.getRealtimeLogManager === 'function' ? wx.getRealtimeLogManager() : null; } catch (e) { rlog = null; }
  try { logm = typeof wx.getLogManager === 'function' ? wx.getLogManager({ level: 0 }) : null; } catch (e) { logm = null; }
  devConsoleOnly = env === 'develop' && !((opts && opts.force) || LOG_FORCE);
}

function sanitize(data) {
  const out = {};
  if (!data || typeof data !== 'object') return out;
  for (const k in data) {
    if (!ALLOW[k]) continue;
    const v = data[k];
    if (v == null) continue;
    if (typeof v === 'string') out[k] = clip(scrub(v), STR_MAX[k] || 120);
    else if (typeof v === 'number' || typeof v === 'boolean') out[k] = v;
    else if (Array.isArray(v)) out[k] = v.slice(0, 12).map((x) => (typeof x === 'string' ? clip(scrub(x), 48) : x));
  }
  return out;
}
// 同 tag 同 loadId 只发一次；全局异常同 msg 5s 去重；内存告警不去重
function isDup(tag, p) {
  if (tag === 'mem.warning') return false;
  const key = tag === 'err.global' ? tag + '|' + (p.msg || '')
    : (tag === 'file.read' ? tag + '|' + (p.phase || '') + '|' + (p.ext || '') : tag + '|' + (p.loadId || ''));
  const now = Date.now();
  const last = seen.get(key);
  if (tag === 'err.global') {
    if (last != null && now - last < DEDUPE_MS) return true;
    seen.set(key, now);
    return false;
  }
  if (last != null) return true;
  seen.set(key, now);
  return false;
}

function send(text, words) {
  if (devConsoleOnly) { try { console.log('[rlog] ' + text); } catch (e) {} return; }
  if (logm) { try { logm.info(text); } catch (e) {} }
  if (!rlog) return;
  try {
    (words || []).forEach((w) => {
      if (!w || !rlog.addFilterMsg || filters.has(w)) return;
      filters.add(w);
      try { rlog.addFilterMsg(w); } catch (e) {}
    });
    rlog.info(text);
  } catch (e) {}
}

function event(tag, data) {
  if (!inited) init();
  if (!tag) return;
  const p = sanitize(data);
  if (isDup(tag, p)) return;
  let body;
  try { body = JSON.stringify(p); } catch (e) { body = '{}'; }
  if (body.length > MAX_LINE) body = body.slice(0, MAX_LINE - 1) + '…';
  const line = tag + ' ' + body;
  ring.push(line);
  if (ring.length > MAX_RING) ring.shift();
  if (sessionCount >= MAX_EVENTS) return;
  sessionCount++;
  send(line, [p.fmt ? 'fmt=' + p.fmt : '', p.loadId ? 'load=' + p.loadId : '']);
}

// 手动反馈：内存轨迹分片上报，返回 reportId（UI 展示 + 剪贴板兜底，不计会话额度）。
// note 为用户主动填写的描述——显式授权内容，只截断不做路径脱敏，保留其原话。
function report(reason, note) {
  if (!inited) init();
  const reportId = hash8(Date.now() + ':' + Math.random());
  const parts = [];
  for (let i = 0; i < ring.length; i += CHUNK) parts.push(ring.slice(i, i + CHUNK));
  if (!parts.length) parts.push([]);
  parts.forEach((chunk, i) => {
    let body = chunk.join('\n');
    if (body.length > MAX_PART) body = body.slice(0, MAX_PART - 1) + '…';
    const head = 'fb.dump ' + JSON.stringify({
      reportId, part: i + 1, parts: parts.length, n: chunk.length,
      reason: clip(scrub(reason), STR_MAX.reason), note: clip(note, STR_MAX.note),
    });
    send(head + (body ? '\n' + body : ''), ['report=' + reportId]);
  });
  return reportId;
}
function dumpText() { return ring.join('\n'); }

module.exports = { init, event, report, dumpText, hash8, sizeBucket, clip, LOG_BUILD };
