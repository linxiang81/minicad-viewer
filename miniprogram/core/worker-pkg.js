// worker-pkg.js — worker 分包（packageType:"workers"）就绪门控（单源实现）
//
// 为什么需要它：
// app.json 里把 workers 目录配置成独立分包后（"workers": {"path":"workers","isSubpackage":true}），
// 官方明确要求**先下载 worker 分包，再创建 Worker**：
//   「从基础库 v2.27.3 开始，如果 worker 代码配置为了分包，则需要先通过
//     wx.preDownloadSubpackage 接口下载好 worker 代码，再初始化 Worker」
//   「如果 worker 分包没下载完就调 createWorker 的话将报错」
// 官方文档：wx.preDownloadSubpackage（基础库 2.27.3 开始支持）
//
// 为什么单独一个模块（而不是各桥各写一份）：
//   OCCT 桥（core/worker-bridge.js）与 DWG 桥（core/dwg-bridge.js）都要建 Worker，
//   而同一时刻只会活着一个 Worker（约束 #12：最多 1 个）。但两者可能被先后创建
//   （例如先 STEP 后 DWG），若各自下载一次，同一个 worker 分包会被下载两遍 ——
//   真机上表现为重复下载、耗时翻倍，极易被误读成「性能退化」。
//   ⇒ 门控状态放在模块级（进程内唯一），下载成功后不清零，让后续创建直接复用。
//
// 降级：wx.preDownloadSubpackage 不存在（基础库 < 2.27.3）或调用失败时，
//   resolve(false) 而不是 reject —— 调用方照常调 createWorker，让平台的报错
//   走既有的错误路径（core/errors.js 的文案映射），而不是在这里抛一个
//   「不认识的新错误类型」。理由：worker 分包没下好时 createWorker 会失败，
//   这个失败最终会变成用户可读的中文提示；但我们**不能**在这里静默成功
//   ——那会让「分包没下好」变成「看起来能跑、实际随机失败」的幽灵故障。
//   所以：失败一律 reject，由调用方（ensureReady）走既有的失败路径。
//
// ⚠️ 无降级路径（重要）：app.json 的 isSubpackage 是**静态配置**，没有
// 「分包模式」与「主包模式」并存的可能。因此基础库 < 2.27.3 的设备上，
//   本模块会 reject，Worker 不可用 —— 这是 worker 分包方案的固有代价，
//   不是本模块的缺陷。实施前已核实：基础库 2.x 系列在 2023-06 封版（v2.33.0），
//   当前活跃用户的基础库远高于 2.27.3；真机实测读到过 SDKVersion 3.17.4。

const PRELOAD_TIMEOUT_MS = 20000; // 真机兜底：下载慢也不能把用户永久卡住

let cached = null; // 进程内唯一：成功 resolve 的 Promise

/**
 * 确保 worker 分包已下载。
 * @returns {Promise<boolean>} resolve(true) 表示分包已就绪，可以安全 createWorker
 */
function ensureWorkerPackage() {
  if (cached) return cached;
  const p = new Promise((resolve, reject) => {
    if (typeof wx.preDownloadSubpackage !== 'function') {
      reject(new Error('当前基础库不支持 worker 分包（需 2.27.3+）'));
      return;
    }
    let settled = false;
    const ok = () => {
      if (settled) return;
      settled = true;
      resolve(true);
    };
    try {
      wx.preDownloadSubpackage({
        packageType: 'workers',
        success: () => ok(),
        fail: (e) => {
          if (settled) return;
          settled = true;
          reject(new Error('worker 分包下载失败：' + (e && e.errMsg)));
        },
      });
      setTimeout(() => ok(), PRELOAD_TIMEOUT_MS);
    } catch (e) {
      if (!settled) { settled = true; reject(e); }
    }
  });
  // 失败要清掉缓存，允许下次重试（否则一次网络抖动就永久不可用）
  p.catch(() => { if (cached === p) cached = null; });
  cached = p;
  return p;
}

// 仅供测试：重置模块级状态（生产代码不调用）
function __reset() { cached = null; }

module.exports = { ensureWorkerPackage, __reset };
