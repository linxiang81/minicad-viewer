// store.js — 极简响应式 store（<50 行），不引入 Pinia/Redux（AGENTS.md §4）。
// 用法：const store = createStore({...}); store.subscribe(s=>setData({...s}));
function createStore(initial) {
  let state = initial || {};
  const subs = new Set();
  const get = () => state;
  const set = (patch) => {
    const next = typeof patch === 'function' ? patch(state) : Object.assign({}, state, patch);
    if (next === state) return;
    state = next;
    subs.forEach((fn) => {
      try { fn(state); } catch (_) {}
    });
  };
  const subscribe = (fn) => {
    subs.add(fn);
    try { fn(state); } catch (_) {}
    return () => subs.delete(fn);
  };
  return { get, set, subscribe };
}

module.exports = { createStore };
