// WXWebAssembly 路径式实例化封装：
// - 依次尝试候选路径（有无前导斜杠两种形态）
// - 记录哪条路径成功（跨包路径形态本身是 G3 观察点）
const WA = typeof WXWebAssembly !== 'undefined' ? WXWebAssembly : (typeof WebAssembly !== 'undefined' ? WebAssembly : undefined);

function instantiateByPath(paths, imports) {
  const tried = [];
  const list = paths.slice();
  return new Promise((resolve, reject) => {
    function attempt() {
      if (!list.length) {
        const err = new Error('all paths failed: ' + tried.map((t) => t.path + ' => ' + t.error).join(' | '));
        err.tried = tried;
        reject(err);
        return;
      }
      const p = list.shift();
      let r;
      try {
        r = WA.instantiate(p, imports);
      } catch (e) {
        tried.push({ path: p, error: String(e && e.message ? e.message : e) });
        attempt();
        return;
      }
      Promise.resolve(r).then((res) => {
        resolve({ instance: res.instance || res, path: p });
      }).catch((e) => {
        tried.push({ path: p, error: String(e && e.message ? e.message : e) });
        attempt();
      });
    }
    attempt();
  });
}

// Emscripten MODULARIZE glue 的 instantiateWasm 钩子：
// 返回 true 表示由调用方（我们）负责异步实例化并回调 successCallback。
function makeInstantiateWasmHook(wasmPaths) {
  return function (imports, successCallback) {
    instantiateByPath(wasmPaths, imports).then((res) => {
      // Emscripten 期望回调 (instance, module)
      successCallback(res.instance, res.instance && res.instance.module ? res.instance.module : null);
    }).catch((e) => {
      console.error('[wasm-helper] instantiate failed:', e && e.message, e);
      throw e;
    });
    return {}; // 无返回 {exports} 对象 → glue 走异步路径
  };
}

module.exports = {
  WA,
  instantiateByPath,
  makeInstantiateWasmHook,
};
