// throw/catch 行为验证（判断 emcc 默认是否禁用 C++ 异常）
#include <stdio.h>
extern "C" int probe() {
  try {
    throw 42;
  } catch (int e) {
    return e;
  }
  return -1;
}
int main() { printf("probe=%d\n", probe()); return 0; }
