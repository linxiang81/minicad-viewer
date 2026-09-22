# 接入微信实时日志（被动最小集 + 手动反馈）

## 目标

为低频率打开的小程序加入"够用且省额度"的排障日志：正常打开只产生 **2 条**日志（begin + ok 摘要），失败/异常才多几行；复杂问题由用户触发"一键反馈"把本机最近轨迹一次性上报。不引第三方库，不改 wasm 加载序列。

## 已定决策

| 决策 | 结论 |
|---|---|
| 采集策略 | 被动最小集 + 手动反馈上报（用户已选） |
| 通道 | 仅微信官方免费通道：`wx.getRealtimeLogManager()`；可选叠加 `wx.getLogManager()`（本地，随用户微信反馈上传） |
| 上报环境 | 仅 `envVersion !== 'develop'` 自动上报；开发期只打 console（`LOG_FORCE=1` 可强制） |
| Worker 日志 | Worker 内无 wx API（AGENTS §3.3）→ 复用现有 `progress`/`fatal` 消息，主线程统一上报 |
| 隐私 | **不记原始文件名、不记文件内容**；只记 `fmt`、`sizeBucket`、`hash8(name)` |
| 实现语言 | 沿用现有 JS（CommonJS `require`），`core/log.js` < 120 行 |
| 额度模型 | 正常打开 ≤ 2 条；失败 ≤ 5 条；全局异常去重；手动反馈不限（用户主动） |
| 崩溃取证 | 复用现有本地诊断轨迹（`bugfix/oom` 的 `core/diag.js`）作手动反馈数据源；若无该分支则用本计划的内存 ring 兜底 |

## 事件字典（`core/log.js` 对外只暴露 `event(tag, data)`）

统一形态：`<tag> <紧凑 JSON，单条 ≤300 字符>`，并通过 `addFilterMsg` 打上可检索词（`fmt=step`、`load=<id>`、`report=<id>`）。

### A. 每次 App 启动 1 条
- `app.launch`：`{build, env, ver, brand, model, sys, scene}`
  - `ver` 取 `wx.getAccountInfoSync().miniProgram.version`；开发版为空则用常量 `LOG_BUILD`。

### B. 每次打开模型（核心）
- `load.begin`：`{loadId, fmt, sizeBucket, src}`（src = chat/local/history/sample）
- `load.ok`：`{loadId, fmt, ms, readMs, initMs, parseMs, tri, edges, faces, lod, remesh, wire}`
  - **阶段里程碑不单独发**，聚合进这一条的 `ms` 拆分明细（省额度）。
- `load.fail`：`{loadId, fmt, stage, category, raw, bridgeReady, wire, fatal}`
  - `stage` = 现有 `this.lastStage`；`raw` 单行截断 240 字符。

### C. 分包 / 内核（仅异常或首次）
- `pkg.fail`：`{loadId, mode(nav|preload|cache), err}`
- `kernel.milestone`：仅在 `init-retry` 或 `fatal` 时把已过阶段一次性发出：`{loadId, passed:['primary-ready','secondary-ready'], failAt}`

### D. 运行期异常 / 资源
- `err.global`：`App.onError` / `onUnhandledRejection` → `{page, msg}`
- `mem.warning`：`wx.onMemoryWarning` → `{level, t}`
- `render.fail`：canvas/viewer 初始化失败 → `{msg}`
- `file.read`：读取超时/权限（约束 #5）→ `{phase, ext, timeout}`
- `measure.zero`：解析"成功但空"（`tri==0 || edges==0`）→ `{loadId, fmt}`（高价值，1 条）

### E. 手动反馈
- `fb.dump`：生成 `reportId`；把 ring buffer 分片（每片 ≤20 条）以 `rlog.info` + `addFilterMsg('report='+id)` 上报；UI 显示并在剪贴板放完整文本兜底。

## 实现任务（按顺序）

1. **新增 `miniprogram/core/log.js`**
   - `init()`：try 获取 `rlog`/`logm`，失败降级 console。
   - `event(tag, data)`：字段白名单 + 截断 + 限流（同 tag 同 `loadId` 只发一次；全局每会话 ≤60 条；全局异常同 msg 5s 去重）。
   - 内存 ring（≤200 条）供 `report()` 重放；`report()` 返回 `reportId`。
   - 工具：`hash8()`、`sizeBucket()`、`clip()`。
   - `envVersion === 'develop'` 且未 `LOG_FORCE` → 只 console。

2. **`miniprogram/app.js`**
   - `onLaunch`：`log.init()` + `event('app.launch', ...)`。
   - `wx.onMemoryWarning` 回调内追加 `event('mem.warning', ...)`（现有 `memoryWarnings` 数组保留）。
   - 新增 `onError` / `onUnhandledRejection` → `event('err.global', ...)`。

3. **`miniprogram/pages/viewer/index.js`**
   - `onLoad`：生成 `loadId`，`event('load.begin')`。
   - `startLoad`：记录 `readMs`（读文件）/`initMs`（ensureReady）/`parseMs`；成功 → `event('load.ok', ...)`，并对 `tri==0||edges==0` 追加 `measure.zero`。
   - catch：`event('load.fail', { stage: this.lastStage, category: t.zh, raw: clip(t.raw) ... })`。
   - `init-retry` 分支：`event('pkg.fail')`；`bridge.getFatal()` 非空时 `event('kernel.milestone')`。
   - canvas 失败 → `event('render.fail')`。
   - 错误页新增「上报日志」按钮（错误详情 `copyError` 旁边），调用 `log.report()` 并用 `wx.showModal` 展示 `reportId`。

4. **`miniprogram/pages/welcome/index.js`**
   - `onPickFile` / `onLoadSample` 的 catch → `event('file.read')`（区分超时/权限）。
   - 长按历史 ActionSheet 增加「反馈问题」→ `log.report()`。

5. **`miniprogram/core/worker-bridge.js`**
   - `fatal`/`error` 分支把 `lastFatal` 与当前阶段写入可读状态（供 viewer 的 `load.fail` 取用，不在此直接上报）。
   - `ready` 记录 `wire`（已有）。

6. **（可选）`miniprogram/core/file-intake.js`**
   - 保持纯逻辑；读取超时/失败由调用方 catch 上报，避免核心逻辑依赖 wx 日志。

7. **（可选）`wx.getLogManager`**
   - `init()` 内同时写 `logm.info`，让"用户走微信反馈"时也能拿到日志；成本近零。

## 验证

- **单测（Node + mock wx）**：`core/log.js` 的裁剪/截断/限流/去重/report 分片；断言 develop 环境不调用 rlog。
- **DevTools**：develop 环境仅 console，无上报。
- **真机体验版**：
  - 正常打开 STEP → 后台「运维中心-实时日志」应见 `load.begin` + `load.ok`（各 1 条）。
  - 断网/损坏文件 → 见 `load.fail`，`stage`+`raw` 可定位。
  - 首次安装 → 见 `pkg.fail`（若走导航下载）或 `load.ok`（缓存命中）。
- **iOS 崩溃复现**：确认崩溃前 `kernel.milestone` 已上报（能定位停在 `primary-ready`/`secondary-ready`）。
- **手动反馈**：按 `report=<id>` 过滤能检索到全量分片。
- 回归：`node mvp\tools\p05-node-test.mjs --ext <dist-split-ext>` 应仍 `P05_NODE_TEST_PASS`（日志不改 wasm 路径）。

## 风险与规避

- 实时日志有频率/长度限制 → 强限流 + 截断；拿不到 `rlog` 时静默降级。
- `setFilterMsg`/`addFilterMsg` 的作用域与长度上限需在真机核对（实现时以官方文档为准）。
- 隐私合规：严禁文件名/内容进入日志；`hash8` 不可逆。
- 性能：埋点只在页面生命周期与阶段边界，禁止放进渲染帧/触摸热路径。
- 与 AGENTS 约束：Worker 不得调用 wx API；日志门面只在主线程。

## 不在本计划范围

- 自建/第三方日志服务与长期存储。
- 成功率看板与 BI 统计（实时日志按 `load.ok/load.fail` 计数即可）。
- 交互行为埋点（测量/模式/视图切换）。
- 修改 wasm 加载序列或 ABI。
