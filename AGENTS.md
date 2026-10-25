# AGENTS.md — 数模快读 开发规则

> 面向 AI 编码助手的**硬约束清单**：改代码前必读。
> 本文件只保留「必须遵守的规则」与「按需查阅的文档索引」；具体操作手册一律在 `doc/` 下，按 §0 的触发条件去读。

---

## 0. 文档地图（按需查阅，不必常驻）

| 文档 | 什么时候读 |
|---|---|
| [`doc/troubleshooting.md`](doc/troubleshooting.md) | **出现异常行为、报错或症状不明时**（坑清单：症状 → 根因 → 处置） |
| [`doc/wasm-rebuild.md`](doc/wasm-rebuild.md) | **仅当需要修改/重建 WASM 产物时**（WSL 目录约定、裁剪/拆分/发布、golden 与体积回归） |
| [`doc/device-verification.md`](doc/device-verification.md) | **仅当明确要求跑 DevTools 模拟器或真机验证时**（含 iOS 真机通路） |
| [`doc/assertion-guardrails.md`](doc/assertion-guardrails.md) | **仅当改动 `tools/unit-test.cjs` 里的源码级断言时**（怎么写才不假绿、怎么自证） |
| [`doc/ios-phase1-verdict.md`](doc/ios-phase1-verdict.md) | 需要引用 iOS 真机读数或性能结论时（含已撤回结论的记录） |
| [`doc/minicad-viewer-pr.md`](doc/minicad-viewer-pr.md) | 产品需求（**唯一需求来源**） |

> 日常改业务代码只需要本文件 + §5 的单元测试。

---

## 1. 硬性规则（违反即视为错误）

| # | 规则 | 原因 |
|---|---|---|
| R1 | **不要向 `mvp/` 写入任何文件**（可读、可复制、可参考） | `mvp/` 是 POC 归档，保持不可变以便追溯 |
| R2 | 产品代码只放根目录 `miniprogram/`（及后续 `src/` 等） | 归档与产品分离 |
| R3 | 不引入会显著膨胀体积的依赖（TDesign / Vant / lodash 全量等） | 主包 ≤2MB，分包各 ≤2MB |
| R4 | 不改动 `mvp/` 下已交付的 wasm 产物；需重建就用 `mvp/occt-trim/scripts/` 的脚本重建后复制到产品目录 | 产物需可复现 |
| R5 | 跨 wasm 模块的改动必须保持 §3.2 的加载序列与 ABI 不变，改后跑 §5 验证 | 该 ABI 是 iOS 可用的唯一解 |
| R6 | 不提交 `node_modules/`、构建产物、真实 AppID | 仓库卫生 |
| R7 | 🚦 **默认不做 DevTools 模拟器验证，也不做 iOS/Android 真机验证**；**单元测试通过即可提交**。只有任务方**明确要求**（点名跑模拟器 / 跑真机 / 要真机截图或读数）时才执行 | 这两类验证成本高（模拟器占 IDE、真机要人工扫码且易被残留实例坑住），且覆盖不到大多数改动的真实风险 |

> **R7 的读法**：改代码 → `node tools\unit-test.cjs` 通过 → 提交，**到此为止**。任务里出现「跑模拟器 / 上真机 / iOS 验证 / 要真机读数」等明确指令时，才按 §5 跑并读 [`doc/device-verification.md`](doc/device-verification.md)。报告口径：没跑就说「单元测试通过，未做模拟器/真机验证」，**不许**说成「验证通过」。

---

## 2. 平台约束（改动代码前必读）

> 以下 13 条全部经真机实测，**违反任一条都会导致真机崩溃或功能不可用**。
> 第 14 条（worker 独立分包）来自**官方文档**，尚未经真机实测 —— 见该条与 `doc/wasm-rebuild.md` §2。
> 第 15 条（小程序没有 `wx.loadSubpackage`）是 **2026-10-25 模拟器实测**结论 —— 它比真机更可靠，因为该 API 的存在与否是**基础库版本**问题，与设备无关。
> 第 16 条（worker 分包不减小上传整包）是 **2026-10-25 DevTools 读数交叉验证**结论 —— 别被「主包 1.09MB」迷惑。

| # | 约束 | 必须这样做 |
|---|---|---|
| 1 | `eval` / `new Function` 在小程序被禁用 | wasm 构建带 `-sDYNAMIC_EXECUTION=0`（否则 embind 初始化崩溃） |
| 2 | `-Oz` 下 `TEXTDECODER` 默认假定 TextDecoder 存在 | 显式 `-sTEXTDECODER=1`（否则真机 `TextDecoder is not defined`） |
| 3 | FileSystemManager **不能读分包内文件** | 数据件放主包；或改为 `require()` 内嵌 JS |
| 4 | FileSystemManager **只支持 `.json` / `.wasm`** 后缀 | 其他后缀一律 `permission denied`，需改后缀 |
| 5 | 真机 `readFile` 可能既不回调 success 也不 fail | 所有 readFile 都要加超时兜底 |
| 6 | Worker 内无 `self.location` | glue 必须保留守卫 `typeof self !== 'undefined' && self.location` |
| 7 | iOS 上 `return_call` **导致微信进程崩溃**（不可 catch） | 构建禁用 `-mtail-call`；不要引入任何 tail-call 代码 |
| 8 | iOS **不暴露** wasm 导出的可变全局 | 不要依赖 `instance.exports.someGlobal`；走 JS 创建 shared globals |
| 9 | 同一 `preloadRule` 的所有分包**总和 ≤2MB**（80058）；preloadRule 是「进页面后空闲时静默下载」，**不保证**在需要 wasm 的页面加载内核前完成；页面栈里没出现过那个页面就**完全不触发** | **每个含 wasm 的分包都要有显式 `ensurePkgX()`**（`app.js`），不能只靠 preloadRule；从聊天/分享等**非首页入口冷启动**时 preloadRule 不生效 |
| 10 | iOS **不接受 `Proxy`** 作为 imports 对象 | placeholder 命名空间用预填充普通对象，不要用 Proxy |
| 11 | 🚨 **iOS 上必须开 `useExperimentalWorker`**，否则 wasm 计算慢几十倍、大文件直接打不开 | `core/worker-bridge.js` 的 `createWorkerCompat()` 按 **iOS + 基础库 ≥2.13.0 + 实现提供 `onProcessKilled`** 三条件门控（能力探测而非写死；**没有 `onProcessKilled` 不开**——否则回收完全不可见，在飞任务会挂到预算超时；只对 iOS 开）。实测 experimental 下 iOS `getVolume` **1803** ops/s（> PC/JIT 的 1576），GL13035 从「死在 39 s」→ **1848 ms**。⚠️ **「iOS 比 Android 慢 39×」是标准 worker 下的误测，已作废**；**先确认 workerMode 再解读任何 iOS 性能数字**。详见 `doc/ios-phase1-verdict.md` §1.28–§1.30 |
| 12 | **小程序最多只能创建 1 个 Worker**（建下一个前必须 `terminate()`）；Worker 内无 `wx` API；Worker 之间不能互发消息 | 不能用线程池/多 Worker 分摊；所有分片、让出、降级都必须在**单个** Worker 内部完成 |
| 13 | 分包下载/激活的 success **不代表** Worker 内 `WXWebAssembly.instantiate` 读得到分包 wasm | 真机实测仍会 `load wasm failed`，需导航到分包占位页激活。**任何自己 `createBridge()` 的地方（测试页/诊断入口）都必须走三级兜底**，照抄 `viewer._createReadyBridge` |
| 14 | **worker 代码已打成独立分包**（`app.json` 的 `workers.isSubpackage: true`）：创建 Worker 前**必须**先 `wx.preDownloadSubpackage({packageType:"workers"})`（基础库 2.27.3+），否则 `createWorker` 直接报错 | 门控单源实现见 `core/worker-pkg.js`（OCCT 桥与 DWG 桥共用，进程内只下载一次）。⚠️ `isSubpackage` 是**静态配置、无降级路径** —— 基础库 < 2.27.3 的设备上 Worker 不可用（已核实 2.x 系列 2023-06 封版，活跃用户远高于此）。守卫在 `tools/unit-test.cjs` 的 `R-WPKG` 组 |
| 15 | 🚨 **小程序里没有 `wx.loadSubpackage`** —— 它是**小游戏**的 API（官方路径 `minigame/dev/api/subpackages/`）。小程序侧只有 `wx.preDownloadSubpackage`，而官方明确说它「只开放了下载 worker 分包的能力，还不支持下载普通类型的分包」 | 2026-10-25 实测：DevTools 模拟器 App 上下文里 `wx` 共 594 个 API，可枚举属性与原型属性**都没有** `loadSubpackage`，`wx.canIUse('loadSubpackage') === false`。**进入普通分包的正确方式就是直接 `navigateTo`**，框架会自行下载分包再跳转（实测 800ms 内进入）。守卫在 `unit-test.cjs` 的 `R-LOAD` 组；`app.js` 里 `ensurePkgStep`/`ensurePkgCad` 仍在用它（历史遗留，带导航兜底故不影响功能，但「不跳页」那一级从未真正生效） |
| 16 | ⚠️ **worker 分包不减小「上传整包」总量，只改变下载时机** —— DevTools 的「代码依赖分析」图里 worker 分包单独成块、**不计入**它显示的「主包 1.09MB」；但「代码质量 → 主包大小（应小于 1.5M）」判的是**上传整包**（主包 + worker 分包 + `project*.config.json`） | 所以会同时看到「主包 1.09MB」和「主包大小未通过」—— **不是数据矛盾，是两个口径**。依据：DevTools 导出的 `analyse-data.json` 里 `MainPackage:app.json` 的 `deps` **包含 `workers/`**（app.json 的 workers 字段引用它）。⚠️ 阈值单位是 **1.5×1000000 = 1,500,000 B**（不是 1.5MiB）——DevTools **显示**大小用 ÷1048576（pkg-cad 1.75MB / pkg-step 899KB / pkg-dwg 741KB / workers 415KB 逐一验证），但那条红线按 1.5e6 判。⚠️ **这条不阻断上传**（2026-09-15 该 App 在主包 1791KB 时就已通过真机验证并可用）；真正减小上传包的只有：① 把内容压小（gzip/裁剪）；② 挪进**普通分包**（普通分包才是真正的独立下载单元，worker 分包不是）。守卫见 `tools/product-size.mjs`（同时输出「主包(业务)」与「上传整包」两个口径） |

> 11/12/13 的数据与来源见 `doc/ios-phase1-verdict.md`。13 的回归守卫在 `tools/unit-test.cjs`（`R-PKG` 组：替身让前两次实例化失败才走兜底分支——**模拟器里分包在本地磁盘，第一级必然成功，兜底路径在模拟器上零覆盖**）。
> 症状速查表见 [`doc/troubleshooting.md`](doc/troubleshooting.md)。

---

## 3. 架构不变量（不要破坏）

### 3.1 分包与产物

| 分包 | 内容 | 体积（brotli） |
|---|---|---|
| `pkg-cad` | `occt-primary.wasm.br` — BREP 核心 + Emscripten 运行时 | 1,801 KB |
| `pkg-step` | `occt-secondary.wasm.br` — STEP 读链闭包 | 896 KB |
| 主包 `workers/lib/` | `occt-wasm.js` — Emscripten glue（命名版 primary，已打 worker 守卫） | ~285 KB（未压缩） |
| `pkg-dwg` | `libredwg.wasm.br` — LibreDWG DWG→ASCII DXF（**独立 wasm，非 wasm-split**） | 738 KB |
| 主包 `workers/lib/` | `libredwg.js` — LibreDWG glue（构建期由 `patch-glue.cjs` 强制 worker 守卫） | ~64 KB（未压缩） |

**DWG 路径与 OCCT 完全隔离**：独立分包 `pkg-dwg` + 独立 Worker `workers/dwg-worker.js` + 独立桥 `core/dwg-bridge.js`。LibreDWG wasm 只 import 18 个函数、无 globals/table/memory import，**不涉及** §3.2 的 shared globals / `PH_MAX` placeholder / 两阶段实例化顺序。`pkg-dwg` **不进 `preloadRule`**（只在真正打开 DWG 时下载，见约束 #9）。

**DWG 实测约束（不可回退）**：① 必须**保持源版本输出**（不降级目标 R2000/R12）——降级会让 LibreDWG 写出空 `ENTITIES`；② 同一 wasm 实例**只能转一个文件**（连续转换会挂起）→ 一文件一 Worker，切换即 `terminate()`；③ 首版只有线框几何，含 3D 实体的图纸（`metadata.solids > 0`）会弹可关闭提示，建议用户预先导出 STEP/STL。

### 3.2 加载序列（严格顺序，不可调整）

```js
// 1) JS 创建 shared globals（初值硬编码自 OCCT 全局定义）
const shared = {
  '%yn': new WXWebAssembly.Global({ value: 'i32', mutable: true }, 10934640), // 堆栈指针
  '%zn': new WXWebAssembly.Global({ value: 'i32', mutable: true }, 0),
};

// 2) placeholder 命名空间：预填充普通对象（1..21095），不能用 Proxy
const phNS = {};
for (let i = 0; i <= 21095; i++) phNS[String(i)] = makeForwarder(i); // → primaryTable.get(i)

// 3) 实例化 primary（通过 glue 的 instantiateWasm 钩子注入 shared + placeholder）
// 4) 【必须在 glue 运行 __wasm_call_ctors 之前】实例化 secondary：
//      WXWebAssembly.instantiate('pkg-step/occt-secondary.wasm.br',
//        { primary: primaryInstance.exports, shared })
//    secondary 的 elem 段会填充共享 table（否则 primary 启动期的 placeholder 调用会递归）
// 5) 放行 glue → embind 注册 → new Module.OcctKernel()
```

⚠️ **两个 wasm 分包都要在第一次实例化之前显式 ensure**（`app.ensurePkgCad()` → `app.ensurePkgStep()`），不能只靠 `preloadRule`：pkg-cad 的 preloadRule 挂在 welcome 上，从聊天等**非首页入口冷启动**时页面栈里没有 welcome ⇒ 不触发 ⇒ primary wasm 从未下载 ⇒ `pkg-cad/occt-primary.wasm.br=>load wasm failed!`（2026-10-15 真机事故）。参考实现（只读）：`mvp/miniprogram/workers/split-run.js`

### 3.3 其它不变量

- **OCCT 只在 Worker 线程**运行；主线程只接收网格 + 元数据（避免阻塞 UI）
- Worker 内 **无 wx API**：文件字节由主线程读取后 `postMessage` 传入
- 释放：切换/关闭文件必须 `releaseAll()` + `terminate()` Worker，再新建

---

## 4. 代码放置与风格

```
miniprogram/                 # 产品工程（唯一可写处）
├── pages/                   # 页面（welcome 首页 / viewer 查看器 / test 测试页）
├── components/              # 自写组件（不引第三方 UI 库）
├── core/                    # 业务逻辑（文件接收/状态/选边/Worker 桥）
├── render/                  # 渲染层（three-platformize）
├── workers/                 # Worker（parse-worker.js / dwg-worker.js + lib/）
└── pkg-cad/ pkg-step/ pkg-dwg/   # 分包（wasm + 占位页）
```

- **语言**：TypeScript（POC 参考代码是 JS，可改写）
- **状态管理**：自写极简 store（<50 行），不引入 Pinia/Redux
- **UI**：原生 WXML + WXSS，不引 TDesign / Vant（体积）
- **错误处理**：OCCT 内部英文异常必须翻译为中文用户可读信息，不直接暴露
- **注释**：只写解释「为什么」的注释，不复述代码
- **调试/自测开关**：统一走 `core/debug.js` 的 `isDebug()`。`true` 时首页只显示「进入测试页（dev）」一个入口（示例模型与「模拟聊天转发」已迁至 `pages/test`）；`false` 时入口整体不渲染（**内容保留在 wxml，只隐藏不移除**）。判定优先级：`FORCE`（`null` = 不覆盖）> 运行环境 `envVersion`；**只有 `develop`（开发者工具/预览/真机调试）算开发态**，`trial`/`release` 都算客户使用而隐藏 → **发布无需改代码**。新增仅用于自测/联调的 UI 必须挂在这个开关下。
- **独立测试页**（`pages/test`）：入口在首页自测区末尾；页面 onLoad 同样用 `isDebug()` 兜底（非开发态显示「不可用」）。测试项注册表在 `core/worker-tests.js`（**新增/修改测试只改这里**，页面自动出入口）；平台特性探针在 `core/probes.js`（`probes-wasm/*.wasm`，逐项落盘、崩溃可恢复，iOS 自动跳过 tail-call——真机硬崩溃，见约束 #7）。

---

## 5. 提交门槛与验证口径

### 5.1 默认必跑

**唯一无条件必跑的是单元测试**（见 R7）：

```powershell
node tools\unit-test.cjs
```

改了 `tools/unit-test.cjs` 里的源码级断言时，再加跑 `node tools\mutation-test.cjs`（手法见 [`doc/assertion-guardrails.md`](doc/assertion-guardrails.md)）。

### 5.2 按改动类型追加

| 改动类型 | 追加验证 |
|---|---|
| 加载逻辑 / glue / 分包结构 | `p05-node-test.mjs`（守卫组 `R-PKG`/`R-CAD`） |
| wasm 重建（裁剪/拆分） | 体积守卫 + Golden（误差须为 0） |
| 解析 / 测量业务逻辑 | Golden 比对（相对误差 <1e-6；解析精确值 <1e-9） |
| DWG 转换路径 / DWG wasm 重建 | `dwg-node-test.cjs`（+ DWG 体积守卫） |
| 渲染 / UI | 单元测试的渲染守卫即可 |
| 改了源码级断言 | `mutation-test.cjs` |

> 具体命令、参数、WSL 重建流程与 golden 容差口径见 [`doc/wasm-rebuild.md`](doc/wasm-rebuild.md)。
> 明确要求时追加的模拟器/真机验证及其映射见 [`doc/device-verification.md`](doc/device-verification.md)。

### 5.3 报告口径（必须区分）

- 默认路径只说「**单元测试通过，未做模拟器/真机验证**」，**不许**说成「验证通过」。
- 模拟器读数**不能**当 iOS/Android 的性能结论（iOS 的 wasm 惩罚与 `workerMode` 强相关，见约束 #11）。
- 没有真机读数就不能对 iOS/Android 的耗时/崩溃表现下结论。

> 模拟器/真机验证的执行手册见 [`doc/device-verification.md`](doc/device-verification.md)。

---

## 6. 参考资料（只读）

| 内容 | 路径 |
|---|---|
| Worker 两阶段加载参考实现 | `mvp/miniprogram/workers/split-run.js` |
| POC 小程序工程（页面/探针/测试页） | `mvp/miniprogram/` |
| 平台约束详述 | `mvp/可行性验证技术报告.md` §7 |
| 拆分工具链 | `mvp/occt-trim/scripts/p05-*.sh`、`tools/wsl-run/` |
| 体积 / Golden 工具 | `mvp/tools/` |
