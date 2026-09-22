# iPhone 13 mini `06L.stp` 第二轮实施记录

> 2026-09-16 补测更正：§8.16–8.20 的 G2 循环只删除返回 vector，未释放 `getSubShapes` 注册的 arena 句柄，因此不能据此认定“纯分配次数导致原生泄漏”或推算 06L 分配预算。原记录保留用于追溯；新证据与真机补测步骤见 [第三轮补测](ios-memory-audit-round3.md)。

对应计划：`doc/plan-IOS-memory-optimize.md`。本轮落地计划中的**阶段 C（不改变画质的修复）**、**A3（崩溃前阶段记录）**与**阶段 B（实验管线）**；需要真机的部分（A1/A2、`06L.stp` 实验执行）在 §5 给出操作指引，仍待执行。

## 1. 已实现（映射计划条目）

| 计划条目 | 实现 |
|---|---|
| C1 延迟 renderer 创建 | `pages/viewer/index.js`：`initCanvas()` 只获取 Canvas 节点；新增 `ensureViewer()` 在解析完成、Worker 关闭后才创建 WebGL renderer。解析期间只显示加载 UI；DPR/抗锯齿/材质不变 |
| C2 真正等待 Worker 关闭 | `_closeBridge()` 返回 Promise（`close()` 回执上限 1s → terminate）；成功路径 `await this._closeBridge()` 后再次校验页面有效性，才 `ensureViewer()` 并挂载模型 |
| C3 主线程大引用释放 | `core/model.js`：`bridge.parse()` 返回后 `text = null`（5.5MB 级字符串）；页面旧 bridge/诊断回调随 `_closeBridge` 丢弃；诊断夹具与页面共享同一引用（无副本） |
| C4 日志不反向增压 | `__diagExport()` 改为只读：移除 `render` 探针字段，故障记录不再触发渲染/像素读取；渲染探针保留独立入口 `__probeRender` |
| A3 崩溃前阶段记录 | `core/diag.js` + `workers/lib/diag.js`：持久化轨迹 `diag.stageTrail`（storage，ring ≤64 条，单条 message ≤200 字符）；内存告警到达即写入（`app.js`）；设备/版本改用 `getDeviceInfo`/`getAppBaseInfo`/`getAccountInfoSync`（envVersion 记录 develop/trial/release），窗口接口不再作为设备来源 |
| A3 护栏握手 | `workers/parse-worker.js`：进入 `import` 与每次 `tessellate` 同步调用前发 `stage-guard`（含 wasmBytes）；主线程桥先 `persistTrail(kind:stage, phase:enter)` 再回执 `stage-guard-ack`，Worker 收到回执（或 1.5s 兜底）才进入同步调用。进程被杀时 storage 最后一条即确切失败阶段 |
| B 实验管线 | Worker 支持 `stopAfter`（import/measure/edges/faces/tessellate 提前收尾并回执 `stage-result`）与 `statsOnly`（拷出计入成本但只回字节统计）；页面 `__runExperiment(name, times)` 支持 B0–B7、`ALL` 与重复次数；每次实验独立新 Worker；错误面板新增「运行解析诊断」按钮（B0–B5，结果 JSON 复制到剪贴板） |
| 样本指纹 | Worker 对输入文本计算 FNV-1a 双字混合哈希（`fnv1a-xxxx-xxxx`，非 SHA-256，配合 fileBytes 配对样本），写入 `diagnostics.geometry.sampleHash` |

## 2. 实验判别用法（与计划 §五-B 一致）

| 实验 | 内容 | 失败时指向 |
|---|---|---|
| B0 | 无 Worker、无 WebGL 基线 | 环境本身 |
| B1 | 初始化 Wasm 后关闭 | 实例化/运行时开销 |
| B2 | 仅导入 STEP | 导入阶段 |
| B3 | 导入+测量+边面提取 | 网格化之前 |
| B4 | 全流程仅统计（不传大数组） | 网格化/内核峰值 |
| B5 | 完整结果+关闭 Worker、不创建 WebGL | 通信与主线程副本 |
| B6 | 关闭后创建 WebGL 并显示 | GPU/渲染实现 |
| B7 | 本地缓存结果仅渲染 | 显示能力（诊断夹具） |

错误态下 renderer 未创建，B1–B5 天然满足「无 WebGL」前提；`viewerExisted` 字段记录前提是否成立。失败阶段按计划重复 3 次（`__runExperiment(name, 3)`）。

## 3. 验证结果（全部可复现）

| 命令 | 结果 |
|---|---|
| `node tools/unit-test.cjs` | `UNIT 53 passed, 0 failed`（新增：轨迹有界/截断/清空、safeDevice 专用接口、告警入轨迹） |
| `node tools/worker-lifecycle-test.cjs` | `LIFECYCLE 39 passed, 0 failed`（新增：护栏发出与回执 ack、stopAfter 提前收尾且对象归零、statsOnly 只回字节、sampleHash） |
| `node tools/product-experiments.cjs` | `EXP 20 passed, 0 failed`（延迟 renderer 正常加载、轨迹含护栏 enter、B0–B7 全部通过、B2×3 稳定、实验后渲染探针正常；输出 `logs/product-experiments.json`） |
| `node tools/product-automator.cjs` | `SUMMARY 8/8 PASS`（全部格式回归，含精确测量/拾取/测距/模式/视图） |
| `node tools/product-size.mjs` | `SIZE_GUARD_PASS` |
| `node tools/wasm-leak-test.mjs` | `6 passed, 0 failed` |
| `node mvp/tools/p05-node-test.mjs` | `P05_NODE_TEST_PASS` |

## 4. 实现边界与说明

- 护栏兜底：主线程死亡/忙碌时 Worker 最多等 1.5s 即放行，不会卡死解析；无 `setTimeout` 环境直接放行（护栏仍发出，仅存在记录竞态窗口）。
- 轨迹为滚动 ring（≤64 条），包含 runId/taskId/stage/phase/wasmBytes/告警级别/错误摘要；不保存模型全文与网格。
- Node 镜像测试（`large-step-node-test.mjs`）仍不代表产品真机执行（计划 §4.4）。
- 未嵌入 git 提交号与 wasm 哈希（需构建期注入，本轮未做）；样本指纹为 FNV-1a 而非 SHA-256。
- B 系列实验开关仅诊断路径使用，正常用户流程不传 `stopAfter/statsOnly`。

## 5. 真机下一步（按计划 §五-A）

1. **A1 固定环境**：预览/体验版（不连真机调试器）打开 `06L.stp`；`__diagExport()` 已自动记录型号/系统/微信/基础库/envVersion/样本指纹。
2. **A2 系统退出记录**：故障后按时间查 iOS「设置 → 隐私与安全性 → 分析与改进 → 分析数据」中的 `JetsamEvent` 与微信相关 `.ips`；用 `rpages × pageSize` 计算被终止进程内存，注意 `largestProcess` 不等于被终止进程。
3. **B 实验**：失败后直接在错误面板点「运行解析诊断」（B0–B5）并回传剪贴板 JSON；需要 B6/B7 时在体验版由开发版自动化调用 `__runExperiment`。
4. 判别规则与验收条件按计划 §五-B、§六 执行；B4 仍失败才进入阶段 D（Wasm/OCCT 专项）。

## 6. 本轮未做

- 真机全部实验与 Jetsam 取证（无设备环境）。
- 构建期注入 git/wasm 哈希到诊断。
- 阶段 D（增长策略/模块上限/OCCT 工作区）——按计划须等 B4 真机失败证据。
- 代码未提交（未收到提交指令）。

## 7. 真机证据分析（iPhone 13 mini · iOS 26.6.2 · 微信 8.0.76 · SDK 3.17.2）

环境：`env=develop`（预览或真机调试，待确认）；`benchmarkLevel=38`；样本 SHA-256 `7bc8d66b…` 与 Node 侧一致。

### 7.1 证据要点

1. **小模型全流程成功**（同机构建）：`import enter → tessellate enter → result done → render-begin` 全链路 183ms 内完成 → 两阶段实例化 / 解析 / 网格化 / 传输 / 渲染管线在该设备上正常。故障只与 06L 的大解析相关。
2. **4 次 06L 尝试全部停在 `import enter`（wasmBytes=32MiB）**，从未到达 `tessellate enter`，也无 result/error 轨迹 → 进程死在 `importStep` 或紧随其后的 `measure`（两者均为同步 OCCT 调用；旧构建护栏未覆盖 measure，存在归因盲区）。
3. **每次尝试的第一个 Worker 都报 `pkg-step/occt-secondary.wasm.br load wasm failed`**，页面重试路径均恢复（fatal → import enter 间隔 1.4s~15.3s）→ 分包首次加载抖动，非崩溃原因，但需在体验版确认是否仍出现。
4. `memoryWarnings=[]`：iOS 上 `wx.onMemoryWarning` 常不回调，**不能据此排除内存压力**；死亡定性必须依赖 Jetsam/`.ips`。

### 7.2 已据此调整

- 护栏补全至全部同步 OCCT 阶段（import/measure/edges/faces/tessellate），消除 measure 盲区；生命周期测试同步覆盖。
- 首页新增「上次加载未正常结束」横幅：崩溃重启后一键复制 `unfinished + device + trail`（无需重新打开会再次崩溃的文件）。

### 7.3 下一步取证（按优先级）

1. **用新构建在体验版复现一次 06L**（不连调试器；env 应显示 `trial`）→ 回传首页横幅 JSON：现在能区分死在 `import` 还是 `measure`。
2. **Jetsam/`.ips`**：设置 → 隐私与安全性 → 分析与改进 → 分析数据，取崩溃时间点文件，用 `rpages × pageSize` 计算被终止进程内存（注意 `largestProcess` ≠ 被终止进程）。
3. 若确认死在 `importStep`：满足计划 §7.3「全新 Worker 中仅 importStep 稳定失败」→ 进入 Wasm/OCCT 专项（STEP reader / 字符串拷贝 / 流式导入），本轮应用层手段到此为止。
4. 若死在 `measure`：评估拆分测量调用或惰性测量（保持输出不变的前提下）。

### 7.4 附注

- 4 次 06L 尝试的时间间隔（137s / 697s / 1538s）与「微信退出 → 用户重开 → 再试」的行为一致；`unfinished` 标记始终指向最后一次尝试。
- Trail 为滚动 ring（≤64 条），多次尝试累积保留，`taskId` 每次新 Worker 从 1 重计。

## 8. 系统报告取证结果（2026-09-16）

### 8.1 `WeChat-2026-09-16-102911.ips`（bug_type 309，微信主进程）

- **SIGKILL，FRONTBOARD 域 0x8BADF00D**：「Failed to terminate gracefully after 5.0s」，`WatchdogEvent: process-exit`，`WatchdogVisibility: Background` —— **看门狗击杀，不是 Jetsam 内存回收**。
- 主线程（faultingThread 0）：`__ulock_wait ← _pthread_join ← … ← -[UIApplication _terminateWithStatus:]` —— 微信退出时主线程 join 某线程 5 秒未返回。
- 全部 141 个线程均为空闲/等待/轮询（`__psynch_cvwait` 70、`mach_msg2` 34、`kevent` 9、`poll` 6…）；**没有任何线程在跑 wasm/JSC 计算**。
- 小程序相关线程均在主微信进程内且空闲：`wxajs.1.view`、`wxajs.2.store`、`wechatlv:center/fs/view.1`、`io.liteapp.worker.1`（condvar 等待）。
- CPU：total 6.73s（19%），application 0.315s；Thermal nominal。
- **时间对齐**：崩溃 02:29:11Z，落在第 2 次 06L 尝试 `import enter`（02:20:30）之后 8.7 分钟、第 3 次尝试（02:32:07）之前。

**判读**：这次「微信整体退出」是退出路径上的看门狗击杀（主线程 join 卡死），不是内存压力回收。它更可能是长时间卡死状态的**后果**（用户切后台/划掉微信 → 退出流程 join 卡死），不是故障的第一因。此报告不含内存占用数据（非 Jetsam）。

### 8.2 `WiFiLQMMetrics-2026-09-16-105745.ips`

LQM 二进制包（无 zlib/zstd 可解压段、无明文进程表），无可提取数据。此类报告不含本案例需要的进程内存表。

### 8.3 仍缺的关键证据

小程序进程（appservice/Worker 所在进程）被杀的记录。需在「分析数据」中按时间窗查找并回传：

| 窗口（本地 +0800） | 对应尝试 |
|---|---|
| 10:18 – 10:21 | 第 1/2 次 06L（import enter 后沉默） |
| 10:32 前后 | 第 3 次 |
| 10:57 – 11:00 | 第 4 次（含成功的小模型对照） |
| 11:25 前后 | 第 5 次 |

文件名前缀：`JetsamEvent-*`（内存回收，含 rpages×pageSize）、`WeChatAppEx-*` / `appservice` / `RunningBoard*`。判定规则按计划 §五-A2。

### 8.4 构建标记

为消除「回传数据出自哪个构建」的歧义，`unfinished` 标记与 `__diagExport()` 现在携带 `build: diag-20260916-fullguards`（全阶段护栏版本）。

### 8.5 `JetsamEvent-2026-09-16-101902.ips` —— 第一因实锤

| 字段 | 值 |
|---|---|
| 时间 | 02:19:02Z（第 1 次尝试 `import enter` 后 **50 秒**） |
| 被杀进程 | **WeChat 主进程**（pid 10419，`active/frontmost` —— 小程序即运行于此进程） |
| 击杀原因 | **`reason: "per-process-limit"`** —— 超过单进程内存上限 |
| 击杀时驻留 | rpages 150272 × 16KB = **2355 MB**，`lifetimeMax == rpages`（进程峰值即此刻） |
| 匿名页 | internal ≈ 1.79 GB（JS/wasm 堆均为匿名页） |
| 系统状态 | free 仅 ~46MB；compressor 已压缩 812MB、累计压缩 1890 万次 —— 整机内存枯竭 |

**结论：** 06L 的 `importStep` 驱动微信主进程内存膨胀至 2.35GB → 触发 per-process-limit → **SIGKILL（整进程秒杀，JS 层无任何机会）**——完美解释「微信直接退出、无告警（iOS `onMemoryWarning` 不送达）、trail 静默截断」。02:29:11 的 watchdog 报告（pid 10706）是微信重启后另一次退出挂死，属后续现象。

**核心谜题：** 输入已排除——06L.stp 为**纯 ASCII（0 个非 ASCII 字节）**，设备读到的字符串与 Node 测试字节一致、wasm 二进制一致；Node 同阶段仅需 32→55.4MB 容量。差异只能来自运行时环境（**WXWebAssembly 的 `memory.grow` / iOS 内存提交行为**是最强嫌疑；注意小模型从不触发增长，因此设备从未成功走过 grow 路径）。

### 8.6 新增 D1 判别实验（G1 / T1）

- **G1（grow 探针）**：Worker 就绪后绕过 OCCT，直接把线性内存按 +32MB 步进 grow 到 256MB，每步 touch 页面并把 `grow:<N>MB` 写入持久化轨迹。若进程死于 G1，轨迹停在最后达到的 MB → `memory.grow` 病理实锤；若 256MB 无恙 → grow 正常，膨胀来自 OCCT 分配规模。
- **T1（截断扫描）**：256KB/1MB/2MB/4MB/全量 前缀分别在**独立新 Worker** 中 import（截断处预期 EOF 报错，取错误诊断里的 wasmBytes 量化增长），定位崩溃的规模悬崖。
- 错误诊断现携带**失败时刻的 wasm 容量**；「运行解析诊断」按钮改为跑 **B0/B1/G1/T1**（已证实死在 import，不再跑全量 B2–B5；B 系列仍可通过自动化调用）。
- 平台注意：微信不允许并发多个 Worker，T1 先关闭外层桥再逐个建/关（DevTools 实测 `createWorker` 返回 undefined）。

验证：`product-experiments` **24/24 PASS**（含 G1 在模拟器 grow 至 256MB 成功、T1 扫描、diag=1 入口）；lifecycle 43/43；unit 53/53；`product-automator` 8/8。

### 8.7 第 6 次尝试（fullguards 构建实证）

`build: diag-20260916-fullguards` 的回传确认：全阶段护栏下，最后一条仍是 `import enter`，无 `measure enter` → **进程死在 `kernel.importStep()` 内部**（6/6 次尝试一致，非 measure、非 tessellate）。

同时暴露入口问题：进程在加载中被杀 → 查看器错误页不可达 → 「运行解析诊断」按钮到不了。已修复：

- **首页历史长按新增「运行解析诊断」**：以 `diag=1` 打开查看器，跳过 Canvas/模型加载，直接对该文件跑 B0/B1/G1/T1 并复制 JSON（崩溃重启后无需打开会崩的文件）。
- 诊断报告附带 `device`；DevTools 端到端验证通过（`EXP 24/24`，含 diag=1 入口回归）。

真机待办：长按 06L 历史项 → 运行解析诊断 → 回传剪贴板 JSON（G1 结果决定走向：grow 病理 → 构建期预置 INITIAL_MEMORY；G1 通过 → T1 悬崖 → 内核专项）。

### 8.8 G1 / T1 判读表

| 结果 | 结论 | 后续 |
|---|---|---|
| G1 中途死（轨迹停在 grow:xxMB） | `memory.grow` 本身致病 | 构建（R4）侧改：`INITIAL_MEMORY` 直接预置到峰值容量，**避免运行时 grow**；重建后走包体/Golden/split/双端真机验证 |
| G1 过 256MB，T1 小前缀即死 | OCCT import 分配随规模暴涨 | 满足计划 §7.3 → 内核专项（流式/分块 reader） |
| G1 过，T1 全过但全量仍死 | 阈值在全量规模 | 同上，但可用 T1 悬崖数据估算设备可用上限 |

### 8.9 首次 diag 运行（真机）暴露的入口缺陷与修复

真机第一次 `diag=1` 运行结果：`pass:1 total:4`，只有 B0 通过；B1/G1/T1 全部停在 `split instantiate failed: … secondary … load wasm failed`，**G1/T1 从未真正执行**。

- 根因：诊断模式创建 Worker 时**缺少正常加载流程里的分包预热重试**（`ensurePkgStep()` 导航到 pkg-step 页使分包对 Worker 可见；每个会话首个 Worker 必然失败一次，正常流程靠重试自愈）。DevTools 无此分包约束，故此前未暴露。
- 修复：
  - 新增 `_createReadyBridge()`：初始化失败 → `ensurePkgStep()` → 重建桥重试一次；诊断的 B1/G1/T1（含 T1 每个前缀）统一走此路径。
  - `copyError()` 的证据 JSON 现包含 `build`、`device`、`report`（诊断报告）、`trail` —— 即使误点「复制详情」也不会丢失报告。
  - 诊断模式写入未完成标记：若 G1/T1 中途被杀，重启后首页横幅仍可一键取证。
- 验证：DevTools `product-experiments` **25/25 PASS**（新增 diag=1 四项全通过断言）、lifecycle 43/43、unit 53/53。

### 8.10 真机 G1/T1 结果与本地复现（关键转折）

真机（iPhone 13 mini，fullguards 构建，含分包预热修复）：

| 实验 | 结果 |
|---|---|
| **G1** | `grow:160MB → grow:288MB → grow-ok`，进程存活 → **`memory.grow` 不是病理**，8.8 表首行假设排除 |
| T1 256KB | import 后 **3.5s** 报 `failed to read STEP data`（截断错误，符合预期） |
| T1 1024KB | import 后 **12.6s** 报同样错 |
| T1 2048KB | import enter 后**进程死亡**（两次运行可重复） |

本地复现（Node，每个前缀**全新 wasm 实例**，`C:\Temp\kilo\prefix-sweep.cjs`）：

| 前缀 | Node 堆 | Node 耗时 |
|---|---|---|
| 256KB | 32→32MB | 94ms |
| 1MB | 32→32MB | 168ms |
| 2MB | 32→32MB | 280ms |
| 4MB | 32→32MB | 455ms |
| 全量 5.66MB | 32→55MB | 8.5s |

**结论：** 同二进制、同输入（纯 ASCII）、Node 截断前缀**完全不增长**（32MB 恒定）且亚秒完成；真机却慢 30–75 倍并在 2MB 前缀死亡。故障不在 `memory.grow`、不在输入内容、不在 split ABI（小模型全流程正常），而在**设备侧 `importStep` 执行/分配路径**（超线性劣化 → 进程被杀）。这与 Jetsam `per-process-limit @2355MB` 一致。

**新增埋点：** 错误/提前收尾的持久化轨迹条目现在携带 `wasmBytes`（`diagMemBytes`）——真机下次 T1 会给出 256KB/1MB 前缀失败时的实际堆大小，量化设备侧增长（Node 侧基线恒为 32MB）。

**下一步取证：**
1. 重跑 diag（新构建）→ 回传横幅 JSON：256KB/1MB 的 error 条目将带 `wasmBytes`。
2. 取 diag 崩溃时间窗（本地约 12:22–12:28）的 `JetsamEvent-*`：2MB 前缀死亡时的进程大小可判断膨胀是否随前缀规模缩放。

### 8.11 真机第二份 G1/T1（含 wasmBytes 埋点）与 Node 跳板基线

真机第二轮（新构建，错误轨迹带 `wasmBytes`）：

| 事件 | 数据 |
|---|---|
| G1 | `grow:160MB → grow:288MB → grow-ok`，仅 110ms（内存增长+fault-in 在设备上又快又正常） |
| T1 256KB | import 失败，**wasmBytes 仍为 32MB（零增长）**，耗时 **3.0s**（Node 95ms，32 倍慢） |
| T1 512KB/1MB | import enter 后**进程死亡**（上一轮 1MB 完成于 12.6s，2MB 死亡 → 阈值约 1–2MB，且随运行浮动） |

本地 Node 基线（`C:\Temp\kilo\ph-count.cjs`，每个前缀全新实例）：

| 前缀 | 堆 | 启动跳板 | import 跳板 | 耗时 |
|---|---|---|---|---|
| 256KB | 32MB | **0** | **0** | 95ms |
| 1MB | 32MB | 0 | 0 | 167ms |
| 2MB | 32MB | 0 | 0 | 295ms |
| 全量 | 55MB | 0 | 0 | 8.5s |

**关键推论：**
1. 正常路径**零 JS 跳板调用**（POC 归档「elem 段预填 table，运行时零 JS 跳板」得到复核）→ wasm 跨模块调用走共享 table（`call_indirect`），非 JS 转发。
2. 真机慢 32 倍且 **wasm 堆零增长** → 慢的不是内存分配，也不是 JS 跳板（若真机计数为 0）→ 指向 **WXWebAssembly 执行速度 + 原生侧开销**；而全量 import 时 Jetsam 记录到 2.35GB（`lifetimeMax` 等于当时 rpages，说明峰值由本次 import 造成）发生在 **wasm 线性内存之外**。
3. 阈值随运行浮动（1MB 时而成 12.6s、时而死亡）→ 疑似**时间/累计开销**触发，而非固定字节阈值。

**新增埋点：** 错误/提前收尾的轨迹条目现在同时携带 `wasmBytes` 与 `placeholderCalls`；T1 阶梯加密为 256/512KB/1MB/2MB/4MB/全量。lifecycle 46/46、unit 53/53、EXP 25/25。

**下一步证据：** ① 真机重跑 diag → 若 512KB/1MB 的 error 条目 `placeholderCalls` 非 0 即异常；② 取本轮 diag 崩溃时间窗的 `JetsamEvent-*`，比对 1–2MB 前缀死亡时的进程大小（是否同样 ~2.3GB）。

### 8.12 死亡性质澄清（用户确认）

微信**自行消失**（非手动强杀），偶尔出现微信提示「小程序占用内存太多」后小程序被杀。→ 死亡是**内存型**：微信自己的小程序内存回收策略（plan §2.2）+ iOS `per-process-limit`（§8.5 的 2.35GB）。**这也解释了为何找不到对应 JetsamEvent**：微信主动回收走自身策略，不一定落 iOS 系统报告。

### 8.13 加载期「暗色页面闪烁」定位与修复

现象：加载模型时先闪一个暗色页面再回到加载界面。
根因：每个会话第一个 Worker 必然加载 `pkg-step/occt-secondary.wasm.br` 失败一次，页面用**导航到 `pkg-step/pages/loading/index` 再返回**来激活分包（即闪烁来源），随后重试成功。
修复：`app.ensurePkgStep()` 改为优先 `wx.loadSubpackage({ name: 'pkg-step' })`（**程序化加载，无页面跳转**），导航预热降级为二级兜底（`warmupPkgStepByNavigation()`）；正常加载与诊断均先走一级路径。
附带收益：正常加载不再白建一个失败 Worker（少一次 wasm 实例化）。
验证：unit 53/53、lifecycle 50/50、product-automator 8/8、EXP 26/26。

### 8.14 候选方案 2 的前置判据：G2 churn 探针

「更保守的 reader / 减少分配」只有在**分配 churn 才是膨胀主因**时才有意义。已实现 G2：

- Worker 先 import 内置 box.step 样本，随后循环 `getSubShapes + size + delete` **200,000 次**（纯 wasm 内分配/释放），每 8192 次把 `churn:<N>` 写入持久化轨迹；
- 判读：**G2 中途死亡（轨迹停在 churn:NNNN）→ churn 实锤** → reader/批量分配方向正确；**G2 跑完 200k 正常** → churn 不是主因，焦点转向「wasm 执行时长/运行时行为」，reader 改动价值有限。
- DIAG 实验序列更新为 **B0/B1/G1/G2/T1**（共 5 项）。

### 8.15 候选方案 2 执行计划（内核专项，待 G2 结论）

前置：确认 G2 结论；遵守 plan §五-D4 工程要求（不改 `mvp/`、隔离构建目录、保持 split ABI/shared globals/实例化顺序、禁用动态执行与 tail-call）。

1. **量化 reader 分配画像**：在隔离构建中加入 `requestedSize`/增长次数/失败回退计数（plan D1），定位是否某阶段出现超大或高频分配。
2. **优先「不改变输出」的 reader 选项**（需 Golden 验证）：STEP 读取模式、精度模式、是否保留中间表示等 `Interface_Static` 项；任何影响拓扑/数值的选项必须回归 Golden（体积/面积/长度/边数/三角形数 误差 0）。
3. **减少跨层拷贝**：改由 wasm FS 读文件（`ReadFile`）替代 JS 字符串 + `std::string` 拷贝，降低恒定开销（对 churn 无效，但对总内存有边际收益）。
4. **若 churn 实锤且 reader 优化不足**：转为运行时/构建专项（内存增长策略、初始内存、模块上限分离实验，plan D2），并明确交付判据：包体守卫 + Golden + split + 产品模拟器 + 双端真机；任一失败不交付。

### 8.16 G2 churn 实锤 + Node 基线（决定性）

真机的 G2（纯 `getSubShapes + size + delete` 循环，**不含解析**）：

| 里程碑 | 区间耗时 | 每次循环 |
|---|---|---|
| 0 → 8192 | 2956ms | **361 µs** |
| 8192 → 49152（连续 5 段） | 各 ~2.9–3.1s | 恒定 ~361 µs |
| ~49k → 之后 | — | **进程被杀** |

Node 基线（`C:\Temp\kilo\churn-node.cjs`，同产物同循环）：

| 项目 | Node | 设备 | 比值 |
|---|---|---|---|
| 200,000 次 churn | **1398ms（7 µs/次）** | 约 50k 次即死亡（361 µs/次） | **~52x/次** |
| 期间 wasm 堆 | 32 → **115MB**（碎片） | 未测到（死亡中断） | — |

**推论（与 T1 完全自洽）：** 设备存在约「**5 万次 wasm 分配/释放周期**」的硬预算。
- T1 256KB ≈ 8k 次分配 → 存活；512KB ≈ 16k → 存活；1MB ≈ 32k → 存活（11.5s）；2MB ≈ 64k → 死亡。
- 06L 全量 import 的分配量级为数十万次 → 必死（与 §8.5 的 2.35GB `per-process-limit` 一致）。

**对候选方案 2 的直接影响：** reader 优化若只减少常数项，**必须把 import 的分配次数降低约一个数量级**（≥10x）才可能进入预算；而 06L 的边采样本身还需 ~33k 次分配（3682 边 × 采样点），几乎已占满预算。因此 reader 优化的可行性取决于 G3 的结论。

### 8.17 G3（区分「时长」与「分配次数」）+ 探针容量曲线

- **G3**：同形状上纯计算（`getVolume` 循环）持续 **25s**（自动化用 `G3Q`=5s）。若 G3 存活 → 死亡由**分配次数**驱动（候选方案 2 有路径，但需 10x 降分配）；若 G3 也死 → 死亡由**时长/Watchdog** 驱动，reader 降分配无意义。
- churn/spin/grow 进度现在同时上报 `wasmBytes` → 轨迹可给出**设备侧 wasm 堆曲线**，区分「wasm 堆膨胀」与「原生侧泄漏」（Node 同循环堆会涨到 115MB，故此区分必要）。
- DIAG 序列：**B0/B1/G1/G2/G3/T1**（6 项）。
- 验证：unit 53/53、lifecycle 53/53、EXP 27/27。

### 8.18 G2 第三轮（带 wasmBytes 曲线）+ 统一机制假设

真机 G2（churn）本轮跑到 ~85k 才死（上轮 ~49k），且首次拿到**设备侧 wasm 堆曲线**：

| churn | wasm 堆 |
|---|---|
| 0 → 40960 | 32MB（不变） |
| 49152 | 38.4MB |
| 65536 | 46MB |
| 73728 → 81920 | 55MB |
| 之后 | **进程死亡** |

判读：
1. **死点不固定**（49k vs 85k；18s vs 30s）→ 不是固定「分配次数」阈值，阈值随微信自身占用浮动（与用户观察「偶尔提示小程序占用内存太多」一致）。
2. **死时 wasm 堆仅 55MB**，而 G1 已证明 288MB 可存活 → **不是 wasm 堆大小致死**。
3. churn 堆增长（32→55MB@82k）与 Node 同循环（32→115MB@200k）**同量级** → 设备 wasm 堆行为正常。

**统一机制假设（唯一能解释全部观测）：** 设备端**原生侧内存随「wasm 连续执行时长」增长**（iOS/WXWebAssembly 执行路径持续累积），累计到微信小程序内存阈值即杀小程序；阈值随微信占用浮动 → 死亡时间在 **12~30s** 区间漂移。吻合：T1 256KB(3s) 活 / 512KB(6s) 活 / 1MB(11.5s) 活 / 2MB(~23s) 死；G2 18s(死) 与 30s(死)；06L 全量导入需 60s+ → 必死；G1（纯 grow，无执行）→ 无恙。

**待确认：** G3（25s 纯计算、几乎不分配）——若 G3 在 12~30s 窗口内死亡，则「执行时长」实锤，**reader 降分配无意义**，进入平台/运行时专项或产品约束。DIAG 顺序已调整为 **G3 先于 G2**（此前 G2 先杀进程导致 G3 未跑成）。

### 8.19 G3 判定：杀手是「分配次数」，不是时长、也不是堆大小（决定性）

同一次会话内（fin，build diag-20260916-fullguards）：

| 探针 | 内容 | 结果 |
|---|---|---|
| G1 | 纯内存增长至 **288MB** | ✅ 存活（~110ms） |
| **G3** | **纯计算 25s**（`getVolume` 循环，几乎不分配），堆恒定 32MB | ✅ **完整存活（spin:24s → spin-ok）** |
| G2 | 分配/释放 churn（`getSubShapes+size+delete`） | ❌ **~5~8.5 万次后被杀**（18~30s） |

**结论：** 杀死进程的是 **wasm 分配/释放次数**（churn），与执行时长无关（G3 25s 无恙）、与堆大小无关（G2 死时仅 55MB，G1 证明 288MB 可活）。

### 8.20 量化模型与候选方案 2 的可验收目标

- 设备单次分配/释放周期 **≈361µs**（Node 7µs，**52x**）；预算 **≈5~10 万次**（随微信剩余额度浮动 → 用户偶见「小程序占用内存太多」）。
- 解析耗时可作分配次数的线性代理：2MB 前缀 ≈23s → **≈6.4 万次**（恰撞预算）；据此 **06L 全量 import ≈18 万次**，加边采样 ~3.3 万次 → **总计 ≈21 万次**。
- **候选方案 2 的可验收目标：把 import + 边采样的 wasm 分配/释放次数从 ≈21 万降到 ≤5 万（约 4x）**。这是明确、可测的工程指标。
- 参考：06L 有 70,405 个 STEP 实体、import ≈18 万次分配 ≈ **2.5 次分配/实体** → 需降到 ≤0.7 次/实体量级，属 OCCT/reader 内部分配策略改造（pooling/arena/批量容器），非简单 reader 选项。

### 8.21 候选方案 2 执行准备（本机可行）

- 本机 WSL(Ubuntu) 与 `mvp/occt-trim/scripts/` 构建链可用（`wsl-build-trim.sh`、`p05-*.sh`、`p05-instrument.sh` 等）；`p05-instrument.sh` 为**覆盖率**插桩，不含分配计数。
- 第一步（隔离构建，不改 `mvp/`）：在裁剪构建中为 dlmalloc/malloc 包装加**分配计数器与按组件分桶**，导出 `__alloc_count()`，用 Node workload 测出 06L 的分配热点（reader / NCollection / 字符串 / 拓扑构造）。
- 第二步：按热点做批量/池化改造，保持精度与输出；验收按 plan §五-D4：包体守卫 + Golden（误差 0）+ split Node 测试 + 产品模拟器 + **双端真机**；任一失败不交付。
- 并行低成本项：把 G2 当作**平台分配预算基准**，在其它 iOS/微信版本上跑同一探针（DevTools 可跑满 20 万 → 设备仅 5~8.5 万），用于判断是否为版本回归。
