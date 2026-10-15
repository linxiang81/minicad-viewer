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
| 平台 | **仅 Android**（iOS 不支持该能力，入口永不出现）⚠️ **该表述已被实测推翻，见下方 R5** |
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
- ✅ **Android 真机已复验**（V2458A / Android 16 / 微信 8.0.79 / 体验版）：R3 修复后
  能进到 viewer 并触发内核加载，说明「无限重定向」已消除（下方 R4 即其后暴露的新问题）

---

## R4 — 2026-10-15 · 从聊天打开报 `pkg-cad/occt-primary.wasm.br load wasm failed`（冷启动专属）

### 现象与取证（Android / V2458A / 体验版，同一次真实打开）

```
stage=placeholder-ns   category=init   format=step   bridgeReady=false
fatal=split instantiate failed: all paths failed:
      pkg-cad/occt-primary.wasm.br=>load wasm failed! | /pkg-cad/occt-primary.wasm.br=>load wasm failed!
```

文件：`…_m.STEP`，616KB。注意文件名是**大写 .STEP**，`detectFormat` 已做小写化，
格式识别不是原因。

### 根因：pkg-cad 只挂在 welcome 的 preloadRule 上

- `app.json`：`pkg-cad` 仅在 `preloadRule.pages/welcome/index` 里；
- 代码里只有 `ensurePkgStep()` / `ensurePkgDwg()`，**没有 `ensurePkgCad()`**；
- viewer 的 STEP 分支直接实例化 primary → `pkg-cad/occt-primary.wasm.br` 从未下载。

从聊天冷启动直进 viewer 时，页面栈里**从未出现 welcome** ⇒ preloadRule 不触发。
从首页进则一切正常（preloadRule 已把 pkg-cad 拉下来）——这个「只差入口」的差异
正是它长期没被发现的原因。

### 为什么不能靠 preloadRule 解决

1. 平台约束 #9：同一 preloadRule 的所有分包总和 ≤2MB，而 pkg-cad 自己就 1801KB；
2. preloadRule 是「进入页面后**空闲时**静默下载」，不保证在 viewer 加载内核之前完成。

### 修复

- `app.js`：新增 `ensurePkgCad()` 与 `warmupPkgCadByNavigation()`，**分工与 pkg-step 不同**
  （见下）；`notifyPkgCadReady()`。
- `pkg-cad/pages/warmup/index.js`：原本只是静态页，现在 onLoad 回调放行、onReady 自动返回。
  ⚠️ 这个 onLoad 不能删——它是冷启动路径唯一的「分包已激活」信号。
- `pages/viewer/index.js`：STEP/BREP 分支在**第一次 `ensureReady` 之前**调 `ensurePkgCad()`；
  实例化失败后才调 `warmupPkgCadByNavigation()`。
- `core/worker-tests.js` 的 `createReadyBridge`：同样按此分工（约束 #13：任何自建桥的地方都要兜底）。

**为什么 `ensurePkgCad` 不能照抄 `ensurePkgStep`**（本轮真踩了两次）：

| | pkg-step | pkg-cad |
|---|---|---|
| 在 preloadRule 里 | ❌ 否 | ✅ 是（挂 welcome） |
| 首页路径下 `loadSubpackage` | 真能成功 | **必然失败**（重复加载已加载分包） |
| 因此 | 导航兜底可挂在 fail 上 | **前置检查里绝不能有任何跳转** |

`ensurePkgCad` 一级 `loadSubpackage` **失败也只 resolve**（不导航、不 reject）；
真正的激活动作交给 `warmupPkgCadByNavigation()`，且只在 Worker 实例化失败后调用。

踩坑证据（自动化日志）：

```
navigateTo with an already exist webviewId 9
load.ok {..., "initMs":13188}     ← 修前
load.ok {..., "initMs": 2058}     ← 修后
SUMMARY 0/10 → 10/10
```

第一版无条件 `navigateTo`；第二版把导航兜底挂在 `loadSubpackage` 的 fail 上——
两者都会让**每次** STEP 加载都白跳一页，把占位页压到正在加载的 viewer 之上。

### 回归守卫（`tools/unit-test.cjs` 的 `R-CAD` 组，12 项）

- 替身让**首次实例化因未激活而真的失败**（模拟器上分包文件在本地磁盘上，第一级必成功）；
- 钉住**机制**而非「函数出现过」：`ensurePkgCad` 函数体内**不得出现 `navigateTo`**，
  且 `loadSubpackage` 失败时导航次数必须为 0。
  （第一版的守卫只断言「ensurePkgCad 被调用过」⇒ 漏掉了这个 bug。）

### 验证状态

- `node tools/unit-test.cjs` → **374 passed, 0 failed**
- `node tools/product-automator.cjs` → **10/10 PASS**，STEP `initMs` 2058ms，无多余导航
- ✅ **真机已复验**（2026-10-15 用户确认，Android + iOS 体验版均可从聊天素材打开）——见 R5。
- ⚠️ 大写 `.STEP` 后缀在真机上的表现已随该次实测确认**可正常打开**
  （`detectFormat` 已小写化）；但微信侧 MimeType 映射仍只有 `.stp` 的官方记载，
  见下方备注。

### 备注：官方 MimeType 表

微信文档的 MimeType 对照表里 `application/step` 对应的是 **.stp**，不是 `.step`。
`app.json` 只声明了 `application/step` 与 `application/dxf`。若线上出现的是
`.step` 后缀却仍能拉起小程序，说明走了别的匹配路径，值得确认声明是否覆盖
实际要用的后缀（这与 R3/R4 两个缺陷无关，尚未处理）。

---

## R5 — 2026-10-15 · iOS 已支持聊天素材打开 + 体验版/正式版肉眼无法区分

### 平台能力：iOS 现已支持（推翻本文件此前的记载）

**实测（用户，2026-10-15）**：iPhone 上从聊天 → 更多打开方式 → 选「数模快读」，
入口正常出现、可打开。⚠️ 微信官方文档至今仍写「支持平台：Android」——
检索多轮**未找到** iOS 已支持的官方声明（文档未更新，或存在灰度）。

⇒ **以实测为准**：R3/R4 都必须考虑 iOS，不能因为文档写 Android 就跳过。

### 体验版双端回归通过（2026-10-15 收尾）

用户确认：**体验版在 Android 与 iOS 上均可从聊天素材打开 STEP**。
即 R3（无限重定向）、R4（pkg-cad 冷启动）、R5（iOS 闪烁）三处修复在两端均已闭环。

⚠️ 本条是**用户肉眼确认的可用性**，不含错误 JSON / stage 取证。
若后续再出现问题，仍需先取 `stage=…/fatal=…` 再动代码——
R3 的 `_enterScanned` 已经回归过一次，缺日志时不要猜改。

### 附带问题：iOS 的入口列表只给一个图标，体验版与正式版无法区分

- Android：列表里能看到**多个同名图标**（体验版、正式版各一）——至少能看出有两条；
- iOS：**只有一个图标**，肉眼看不出它指向体验版还是正式版。

风险：「以为在验体验版、实际验的是正式版」极易发生且**不易察觉**——因为两版行为
可能一致也可能不一致，验错了不会报错，只会得到「无法复现 / 莫名好了」的困惑结论。

### 处置：加运行版本水印（`core/debug.js` 的 `versionBadge()`）

读 `wx.getAccountInfoSync().miniProgram.envVersion`，在**首页与 viewer 都**渲染：

| env | 显示 |
|---|---|
| `develop` | 「开发版」蓝色标签 |
| `trial` | 「体验版」琥珀色标签 |
| `release` | **完全不渲染**（⚠️ 用户明确要求，见下方变更） |
| 取不到 | 不显示（**不得**回退成某个版本，那会误导） |

⚠️ **两处都要挂**：从聊天素材打开是**直进 viewer** 的，根本看不到首页水印。
只做首页等于没做。

### 变更（2026-10-15，用户二次要求）：正式版不留任何标记

初版设计是「`release` 显示绿色『正式版』」。用户明确否决：**正式版连『正式版』三个字
都不要显示，完全不做额外标记**；只有体验版为了测试区分才显示，另外给开发版补上
「开发版」。

理由成立：正式版是客户真实使用的界面，任何内部标记都不该出现在那里。
水印的目的是**验证时防串版**，不是给客户看的版本声明。

⇒ 实现改为 `release` 返回空对象、不渲染；`develop` 从「不显示」改为显示「开发版」，
让三种形态互可辨。样式里 `.verbadge.release` 规则一并删除（正式版不渲染，
留着就是误导）。

⚠️ 这条需求有个陷阱值得记：**不能靠改文案绕过**，必须真的不渲染——
若实现成「release 时文案置空但节点仍在」，界面上仍会留一个空标签/占位。
守卫因此同时断言「返回空 text+空 tone」与「return 语句里不出现正式版文案/tone」。

### 验证

- `node tools/unit-test.cjs` → **391 passed, 0 failed**（`R-VER` 组扩到 12 项）
- `node tools/product-automator.cjs` → **10/10 PASS**（含 FORWARD PASS）
- `node tools/badge-automator.cjs` → **14/14 PASS**（见下方「模拟 release」，**不用上线即可验正式版**）
- ✅ **反向验证过守卫有效**：临时把 `release → 正式版` 加回去，
  4 条 `R-VER` 断言同时报警（行为层 1 条 + 源码层 3 条），随后已恢复。

### 正式版怎么验：`mockWxMethod` 模拟 release（不必上线）

正式版只有上线才能打开，等于把验收推迟到不可回滚的时刻。解法是
**automator 的 `mockWxMethod`**：把 `wx.getAccountInfoSync` 整体替换成任意返回值，
于是在开发者工具里就能逐个模拟 develop / trial / release / 取不到。

```bash
node tools/badge-automator.cjs     # 14/14，落盘 logs/badge-simulator.json
```

实测结论（模拟器，非上线）：

| envVersion | welcome data | welcome DOM `.verbadge` | viewer |
|---|---|---|---|
| `develop` | 「开发版」 | 1 | 「开发版」 |
| `trial` | 「体验版」 | 1 | 「体验版」 |
| **`release`** | **`null`** | **0** | **无** |
| 取不到 | `null` | 0 | 无 |

⇒ **正式版界面确实没有任何版本标记**，且不只是「文案为空」——
DOM 里 `.verbadge` 节点数为 **0**，连空标签/占位都没有（`wx:if="{{verBadge}}"` 真的不渲染）。

⚠️ **两层断言缺一不可**：只查 `data.verBadge` 证明不了「界面上没有残留占位」。
本项目专门防过「文案置空但节点仍在」这个坑，所以脚本同时查
① `data.verBadge`（函数层）与 ② DOM 节点数（渲染层）。
⚠️ **两页都要验**：从聊天素材打开是**直进 viewer** 的，只验首页等于没验到真正
会出问题的那一页 —— 脚本因此对四个环境都各查了 welcome 与 viewer。

⚠️ 模拟器验的是**渲染结果**，验不了**真机观感**（深/浅色对比度、是否遮挡顶栏）。
后者仍需真机确认，但那是体验版/开发版的事；正式版「有没有标记」已经不必等上线了。
- ⚠️ 真机观感（develop/trial 水印在深/浅色下的对比度、是否遮挡顶栏）需真机确认。
- ⚠️ **正式版必须人肉确认一次**：界面上确实没有任何版本标记。
  单测能证明「不渲染」，但证明不了「看起来干净」。


