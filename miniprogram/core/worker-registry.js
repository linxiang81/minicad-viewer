// worker-registry.js — 登记当前存活的 Worker 桥，供内存告警时**统一**释放（护栏 R5）。
//
// 为什么不放在 worker-bridge 里：内存告警到达时，进程里可能同时存活两类 Worker
// ——OCCT 桥（workers/parse-worker.js）与 DWG 转换桥（workers/dwg-worker.js）。
// 二者同属一个微信进程（AGENTS §3.1 的「隔离」指的是逻辑与内存策略，不是进程），
// 只登记其中一个等于漏掉另一个的 wasm 堆。放在独立模块里也避免两个桥互相 require 成环。
//
// 只登记**已创建 Worker** 的桥：没建 Worker 的桥没有内存可释放，登记它只会让
// releaseAll 的返回值虚高。
const live = new Set();

function register(api) {
  if (api) live.add(api);
  return api;
}

function unregister(api) {
  live.delete(api);
}

// 释放全部存活桥，返回释放了几个。逐个 try：某个桥抛错不能妨碍其余桥被释放。
function releaseAll() {
  let n = 0;
  Array.from(live).forEach((b) => {
    try { b.dispose(); n++; } catch (e) { /* 单个失败不影响其余 */ }
  });
  live.clear();
  return n;
}

function count() { return live.size; }

module.exports = { register, unregister, releaseAll, count };
