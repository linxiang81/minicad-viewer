// debug.js — 调试/自测开关（唯一来源）
//
// 影响范围：`isDebug()` 为 true 时，首页（pages/welcome）显示「进入测试页（dev）」
// 一个入口；为 false 时该入口整体不渲染。内容仍保留在 wxml 中，只隐藏不移除（便于随时恢复自测）。
// 示例模型（9 个格式入口）与「模拟聊天转发（dev）」已迁至测试页（pages/test），首页不再保留。
//
// 独立测试页（pkg-dev/pages/test）：入口按钮在首页该块末尾；页面自身在 onLoad 也用本开关
// 兜底（非开发态显示「不可用」），故体验版/正式版无法使用测试功能。
// 测试项注册表见 pkg-dev/worker-tests.js（新增测试只改那里）；平台特性探针见 pkg-dev/probes.js。
// （测试页与其资产已下沉到 pkg-dev 分包 —— 主包体积所限；box.step 仍留在主包
//   assets/samples.js，因生产排障路径要用它。）
//
// 判定优先级：FORCE（显式覆盖，null = 不覆盖）> 运行环境 envVersion：
//   develop（开发者工具 / 预览 / 真机调试）→ 开发态（显示）
//   trial（体验版）、release（正式版）→ 客户使用态（隐藏）
// 即「开发」与「客户使用」的分界是 develop；体验版也算客户使用，不显示自测区。
// 因此**发布无需改代码**；只有需要「develop 下也隐藏」或「客户环境强制显示」时才改 FORCE。
const FORCE = null; // null = 按运行环境判定（develop 显示；体验版/正式版隐藏）

let cached = null;

function envVersion() {
  try {
    const ai = typeof wx !== 'undefined' && typeof wx.getAccountInfoSync === 'function'
      ? wx.getAccountInfoSync()
      : null;
    return (ai && ai.miniProgram && ai.miniProgram.envVersion) || '';
  } catch (e) {
    return '';
  }
}

// 纯函数（便于单测）：force 为布尔时优先；环境取不到时按客户态处理（宁可不显示自测内容）
function decide(env, force) {
  if (typeof force === 'boolean') return force;
  return env === 'develop';
}

function isDebug() {
  if (cached === null) cached = decide(envVersion(), FORCE);
  return cached;
}

// 运行版本标识（真机验证用）。
//
// 为什么需要：iOS 的「更多打开方式」列表里**体验版与正式版只显示一个图标**
// （Android 会列出多个同名图标，至少能看出有两条），肉眼完全分不出当前打开的是
// 哪一版 —— 于是「以为在验体验版、实际验的是正式版」这类错误极容易发生且不易察觉。
// 水印直接读 envVersion，一眼可辨。
//
// 只标 develop / trial：**正式版完全不留标记**（2026-10-15 用户明确要求）。
// 判据是「客户看到的界面不应有任何内部标记」——所以不是把文案藏起来，是不渲染。
function versionBadge() {
  const e = envVersion();
  if (e === 'develop') return { text: '开发版', tone: 'develop' };
  if (e === 'trial') return { text: '体验版', tone: 'trial' };
  return { text: '', tone: '' }; // 其它情况（含客户环境）→ 不渲染
}

module.exports = { isDebug, envVersion, decide, versionBadge, FORCE };
