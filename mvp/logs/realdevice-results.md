# 真机验证结果（用户回传汇总）

> 变体：**BREP-only**（pkg-cad 1.62MB / occt.wasm.br 1.47MB）
> 构建：`-fexceptions -Os -ffunction-sections -fdata-sections` / `-Oz` 链接 / `-sDYNAMIC_EXECUTION=0` / `-sTEXTDECODER=1` / `-Wl,--gc-sections`
> glue：WXWebAssembly 路径式 + worker `self.location` 守卫

## 矩阵

| 环境 | V0 探针 | G2（BREP 4 件） | G3 Worker |
|---|---|---|---|
| DevTools 模拟器（2.02.2608070 / lib 2.27.3） | 7/7 特性 PASS + 1 边界信息 | 4/4 PASS（误差 0；解析 29-35ms / 测量 238-267ms） | 4/4 PASS（实例化 764-970ms） |
| **Android 真机**（微信 8.0.25+） | **通过** | **通过** | **通过** |
| **iOS 真机** | **第 2 项（tailcall）致微信进程崩溃** | **4/4 通过** | **通过** |

## 迭代过程（均为"模拟器通过 / 真机失败"）

1. **首次真机预览**：`subpackage /pkg-cad/ source size 2771KB exceed max limit 2048KB`
   → 即 STEP+BREP 全量变体超限（G1 FAIL 的平台级实证）
   → 切 BREP-only 变体（1.62MB）后预览成功

2. **第二次真机（Android）G2**：`TextDecoder is not defined`
   → 根因：`-Oz` 构建下 `TEXTDECODER` 默认=2（假定 TextDecoder 存在）；真机 appservice 无该全局
   → 修复：`-sTEXTDECODER=1`（含 JS 逐字节兜底）

3. **第三次真机（iOS）V0**：跑到第 2 项（tailcall）**整个微信崩溃**
   → 根因：iOS JSC 不支持 `return_call` 且**非优雅报错而是硬崩溃**
   → 处置：探针加 `skipPlatforms:['ios']`；并新增**结果落盘**（每项写 storage，崩溃后可恢复）
   → 重要含义：upstream 基线的 `-mtail-call` 若保留，iOS 必崩 —— 证明"flags 保守化"是 iOS 可用的必要条件

## 关键结论

- **G2/G3 双端真机通过** → OCCT wasm 功能可行性**已实证**
- **iOS 崩溃级风险 1 项**（`return_call`）→ 构建必须不含 tail-call（当前已满足）
- **真机差异 2 项**（TextDecoder、fs 行为）→ 均已修复/兜底
- **G1**：STEP+BREP 全量双端均不可行（模拟器受 2MB 分包限、真机上传被拒）；BREP-only 双端可行
