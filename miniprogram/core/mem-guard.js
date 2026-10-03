// mem-guard.js — 内存告警的统一响应（app.js 注册 wx.onMemoryWarning 时调用）。
//
// 为什么独立成模块：app.js 是 App() 启动文件，单测无法 require 后取到它的 handler；
// 而这段逻辑**必须**被单测覆盖（老基础库没有 wx.triggerGC；告警时 Worker 常在跑长任务）。
//
// 告警到达时做三件事，全部防御式（任一失败都不能影响其余两步）：
//   1) 立即持久化 —— 不依赖任务最终结果，进程被杀后仍可取证
//   2) wx.triggerGC 主动回收 —— 社区实测 iOS 进程内存平均回落约 210MB；
//      **本项目未验证**，采纳与否以真机实测为准，不得当作结论
//   3) emergencyRelease 终止 Worker 归还 wasm 堆 —— dispose 消息要等同步调用返回
//      才会被处理，告警时通常正有一条长任务在跑，优雅关闭无效，只能强关（代价是取消在途任务）
const { persistWarning } = require('./diag');
const { emergencyRelease } = require('./worker-bridge');

function handleMemoryWarning(res) {
  const level = res && res.level != null ? res.level : null;
  const out = { level, warned: false, gc: false, released: false, errors: [] };
  try { persistWarning(level); out.warned = true; } catch (e) { out.errors.push('persist'); }
  try {
    if (typeof wx !== 'undefined' && typeof wx.triggerGC === 'function') { wx.triggerGC(); out.gc = true; }
  } catch (e) { out.errors.push('gc'); }
  // GC 失败也必须继续释放：这一步是唯一能立刻归还 wasm 堆的手段
  try { out.released = emergencyRelease() === true; } catch (e) { out.errors.push('release'); }
  return out;
}

module.exports = { handleMemoryWarning };
