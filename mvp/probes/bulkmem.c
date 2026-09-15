/* bulk-memory 探针：volatile 长度的 memset 由 clang 降为 memory.fill（64 字节 0xAB）；
   volatile 读防止 -O2 折叠；期望 10944（64*0xAB + 64*0）。 */
#include <string.h>

unsigned char buf[128];

int probe(void) {
  volatile int len = 64;
  memset(buf, 0xAB, (unsigned int)len);
  int sum = 0;
  for (int i = 0; i < 128; i++) sum += ((volatile unsigned char *)buf)[i];
  return sum;
}
