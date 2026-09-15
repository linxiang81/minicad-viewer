/* i64/BigInt 探针：导出 int64 函数（-sWASM_BIGINT），期望 JS 侧拿到 BigInt 42n */
#include <stdint.h>

int64_t probe(void) { return 42; }
