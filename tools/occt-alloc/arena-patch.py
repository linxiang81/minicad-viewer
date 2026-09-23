#!/usr/bin/env python3
"""
arena-patch.py — 把 OCCT Standard::Allocate/Free/Reallocate/AllocateOptimal 的
#else（非 FLEXIBLE，实际生效）分支改为 free-list arena 分配器。

背景：OCCT_MMGT_OPT_FLEXIBLE 未定义，Standard.cxx 里 Standard_MMgrRaw 类
被编译掉；真正生效的是 Standard::Allocate 等 4 个函数的 #else 直连
calloc/free/realloc/malloc。iOS STEP 解析死亡的根因是每实体几十次的
malloc 系统调用（GL13035 实测 import 280 万次）。arena 把这些折叠为
数百次 1MB slab。

设计（free-list bump arena）：
  - 每块布局：[8B roundedSize header][数据，8 字节对齐]；
  - Allocate：优先从对应尺寸桶的 LIFO free-list 弹出（复用旧块，需清零，
    与原 calloc 语义一致）；否则从当前 slab bump；
  - AllocateOptimal：同上但不清零；
  - Free：按 header 尺寸压回桶（≤2040B）或大块链；
  - Reallocate：新分配 + memcpy(min(旧,新)) + 旧块压回桶；
  - slab 用真实 malloc（每次 1MB —— 系统级计数只看这些）；
  - Purge 保持 no-op：slab 在 Worker terminate（wasm 实例销毁）时释放。
  - churn 诊断的「200k 分配释放零堆增长」断言依然成立（free-list 复用）。
  - Golden 不受影响：分配策略不改几何，只改内存管理。
"""
import sys, re

p = sys.argv[1] if len(sys.argv) > 1 else 'occt/src/FoundationClasses/TKernel/Standard/Standard.cxx'
s = open(p).read()

if 'occtArenaAlloc' in s:
    print('already patched (active path)')
    sys.exit(0)

# ── 1) 在 OCCT_MMGT_OPT_FLEXIBLE 主块结束后注入 arena 实现 ──
ARENA_IMPL = r'''
//=======================================================================
// free-list bump arena（iOS 分配次数削减；tools/occt-alloc/arena-patch.py 注入）
// 布局：[4B magic][4B roundedSize][data 8B aligned]；slab=1MB 链表；
// Free/Reallocate 对 magic 不符的指针回退真实 free()/realloc()
// （兼容 AllocateAligned 等真实 malloc 族指针混入 Standard::Free 的路径）
//=======================================================================
namespace {
const size_t OCCT_ARENA_SLAB = 1u << 20;
const unsigned OCCT_ARENA_MAGIC = 0xA11CE001u;
void*  occtArenaSlabs     = 0;   // slab 链表头（每块前 8B = next）
char*  occtArenaBump      = 0;
size_t occtArenaRemaining = 0;
void*  occtFreeHeads[256];       // 桶：rounded 8..2040B（index=rounded/8-1）
void*  occtFreeBig        = 0;   // ≥2048B 的 LIFO（同尺寸链查找）

inline size_t occtArenaRound (const size_t n) { return (n + 7u) & ~(size_t)7u; }
// 块布局：[hdr+0]=magic [hdr+4]=rounded [hdr+8]=data。从 data 看：magic 在 d-8，rounded 在 d-4。
inline bool   occtArenaMine (const void* d)
{
  return d && ((const unsigned*)d)[-2] == OCCT_ARENA_MAGIC;
}
inline size_t occtArenaHdr (const void* d) { return ((const unsigned*)d)[-1]; }

void* occtArenaAllocRaw (const size_t n)
{
  const size_t rounded = occtArenaRound(n ? n : 1);
  if (rounded < 2048)
  {
    const size_t bucket = (rounded >> 3) - 1;
    if (occtFreeHeads[bucket])
    {
      char* p = (char*)occtFreeHeads[bucket];
      occtFreeHeads[bucket] = *(void**)p;
      return p;
    }
  }
  else
  {
    void** prev = &occtFreeBig;
    while (*prev)
    {
      char* cand = (char*)*prev;
      if (occtArenaHdr(cand) == rounded)
      {
        *prev = *(void**)cand;
        return cand;
      }
      prev = (void**)*prev;
    }
  }
  const size_t total = 8 + rounded;
  if (total > occtArenaRemaining)
  {
    const size_t slabData = total > OCCT_ARENA_SLAB ? total : OCCT_ARENA_SLAB;
    char* slab = (char*)malloc(slabData + 8);
    if (!slab) throw Standard_OutOfMemory("occtArenaAlloc: slab malloc failed");
    *(void**)slab = occtArenaSlabs; occtArenaSlabs = slab;
    occtArenaBump = slab + 8; occtArenaRemaining = slabData;
  }
  char* hdr = occtArenaBump;
  occtArenaBump += total; occtArenaRemaining -= total;
  ((unsigned*)hdr)[0] = OCCT_ARENA_MAGIC;
  ((unsigned*)hdr)[1] = (unsigned)rounded;
  return hdr + 8;
}

void occtArenaFreeRaw (void* p)
{
  if (!p) return;
  if (!occtArenaMine(p)) { free(p); return; }   // 非 arena 指针 → 真实 free
  const size_t rounded = occtArenaHdr(p);
  if (rounded < 2048)
  {
    const size_t bucket = (rounded >> 3) - 1;
    *(void**)p = occtFreeHeads[bucket]; occtFreeHeads[bucket] = p;
  }
  else { *(void**)p = occtFreeBig; occtFreeBig = p; }
}
} // namespace
'''

anchor_impl = 'Standard::AllocatorType Standard::GetAllocatorType()'
if anchor_impl not in s:
    print('FATAL: GetAllocatorType anchor not found'); sys.exit(1)
s = s.replace(anchor_impl, ARENA_IMPL + '\n' + anchor_impl, 1)

# ── 2) Allocate 的 #else 分支：calloc → arena（清零，保持 calloc 语义）──
old_alloc = r'''#else
  void* aPtr = calloc(theSize, sizeof(char));
  if (!aPtr)
  {
    throw Standard_OutOfMemory("Standard_MMgrRaw::Allocate(): malloc failed");
  }
  return aPtr;
#endif // OCCT_MMGT_OPT_FLEXIBLE
}'''
new_alloc = r'''#else
  void* aPtr = occtArenaAllocRaw(theSize);
  if (!aPtr)
  {
    throw Standard_OutOfMemory("Standard_MMgrRaw::Allocate(): malloc failed");
  }
  memset(aPtr, 0, theSize);
  return aPtr;
#endif // OCCT_MMGT_OPT_FLEXIBLE
}'''
if old_alloc not in s:
    print('FATAL: Allocate #else branch not found'); sys.exit(1)
s = s.replace(old_alloc, new_alloc, 1)

# ── 3) AllocateOptimal 的 #else 分支：malloc → arena（不清零）──
old_opt = r'''#elif defined OCCT_MMGT_OPT_TBB
  return scalable_malloc(theSize);
#else
  return malloc(theSize);
#endif
}'''
new_opt = r'''#elif defined OCCT_MMGT_OPT_TBB
  return scalable_malloc(theSize);
#else
  return occtArenaAllocRaw(theSize);
#endif
}'''
if old_opt not in s:
    print('FATAL: AllocateOptimal #else branch not found'); sys.exit(1)
s = s.replace(old_opt, new_opt, 1)

# ── 4) Free 的 #else 分支：free → arena 桶回收 ──
old_free = r'''#elif defined OCCT_MMGT_OPT_TBB
  scalable_free(theStorage);
#else
  free(theStorage);
#endif
}'''
new_free = r'''#elif defined OCCT_MMGT_OPT_TBB
  scalable_free(theStorage);
#else
  occtArenaFreeRaw(theStorage);
#endif
}'''
if old_free not in s:
    print('FATAL: Free #else branch not found'); sys.exit(1)
s = s.replace(old_free, new_free, 1)

# ── 5) Reallocate 的 #else 分支：realloc → arena 新分配 + memcpy + 旧块回收 ──
old_re = r'''#else
  void* aNewStorage = (void*)realloc(theStorage, theSize);
  if (!aNewStorage)
  {
    throw Standard_OutOfMemory("Standard_MMgrRaw::Reallocate(): realloc failed");
  }
  return aNewStorage;
#endif
}'''
new_re = r'''#else
  if (!theStorage) return Standard::Allocate(theSize);
  if (!occtArenaMine(theStorage))   // 非 arena 指针（如 AllocateAligned）→ 真实 realloc
  {
    void* aNewStorage = (void*)realloc(theStorage, theSize);
    if (!aNewStorage)
    {
      throw Standard_OutOfMemory("Standard_MMgrRaw::Reallocate(): realloc failed");
    }
    return aNewStorage;
  }
  const size_t anOldRounded = occtArenaHdr(theStorage);
  void* aNewStorage = occtArenaAllocRaw(theSize);
  if (!aNewStorage)
  {
    throw Standard_OutOfMemory("Standard_MMgrRaw::Reallocate(): realloc failed");
  }
  const size_t aCopy = anOldRounded < theSize ? anOldRounded : theSize;
  memcpy(aNewStorage, theStorage, aCopy);
  occtArenaFreeRaw(theStorage);
  return aNewStorage;
#endif
}'''
if old_re not in s:
    print('FATAL: Reallocate #else branch not found'); sys.exit(1)
s = s.replace(old_re, new_re, 1)

open(p, 'w').write(s)
print('patched: Standard::Allocate/AllocateOptimal/Free/Reallocate -> free-list arena')
