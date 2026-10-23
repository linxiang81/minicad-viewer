// core/bridge-factory.js — 内核就绪桥工厂：三级兜底单源实现
//
// 为什么需要：secondary wasm 在 pkg-step 分包里，Worker 实例化前必须确保分包已
// **激活**。真机实测（bugfix/oom 轮次）：wx.loadSubpackage 报 success 之后，
// Worker 里 WXWebAssembly.instantiate 仍可能报 load wasm failed；只有导航到
// 分包占位页激活后才读得到。
// 测试页原先直接 createBridge()，于是真机上每个需要内核的测试项都在
// primary-ready 之后失败 —— 而模拟器因为分包文件就在本地磁盘上，所以测不出来。
// 每一级失败都先 kill 再重建，不留悬挂 Worker；全失败时抛最后一个错误。
//
// ⚠️ pkg-cad 也必须在第一级之前就确保（真机实测：冷启动/非首页入口下 primary wasm
// 从未下载 ⇒ load wasm failed）。它和 pkg-step 的区别只是「它还在 welcome 的
// preloadRule 里」，所以首页路径恰好没事——正因如此这条分支在模拟器上零覆盖。

/**
 * 创建一个就绪的内核桥，内含三级兜底：
 *
 *  ① ensurePkgCad（不跳页、失败也 resolve）→ 第一次实例化
 *  ② 失败后销毁桥、ensurePkgStep（不跳页）→ 第二次实例化
 *  ③ 再失败后销毁桥、导航预热两个分包 → 第三次实例化
 *  ④ 最后一次失败时销毁桥并抛出错误
 *
 * @param {Object}   opts
 * @param {Object}   opts.app        —— app 实例（提供 ensurePkgCad/ensurePkgStep/warmup*）
 * @param {Function} opts.make       —— () => Bridge：创建桥实例（含 handler 挂接）
 * @param {Function} opts.kill       —— (b) => void：销毁桥实例
 * @param {Function} [opts.isAlive]  —— () => boolean；不活则抛 cancelled error
 * @param {Function} [opts.onCreate] —— (b) => void：每次 make() 后回调（登记等）
 * @returns {Promise<Bridge>}
 */
async function createReadyBridge({ app, make, kill, isAlive, onCreate }) {
  const alive = typeof isAlive === 'function' ? isAlive : () => true;

  function checkAlive() {
    if (!alive()) {
      const e = new Error('cancelled');
      e.cancelled = true;
      throw e;
    }
  }

  function create() {
    const b = make();
    if (typeof onCreate === 'function') onCreate(b);
    return b;
  }

  // pkg-cad 在 welcome 的 preloadRule 中；这里只提前下载，失败不触发导航
  try { if (app && app.ensurePkgCad) await app.ensurePkgCad(); } catch (_) {}
  checkAlive();

  let b = create();
  try { await b.ensureReady(); return b; }
  catch (_) { kill(b); checkAlive(); }

  // pkg-step 程序化加载后再试一次，保留原有无跳页路径
  try { if (app && app.ensurePkgStep) await app.ensurePkgStep(); } catch (_) {}
  checkAlive();
  b = create();
  try { await b.ensureReady(); return b; }
  catch (_) { kill(b); checkAlive(); }

  // 两次实例化失败才导航激活；primary 或 secondary 都可能缺激活
  try { if (app && app.warmupPkgCadByNavigation) await app.warmupPkgCadByNavigation(); } catch (_) {}
  try { if (app && app.warmupPkgStepByNavigation) await app.warmupPkgStepByNavigation(); } catch (_) {}
  checkAlive();
  b = create();
  try { await b.ensureReady(); return b; }
  catch (e) { kill(b); throw e; }
}

module.exports = { createReadyBridge };
