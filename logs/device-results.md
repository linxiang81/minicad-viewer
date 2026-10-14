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

---

## R2 — 聊天素材打开（supportedMaterials）机制修正

官方文档：<https://developers.weixin.qq.com/miniprogram/dev/framework/material/support_material.html>

### 硬性平台约束（决定了"为什么看不到本小程序"）

| 约束 | 内容 |
|---|---|
| 平台 | **仅 Android**（iOS 不支持该能力，入口永不出现） |
| 客户端 | 文件打开小程序需**微信 8.0.0+** |
| 生效版本 | **开发版/预览版不生效**；必须**上传为体验版或发布上线**后才出现入口 |
| 用户前提 | 用户需**曾经使用过该小程序**（体验版入口独立展示） |
| 声明方式 | app.json `supportedMaterials`，`materialType` 必须是微信支持的 MimeType |
| 审核 | 提审时会审核 supportedMaterials 是否合规；功能与素材无关/过于简单会被拒 |

### 微信官方支持的 MimeType（与本产品相关）

| materialType | 后缀 | 本产品 |
|---|---|---|
| `application/step` | .stp | ✅ 已声明 |
| `application/dxf` | .dxf | ✅ 已声明 |
| `application/acad` | .dwg | ✗ 产品不支持 DWG |
| `application/*` | 通用文件 | ⚠️ 未声明（会覆盖 STL/BREP/glTF，但也会对所有 application/* 文件出现入口，审核有风险） |

### 启动参数（原先实现有误）

打开时**不是** `options.path`，而是场景值 **1173**，启动参数中与 `query` 同级有
`forwardMaterials: [{type, name, path, size}]`。

已修复：`app.js` 捕获 `forwardMaterials` → viewer 消费 → 落盘 USER_DATA_PATH + 写入历史 + 标注来源「聊天文件」。

### 验证

- 自动化 `node tools/product-automator.cjs` → **8/8 全项 ALL PASS**，其中 `FORWARD PASS`
  （注入 forwardMaterial → 落盘 → 加载成功 12 三角面，source=聊天文件）
- 首页保留 dev 入口「模拟聊天转发（dev）」可随时复验该链路
- ⚠️ 上面这条 `FORWARD PASS` **只验了注入 `globalData.forwardMaterial` 的那一条路径**。
  模拟器里 `wx.getEnterOptionsSync()` 返回普通场景、不含 `forwardMaterials`，
  所以 **`consumeForwardMaterial` 的进入参数兜底分支在模拟器上恒返回 null、零覆盖**。
  下面 R3 的 bug 正是从这条零覆盖的分支里长出来的。

### 真机验证步骤（需体验版）

1. 开发者工具「上传」代码 → 微信公众平台把该版本设为**体验版**（或发布上线）
2. Android 手机（微信 8.0.0+）先打开一次该小程序（满足"曾使用过"）
3. 聊天中长按 `.stp` / `.dxf` 文件 → 用其他应用打开 → 列表中应出现「数模快读」

---

## R3 — 2026-10-14 · 聊天打开后空白页 + ⋯ 菜单点不开（无限 redirectTo）

### 用户症状（Android，真机真实启动参数）

从微信聊天点 `.step` → 更多打开方式 → 选「数模快读」后：

- 启动即**空白页**，不显示加载层也不显示错误页；
- 点右上角原生 ⋯ **下拉菜单弹不出来**，也回不到小程序首页；
- 再点一次 ⋯，屏幕下方能看到弹窗**突现又缩回**的动画。

### 根因：进入参数兜底分支把同一份数据反复交付 → 页面无限重建

`app.js` 的 `consumeForwardMaterial()` 有一个兜底分支，每次调用都重读
`wx.getEnterOptionsSync()`。该 API 在整个会话里返回的是**同一份**「本次启动」进入参数：

1. `viewer.onLoad` 消费一次 → 准备文件；
2. `viewer.onShow` 紧接着又消费一次 → **兜底又返回同一个文件** → 触发 `wx.redirectTo`；
3. 新页面 `onLoad` 又消费到 → 新页面 `onShow` 又 `redirectTo` → **永不停止**。

三个症状全部对上：页面被持续重建 ⇒ 空白；原生视图不停拆建 ⇒ ⋯ 弹层刚弹出就被销毁
（弹窗突现又缩回）、且每次重建都把页面栈弹回入口 ⇒ 回不到首页。

### 修复

- `app.js`：`consumeForwardMaterial` 加 `_enterScanned` 闸，**进入参数兜底只补一次**。
  闸只拦兜底，**不拦** `globalData.forwardMaterial`——后者是**事件驱动**的
  （每次 `App.onShow` 打开新文件都写入一条新记录），必须照常交付。
  ⚠️ 第一版把闸放在最前面（连 `globalData` 那条一起拦），结果是第二次从聊天打开
  文件被静默吞掉，`product-automator` 直接 `FORWARD FAIL: page destroyed` —— 已修正。
- `pages/viewer/index.js`：`onShow` 增加同文件去重（`this.forward.tempPath === fm.path`），
  挡住 `onLoad`→`onShow` 对同一条记录的二次重建。

### 回归守卫（`tools/unit-test.cjs` 的 `R-FWD` 组，7 项）

替身让兜底分支**真的命中**：注入「`App.onShow` 没捕获、只有 `getEnterOptionsSync` 里有
`forwardMaterials`」的进入参数——也就是真机冷启动那一种。仅跑模拟器的 `FORWARD PASS`
测不到（见上）。守卫同时覆盖「闸不得吞掉后续事件转发」这条反向约束。

### 验证状态

- `node tools/unit-test.cjs` → **362 passed, 0 failed**
- `node tools/product-automator.cjs` → 9 个格式 + FORWARD 全过
- ⚠️ **iOS/Android 真机的 scene=1173 冷启动尚未复验**（按 AGENTS §6，真机未跑一律记「未验证」）。


