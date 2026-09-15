/* 尾调用探针：musttail 互递归（偶/奇）——musttail 强制递归调用编译为 return_call，
   noinline 防止函数被内联后退化成普通 call / 被 TRE 转成循环。
   65535 层若运行时未按尾调用执行会栈溢出。probe(65535) 期望 2147450880（=65535*65536/2）。 */
static __attribute__((noinline)) int odd_(int n, int acc);

static __attribute__((noinline)) int even_(int n, int acc) {
  if (n == 0) return acc;
  __attribute__((musttail)) return odd_(n - 1, acc + n);
}

static __attribute__((noinline)) int odd_(int n, int acc) {
  if (n == 0) return acc;
  __attribute__((musttail)) return even_(n - 1, acc + n);
}

int probe(int n) { return even_(n, 0); }
