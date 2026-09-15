// SIMD 探针：v128 运算（运行期输入防常量折叠），probe(10) 期望 50
#include <wasm_simd128.h>

int probe(int x) {
  v128_t a = wasm_i32x4_splat(x);
  v128_t b = wasm_i32x4_make(1, 2, 3, 4);
  v128_t c = wasm_i32x4_add(a, b);
  return wasm_i32x4_extract_lane(c, 0) + wasm_i32x4_extract_lane(c, 1) +
         wasm_i32x4_extract_lane(c, 2) + wasm_i32x4_extract_lane(c, 3);
}
