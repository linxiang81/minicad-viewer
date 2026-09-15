# P0.5 真机验证结果（拆分模式：primary=BREP核心 / secondary=STEP闭包）

> 形态：pkg-cad/occt-primary.wasm.br（1,807.8 KB）+ pkg-step/occt-secondary.wasm.br（897.4 KB）
> + 主包 workers/lib/glue.js（285 KB）+ workers/split-run.js
> ABI：JS 创建 shared globals（Gate 0.5）+ 共享 table（placeholder 经表转发）

## 矩阵

| 环境 | 结果 | 实例化 | placeholder 转发 | 解析 | 测量 | 误差 |
|---|---|---|---|---|---|---|
| DevTools 模拟器 | **PASS 8/8** | 1793 ms | 0 | 488 ms | 437 ms | 0 |
| **Android 16 / 微信 8.0.78 / SDK 3.17.3 / V2458A** | **PASS 8/8** | **160 ms** | 0 | 432 ms | 295 ms | **0** |
| **iOS 26.6.2 / 微信 8.0.76 / SDK 3.17.2 / iPhone 13 mini** | **PASS 8/8** | **114 ms** | 0 | 7117 ms | 7826 ms | **0** |

## 逐件（iOS）

| 文件 | 方法 | 解析 | 测量 | 误差 |
|---|---|---|---|---|
| box.step | importStep | 1213 ms | 279 ms | 0 |
| cylinder.step | importStep | 322 ms | 207 ms | 0 |
| filletbox.step | importStep | 3515 ms | 3008 ms | 0 |
| compound.step | importStep | 1888 ms | 532 ms | 0 |
| box.brep | fromBREP | 23 ms | 206 ms | 0 |
| cylinder.brep | fromBREP | 8 ms | 199 ms | 0 |
| filletbox.brep | fromBREP | 108 ms | 2995 ms | 0 |
| compound.brep | fromBREP | 40 ms | 400 ms | 0 |

## 结论

**STEP 与 BREP 双路径在 Android / iOS 真机均数值正确（误差 0）**，
且使用 **iOS 可用的跨模块 ABI**（JS 创建 mutable Global + 共享 table；不依赖 WASM 导出全局）。
`placeholderCalls = 0` → 运行时零 JS 跳板开销。

**性能注记**：iOS 解析/网格化明显慢于 Android（7117ms vs 432ms）——
JSC 与 V8 的差距 + 首次运行 JIT 预热；生产需评估（可选 JSPI / 更优 split 粒度）。

## 两个新平台约束（本轮发现）

1. **同一条 `preloadRule` 的所有分包总和 ≤ 2MB**（错误码 80058）
   → 两包合计 2703 KB 被拒；修复：只预下载 pkg-cad，pkg-step 按需（导航触发下载）
2. **iOS 运行时不接受 `Proxy` 作为 imports 对象**（`missing import function`）
   → placeholder 命名空间必须用预填充的普通对象（1..21095 共 21,096 键）
