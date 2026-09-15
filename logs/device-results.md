# 数模快读 · 真机验证记录

## R1 — 2026-09-15 · 示例模型加载（Android + iOS）

| 项 | 内容 |
|---|---|
| 平台 | Android 微信 + iOS 微信（用户实测） |
| AppID | touristappid |
| 基础库 | 2.27.3（project.config.json） |
| 用例 | 首页四个示例模型：方盒 STEP / 方盒 BREP / 复合体 STEP / 方盒 STL |
| 结果 | **STEP / BREP / STL 三种格式全部加载成功**（双端） |

### 首轮失败与修复（重要教训）

| 轮次 | 现象 | 根因 | 修复 |
|---|---|---|---|
| 第 1 轮 | 真机 **STL 成功**，**STEP/BREP 失败**（提示"处理模型时出错"）；模拟器全通过 | STL 走主线程；STEP/BREP 走 Worker。Worker 通信用了 `postMessage(msg, transferList)` 传 `ArrayBuffer` —— 该组合 **POC 从未验证**（POC 只传字符串）。真机 worker 通道对二进制/transfer 的处理与模拟器不同 | STEP/BREP 改为 `readFile(utf8)` 读出文本、`postMessage` **直传字符串**（POC 已验证路径）；移除强制导航预热的等待，改为 init 失败时一次性兜底重试 |

- 复现结论：**模拟器 ≠ 真机**（AGENTS §6 的原话再次成立）。凡 POC 未在真机跑过的通信路径，都必须在真机复验。
- 诊断增强已入库：worker fatal 使用 `error` 字段曾被 bridge 吞掉 → 已兼容 `message`/`error`，
  错误页可「复制详情」（`stage / format / wire / bridgeReady / fatal / raw`）。

### 尚未在真机验证（下一轮需要）

| 项 | 说明 |
|---|---|
| 阶段5 新格式 | **DXF（2D 正交视图）/ glTF / GLB** 已实现并在模拟器 7/7 通过，需真机复验（DXF 的正交相机是新的设备风险点） |
| 真实大模型 | 示例件仅 1.5–32KB；需用**真实 STEP 文件**测首屏耗时、内存峰值、是否崩溃 |
| 聊天打开 | F1.1/F1.2 `supportedMaterials`（需从微信聊天长按 .stp/.step/.stl/.dxf/.glb 用「数模快读」打开） |
| 测量精度 | F5.5 与 SolidWorks 误差 < 0.1%（需已知尺寸的真实零件） |
| 选边响应 | F5.1 ≤200ms（大模型线段多时） |
| 历史/离线 | 杀进程后从历史打开、断网打开 |

### 阶段 5 完成（模拟器证据）

- 自动化 `node tools/product-automator.cjs` → **7/7 全项 ALL PASS**（box.step / box.brep / compound.step / box.stl / plan.dxf / box.gltf / box.glb）
- 单元 `node tools/unit-test.cjs` → **29/29**（新增 DXF 实体与 bbox、glTF/GLB 三角面/顶点/bbox）
- 修复真实渲染 bug：`computeVertexNormals` 早于 `setIndex` → 索引几何（未导出 NORMAL 的 glTF）渲染成纯黑；
  由渲染探针的中心像素 `[0,0,0]` 发现，修复后为 `[188,212,237]`

