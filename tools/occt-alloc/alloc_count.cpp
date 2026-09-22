// alloc_count.cpp — 分配计数插桩（仅诊断构建，绝不进产品产物）。
//
// 由 tools/occt-alloc/build.sh 复制进 facade/src/ 后链接：
//   OCCT_ALLOC_INSTRUMENT=1 时 build.rs 追加 -Wl,--wrap=malloc/calloc/realloc
//   与 -Wl,--wrap=_ZN8Standard8AllocateEm（OCCT 全部瞬时分配的必经符号）。
// 产品构建（无 wrap 链接参数）下：__real_* 为弱引用（解析为 null），
// __wrap_*/__ac_* 均无引用，被 -ffunction-sections + --gc-sections 整段剥离。
//
// 两层数据：
//   1) 精确总量：malloc 族事件数/字节 + Standard::Allocate 事件数/字节（OCCT 内部分配）。
//   2) 抽样栈：每 64 次 EM_JS 捕获一次 JS+wasm 混合栈（wasm-function[i]），
//      离线用 name 段把帧号映射为函数名再按组件分桶。
//      不用 __builtin_return_address：其 emscripten 实现每次都要 new Error().stack，
//      只能抽样，不能逐次。

#include <emscripten.h>
#include <stddef.h>

extern "C" {
// wasm-ld 在 --wrap=SYM 时定义 __real_SYM；弱引用保证无 wrap 的产品链接不报未定义符号。
__attribute__((weak)) void* __real_malloc(size_t);
__attribute__((weak)) void* __real_calloc(size_t, size_t);
__attribute__((weak)) void* __real_realloc(void*, size_t);
__attribute__((weak)) void* __real__ZN8Standard8AllocateEm(size_t);

// 计数器（u32 语义；单轮画像 < 4G 事件/字节，溢出前应早已分段 reset）
static unsigned ac_malloc = 0, ac_calloc = 0, ac_realloc = 0;
static unsigned ac_bytes = 0;
static unsigned ac_std = 0, ac_std_bytes = 0;
static unsigned ac_seq_malloc = 0, ac_seq_std = 0;

void __ac_reset() {
  ac_malloc = ac_calloc = ac_realloc = 0;
  ac_bytes = 0;
  ac_std = ac_std_bytes = 0;
  ac_seq_malloc = ac_seq_std = 0;
}
unsigned __ac_total() { return ac_malloc + ac_calloc + ac_realloc; }
unsigned __ac_bytes() { return ac_bytes; }
unsigned __ac_std() { return ac_std; }
unsigned __ac_std_bytes() { return ac_std_bytes; }

// 抽样收集器（JS 侧累积；harness 在阶段边界快照 globalThis.__AC__）
// 注意：emscripten 的 EM_JS 会剥离反斜杠，故正则/转义一律不用，纯字符串解析。
EM_JS(void, __ac_sample, (int layer, int size), {
  var AC = globalThis.__AC__ || (globalThis.__AC__ = { samples: [] });
  var st = (new Error).stack || "";
  var frames = [];
  var i = 0;
  for (;;) {
    i = st.indexOf("wasm-function[", i);
    if (i < 0) break;
    var j = st.indexOf("]", i + 14);
    if (j < 0) break;
    var s = st.substring(i + 14, j);
    var n = 0, ok = s.length > 0;
    for (var k = 0; k < s.length; k++) {
      var c = s.charCodeAt(k);
      if (c < 48 || c > 57) { ok = false; break; }
      n = n * 10 + (c - 48);
    }
    if (ok) frames.push(n);
    i = j + 1;
    if (frames.length >= 24) break;
  }
  AC.samples.push({ layer: layer, size: size, frames: frames });
});

void* __wrap_malloc(size_t n) {
  void* p = __real_malloc(n);
  ac_malloc++; ac_bytes += (unsigned)n;
  if (((++ac_seq_malloc) & 63) == 0) __ac_sample(0, (int)n);
  return p;
}
void* __wrap_calloc(size_t a, size_t b) {
  void* p = __real_calloc(a, b);
  ac_calloc++; ac_bytes += (unsigned)(a * b);
  if (((++ac_seq_malloc) & 63) == 0) __ac_sample(0, (int)(a * b));
  return p;
}
void* __wrap_realloc(void* old, size_t n) {
  void* p = __real_realloc(old, n);
  ac_realloc++; ac_bytes += (unsigned)n;
  if (((++ac_seq_malloc) & 63) == 0) __ac_sample(0, (int)n);
  return p;
}
// OCCT 层：Standard::Allocate —— 所有 Standard_Transient/NCollection 单元/TCollection
// 缓冲的分配入口（operator new → Standard::Allocate）。单独计数 + 抽样，
// 与 malloc 族之差即为「非 OCCT」（运行时/libc++/Embind）分配。
void* __wrap__ZN8Standard8AllocateEm(size_t n) {
  void* p = __real__ZN8Standard8AllocateEm(n);
  ac_std++; ac_std_bytes += (unsigned)n;
  if (((++ac_seq_std) & 63) == 0) __ac_sample(1, (int)n);
  return p;
}
}
