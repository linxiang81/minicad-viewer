# AGENTS.md — 数模快读 开发规则

> 本文件面向 AI 编码助手，只包含**编码规则与工程约定**：
> 硬性规则 / 平台约束 / 架构不变量 / 代码放置与风格 / 常用命令 / 验证要求 / 常见坑。

---

## 1. 硬性规则（违反即视为错误）

| # | 规则 | 原因 |
|---|---|---|
| R1 | **不要向 `mvp/` 写入任何文件**（可读取、可复制、可作为参考） | `mvp/` 是 POC 归档，保持不可变以便追溯 |
| R2 | 产品代码只放在根目录的 `miniprogram/`（及后续 `src/` 等），不放进 `mvp/` | 归档与产品分离 |
| R3 | 不引入会显著膨胀体积的依赖（TDesign / Vant / lodash 全量等） | 主包 ≤2MB，分包各 ≤2MB |
| R4 | 不改动 `mvp/` 下已交付的 wasm 产物；若需重新构建，用 `mvp/occt-trim/scripts/` 的脚本重建后复制到产品目录 | 产物需可复现 |
| R5 | 任何跨 wasm 模块的改动都必须保持 §3 的加载序列与 ABI 不变，改动后必须跑 §6 的验证 | 该 ABI 是 iOS 可用的唯一解 |
| R6 | 不要提交 `node_modules/`、构建产物、真实 AppID | 仓库卫生 |
| R7 | 🚦 **默认不做微信开发者工具（DevTools）模拟器验证，也不做 iOS/Android 真机验证**；**单元测试通过即可提交代码**。只有任务方**明确要求**（明确点名要跑模拟器 / 要跑真机 / 要出真机截图或读数）时才执行这两类验证 | 模拟器与真机验证成本高：模拟器要占 DevTools IDE、真机要人工扫码且易被残留实例坑住；而**这些验证覆盖不到绝大多数改动的真实风险**。把「提交门槛」定在单元测试上，才不会因为无法自动化的验证而卡住交付 |

> **R7 的读法**：
> - **默认路径**：改代码 → 跑 `node tools\unit-test.cjs`（通过）→ 提交。**到此为止，不要自己去拉 DevTools 或真机。**
> - **例外**：任务里出现「跑一下模拟器」「上真机看看」「iOS 验证」「Android 验证」「要真机读数/截图」等**明确指令**时，才按 §5 / §6 执行对应的 DevTools 自动化或 `tools/ios-remote.cjs`。
> - **报告口径**：没跑模拟器/真机时，如实说「单元测试通过，未做模拟器/真机验证」，**不要**说成「验证通过」。

---

## 2. 平台约束（改动代码前必读）

> 以下 13 条全部经真机实测。**违反任一条都会导致真机崩溃或功能不可用。**

| # | 约束 | 必须这样做 |
|---|---|---|
| 1 | `eval` / `new Function` 在小程序被禁用 | wasm 构建必须带 `-sDYNAMIC_EXECUTION=0`（否则 embind 初始化崩溃） |
| 2 | `-Oz` 构建下 `TEXTDECODER` 默认假定 TextDecoder 存在 | 显式 `-sTEXTDECODER=1`（否则真机 `TextDecoder is not defined`） |
| 3 | FileSystemManager **不能读分包内文件** | 数据件放主包；或改为 `require()` 内嵌 JS |
| 4 | FileSystemManager **只支持 `.json` / `.wasm`** 后缀 | 其他后缀一律 `permission denied`，需改后缀 |
| 5 | 真机 `readFile` 可能既不回调 success 也不 fail | 所有 readFile 都要加超时兜底 |
| 6 | Worker 内无 `self.location` | glue 必须保留守卫 `typeof self !== 'undefined' && self.location` |
| 7 | iOS 上 `return_call` **导致微信进程崩溃**（不可 catch） | 构建禁用 `-mtail-call`；不要引入任何 tail-call 代码 |
| 8 | iOS **不暴露** wasm 导出的可变全局 | 不要依赖 `instance.exports.someGlobal`；走 JS 创建 shared globals |
| 9 | 同一 `preloadRule` 的所有分包**总和 ≤ 2MB**（错误码 80058）；且 preloadRule 是「进入页面后空闲时静默下载」，**不保证在需要 wasm 的页面加载内核之前完成**；页面栈里没出现过那个页面就**完全不触发** | **每个含 wasm 的分包都要有显式的 `ensurePkgX()`**（`app.js`），不能只靠 preloadRule；从聊天/分享等**非首页入口冷启动**时 preloadRule 不生效 |
| 10 | iOS **不接受 `Proxy`** 作为 imports 对象 | placeholder 命名空间用预填充普通对象，不要用 Proxy |
| 11 | 🚨 **iOS 上必须开 `useExperimentalWorker`**，否则 wasm 计算慢几十倍、大文件直接打不开 | 官方说明「iOS 下实验 worker 的 JS 运行效率比非实验 worker 提升数倍」。`core/worker-bridge.js` 的 `createWorkerCompat()` 已按 iOS + 基础库 ≥2.13.0 + 实现提供 `onProcessKilled` 三条件门控。**实测（2026-10-11 真机，workerMode=experimental）**：`getVolume` **1803** ops/s（标准 worker 仅 28.53，且**超过 PC/JIT 的 1576**）；GL13035 import 从「死在 +38.7~40.4 s」变成 **1848 ms**（PC 1530 ms）、06L.stp **8611 ms**（PC 7970 ms）。<br>⚠️ **「iOS 比 Android 慢 39×」是标准 worker 下的误测，已作废**（那批 bench 打的是没开开关的桥）。曾据此写下「唯一有效杠杆是砍 wasm 工作量、优先级按 iOS 排」，方向性误导。**先确认 workerMode 再解读任何 iOS 性能数字**；看到慢先查 workerMode，别急着砍工作量。<br>三条不能省的配套：① 能力探测而非写死（旧实现/模拟器不认这个 options 会直接抛，把链路搞挂）② **必须有 `onProcessKilled` 才开** —— 没有回收通知时这次回收完全不可见（不回调也不报错），在飞任务会挂到预算超时；③ 只对 iOS 开（官方只对 iOS 说明了差异）。详见 `doc/ios-phase1-verdict.md` §1.28–§1.30 |
| 12 | **小程序最多只能创建 1 个 Worker**（创建下一个前必须 `terminate()`）；Worker 内无 `wx` API；Worker 之间不能互相发消息 | 不能用线程池/多 Worker 分摊。所有分片、让出、降级都必须发生在**单个** Worker 内部 |
| 13 | `wx.loadSubpackage` 报 success **不代表** Worker 内 `WXWebAssembly.instantiate` 读得到分包 wasm | 真机实测仍会 `load wasm failed`；需导航到分包占位页激活。**任何自己 `createBridge()` 的地方（测试页/诊断入口）都必须走三级兜底**，照抄 `viewer._createReadyBridge` |

> 第 11/12/13 条的数据与来源见 `doc/ios-phase1-verdict.md`。第 13 条的回归守卫在
> `tools/unit-test.cjs`（`R-PKG` 组，替身让前两次实例化失败才走兜底分支 —— 模拟器里
> 分包在本地磁盘上，第一级必然成功，**兜底路径在模拟器上是零覆盖**）。

---

## 3. 架构不变量（不要破坏）

### 3.1 wasm-split 双分包

| 分包 | 内容 | 体积（brotli） |
|---|---|---|
| `pkg-cad` | `occt-primary.wasm.br` — BREP 核心 + Emscripten 运行时 | 1,801 KB |
| `pkg-step` | `occt-secondary.wasm.br` — STEP 读链闭包 | 896 KB |
| 主包 `workers/lib/` | `occt-wasm.js` — Emscripten glue（命名版 primary，已打 worker 守卫） | ~285 KB（未压缩） |
| `pkg-dwg` | `libredwg.wasm.br` — LibreDWG DWG→ASCII DXF（**独立 wasm，非 wasm-split**） | 738 KB |
| 主包 `workers/lib/` | `libredwg.js` — LibreDWG glue（构建期由 `patch-glue.cjs` 强制 worker 守卫） | ~64 KB（未压缩） |

**DWG 路径与 OCCT 完全隔离**：独立分包 `pkg-dwg` + 独立 Worker `workers/dwg-worker.js` + 独立桥
`core/dwg-bridge.js`。LibreDWG wasm 只 import 18 个函数、无 globals/table/memory import，因此
**不涉及** §3.2 的 shared globals / `PH_MAX` placeholder / 两阶段实例化顺序。`pkg-dwg` **不进
`preloadRule`**（只在真正打开 DWG 时才下载；见约束 #9）。

**DWG 实测约束（不可回退）**：
- 必须**保持源版本输出**（不降级目标 R2000/R12）——降级会让 LibreDWG 写出空 `ENTITIES`；
- 同一 wasm 实例**只能转一个文件**（连续转换会挂起）→ 一文件一 Worker，切换即 `terminate()`；
- 首版只有线框几何：`INSERT/块`、`TEXT/MTEXT`、`DIMENSION`、`HATCH`、`3DSOLID/ACIS` 均不可见；
  含 3D 实体的图纸（`metadata.solids > 0`）会弹出可关闭提示，建议用户预先导出 STEP/STL。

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

⚠️ **两个 wasm 分包都要在第一次实例化之前显式 ensure**（`app.ensurePkgCad()` →
`app.ensurePkgStep()`），不能只靠 `preloadRule`：pkg-cad 的 preloadRule 挂在 welcome 上，
从聊天等**非首页入口冷启动**时页面栈里没有 welcome ⇒ 完全不触发 ⇒ primary wasm
从未下载 ⇒ `pkg-cad/occt-primary.wasm.br=>load wasm failed!`（2026-10-15 真机事故）。

参考实现（只读）：`mvp/miniprogram/workers/split-run.js`

### 3.3 其它不变量

- **OCCT 只在 Worker 线程**运行；主线程只接收网格 + 元数据（避免阻塞 UI）
- Worker 内 **无 wx API**：文件字节由主线程读取后 `postMessage` 传入
- 释放：切换/关闭文件必须 `releaseAll()` + `terminate()` Worker，再新建

---

## 4. 代码放置与风格

```
miniprogram/                 # 产品工程（唯一可写处）
├── pages/                   # 页面（welcome 首页 / viewer 查看器）
├── components/              # 自写组件（不引第三方 UI 库）
├── core/                    # 业务逻辑（文件接收/状态/选边/Worker 桥）
├── render/                  # 渲染层（three-platformize）
├── workers/                 # Worker（parse-worker.js + lib/occt-wasm.js）
├── pkg-cad/                 # 分包（primary wasm + canvas 页）
└── pkg-step/                # 分包（secondary wasm + 加载占位页）
```

- **语言**：TypeScript（POC 参考代码是 JS，可改写）
- **状态管理**：自写极简 store（<50 行），不引入 Pinia/Redux
- **UI**：原生 WXML + WXSS，不引 TDesign / Vant（体积）
- **错误处理**：OCCT 内部英文异常必须翻译为中文用户可读信息，不直接暴露
- **注释**：只写解释「为什么」的注释，不复述代码
- **调试/自测开关**：统一走 `core/debug.js` 的 `isDebug()`。`true` 时首页（`pages/welcome`）
  只显示「进入测试页（dev）」一个入口；示例模型（9 个格式入口）与「模拟聊天转发（dev）」
  已迁至测试页（`pages/test`），首页不再保留。`false` 时入口整体不渲染（**内容保留在 wxml，
  只隐藏不移除**，便于随时恢复自测）。
  判定优先级：`FORCE`（`null` = 不覆盖）> 运行环境 `envVersion`；**只有 `develop`
  （开发者工具 / 预览 / 真机调试）算开发态显示**，`trial`（体验版）与 `release`（正式版）
  都算「客户使用」而隐藏 → **发布无需改代码**；仅当需要「develop 下也隐藏」或
  「客户环境强制显示」时才改 `FORCE`。新增仅用于自测/联调的 UI 必须挂在该开关下。
- **独立测试页**（`pages/test`）：入口在首页自测区末尾；页面 onLoad 同样用 `isDebug()`
  兜底（非开发态显示「不可用」）。测试项注册表在 `core/worker-tests.js`（**新增/修改测试
  只改这里**，页面自动出入口：内核两阶段加载、解析冒烟、DWG、内存探针、取证）；
  平台特性探针在 `core/probes.js`（`probes-wasm/*.wasm`，逐项落盘、崩溃可恢复，
  iOS 自动跳过 tail-call——真机硬崩溃，见平台约束 #7）。

---

## 5. 常用命令

### WSL 目录约定（必须遵守）

本项目在 WSL 侧产生的一切目录**必须放在 `~/dev/minicad-viewer/`**（可用 `MINICAD_WSL_ROOT` 覆盖），
**不要再写进用户根目录 `~/`**。现有布局（脚本默认值已指向这里）：

| 目录 | 内容 |
|---|---|
| `~/dev/minicad-viewer/libredwg-src` | LibreDWG 源码（由 `build.sh` clone 并钉在固定 commit，**不入库**） |
| `~/dev/minicad-viewer/libredwg-build-wasm` / `libredwg-build-native` | wasm / 本机构建目录（可再生，删除即重建） |
| `~/dev/minicad-viewer/dwg-wasm-out` | wasm 产物（再复制进 `miniprogram/pkg-dwg` 与 `workers/lib`） |
| `~/dev/minicad-viewer/dwg-fixture` / `dwg-corpus` / `scratch` | 测试件生成器、语料、临时文件 |
| `~/dev/minicad-viewer/emsdk` | Emscripten 5.0.3 工具链 |
| `~/dev/minicad-viewer/poc-occt` | POC 阶段的 OCCT 构建产物（`mvp-occt-build` / `p05-split` / `nametest*`） |

要求：**`~` 下不留任何本项目条目**（含符号链接），保持根目录干净。

- 历史遗留：`mvp/`（只读归档）里的 POC 脚本**硬编码** `~/emsdk`、`~/mvp-occt-build`、`~/p05-split`，
  这些链接**已移除**，所以归档脚本不再可直接运行。若确需复跑 POC，临时建链即可：
  ```bash
  ln -s ~/dev/minicad-viewer/emsdk ~/emsdk
  ln -s ~/dev/minicad-viewer/poc-occt/mvp-occt-build ~/mvp-occt-build
  ln -s ~/dev/minicad-viewer/poc-occt/p05-split ~/p05-split
  # 用完删除（只删链接，不动数据）：rm ~/emsdk ~/mvp-occt-build ~/p05-split
  ```
- 产品侧脚本（`tools/dwg-wasm/*`）已全部使用新路径，不依赖任何 `~/` 链接；
  构建缓存（`libredwg-build-*`、`dwg-fixture`）删掉后会由脚本自动重建，
  **从零重建已验证与已提交产物逐字节一致**（wasm 与 fixture 均如此）。
- 备份/回滚：
  ```bash
  tar -C ~/dev -I pigz -cpf ~/dev/minicad-viewer-backup-$(date +%Y%m%d-%H%M%S).tar.gz minicad-viewer
  ```

### 5.0 默认必跑（提交门槛）

> 提交门槛只看这一组；其中**唯一无条件必跑**的是 `unit-test.cjs`（见 R7、§6.0）。
> 其余按改动类型挑选（对照 §6.0 的表）。

```powershell
# ★ 单元测试（默认唯一必跑的验证；通过即可提交 —— 见 R7）
node tools\unit-test.cjs

# 体积守卫（pkg-cad ≤2MB / wasm.br ≤1.9MB）
node mvp\tools\size-guard.mjs

# 拆分产物 Node 联调（两阶段实例化 + Golden 校验；改动 glue/加载逻辑后必跑）
# 注意：--ext 相对 mvp/tools/ 解析，且默认值就是 dist-split-ext，直接不带参数即可
node mvp\tools\p05-node-test.mjs

# 源码级守护的「有牙」自证：故意改坏生产代码，断言守护会叫（见 §6.2）
node tools\mutation-test.cjs

# 诊断面「逐字搬运」核对：基线钉在 7acf336（架构深化实施前），29 个方法逐个比对
node tools\verify-verbatim-move.cjs

# DWG（LibreDWG）纯 Node 回归：产物 wasm.br + glue 转换 fixture 并与 golden 比对（误差 <1e-6）
node tools\dwg-node-test.cjs

# Golden 生成（改动测试件或 wasm 后）
node mvp\tools\gen-tests.mjs
node mvp\tools\golden.mjs --dist <裁剪版 dist 目录> --baseline <基线 dist 目录>

# 单模块体积分析
node mvp\tools\wasm-sections.mjs <file.wasm>
node mvp\tools\wasm-globals.mjs  <file.wasm>

# PC（JIT）吞吐基线：与真机 bench-probe 同输入同循环，给 iOS/Android 读数当第三个对照点
node tools\bench-node.mjs

# 两刀（area 逐面求和 / length 逐边去重）在样本上砍掉了多少 wasm 工作量（PC/JIT）
# 自证：box.step 的 240/480/2200 必须逐位复现，否则以非零码退出
node tools\knife-node.mjs C:\path\1.STEP C:\path\GL13035.step
```

### 5.1 模拟器 / 真机命令（**默认不跑**，明确要求时才用）

> 这些命令要占 DevTools IDE、真机还要人工扫码，且历史上被残留实例坑过多次。
> 默认提交门槛只看单元测试（§6.0）；**只有任务方明确要求**时，才执行下面这组命令。

```powershell
# DevTools 自动化验证（需 DevTools 开启「服务端口」；suite: all|probes|g2|g3|gate0|gate05|split）
node mvp\tools\automator-full.cjs --suite split

# 产品 DevTools 自动化（9 格式示例全链路，golden 比对）
node tools\product-automator.cjs

# 测试页自动化（pages/test：内核两阶段加载 + 解析冒烟 golden + 特性探针）
node tools\test-page-automator.cjs

# pick 系 automator 全量回归（9 个脚本顺序跑，脚本之间会清掉残留 DevTools 实例）
# ⚠️ 会强制杀掉本机所有微信开发者工具进程，跑之前先关掉自己开的窗口
bash tools/run-automator-regression.sh

# 运行版本水印（模拟 release 环境，不必上线）
node tools\badge-automator.cjs

# iOS 真机自动化（Windows DevTools + 扫码真机调试；脚本会拉起 IDE 并等扫码）
#   probe     —— 连通性实验：真机连接 → 读设备信息 → 截图落盘
#   test-page —— 测试页断言，逐项续跑（崩了重扫码即可从断点继续）
node tools\ios-remote.cjs probe
node tools\ios-remote.cjs test-page
node tools\ios-remote.cjs test-page --only=kernel-load,parse-step --fresh
```

Android 真机验证**没有自动化脚本**：需在 DevTools 里点【真机调试】、用安卓机上的微信
扫码，同样只在明确要求时执行。真机结果需回传 JSON 存档。

### 5.2 WSL 侧重构建（仅在需要重建 wasm 时）

```bash
wsl -d Ubuntu -- bash -l mvp/occt-trim/scripts/wsl-setup.sh        # 环境
wsl -d Ubuntu -- python3 /mnt/e/<repo>/mvp/occt-trim/scripts/apply-trim.py   # 裁剪补丁
wsl -d Ubuntu -- bash -l mvp/occt-trim/scripts/p05-build-g.sh      # 带 name 段构建

# DWG：构建 LibreDWG wasm + 打 worker 守卫 + brotli（产物只落 ~/dwg-wasm-out，再手工复制进产品目录）
wsl -d Ubuntu -- bash -l tools/dwg-wasm/build.sh
# DWG：重建测试 fixture 与 golden（native dwg2dxf，自建图纸，无第三方语料）
wsl -d Ubuntu -- bash -l tools/dwg-wasm/build-fixture.sh
```

---

## 6. 验证要求（改动后必须自证）

### 6.0 提交门槛（默认口径）

**默认只要求单元测试通过即可提交**（见 R7）：

```bash
node tools\unit-test.cjs
```

这条是**唯一默认必跑**的验证。以下 §6.1 表格里标了「模拟器」「真机」的项，
**在任务方没有明确要求时一律跳过**，不要自己发起 DevTools / 真机流程。

| 改动类型 | 默认必跑（提交门槛） | 按需追加（**仅在明确要求时**） |
|---|---|---|
| 加载逻辑 / glue / 分包结构 | `node tools\unit-test.cjs`（`R-PKG` / `R-CAD` 等守卫组）+ `p05-node-test.mjs` | DevTools `--suite split` + 双端真机 |
| wasm 重建（裁剪/拆分） | `node tools\unit-test.cjs` + 体积守卫（`size-guard.mjs`）+ Golden（`golden.mjs` 误差须为 0） | 双端真机 |
| 解析 / 测量业务逻辑 | `node tools\unit-test.cjs` + Golden 比对（相对误差 <1e-6；解析精确值 <1e-9） | — |
| DWG 转换路径（`pkg-dwg` / `dwg-worker` / `dwg-bridge`） | `node tools\unit-test.cjs` + `node tools\dwg-node-test.cjs`（golden 相对误差 <1e-6） | 模拟器 `node tools\product-automator.cjs --sample plan.dwg` + 双端真机 |
| DWG wasm 重建 / glue 变更 | `node tools\unit-test.cjs` + `node tools\product-size.mjs`（pkg-dwg ≤2MB、wasm.br ≤1.9MB）+ `tools\dwg-node-test.cjs` | 双端真机 |
| 渲染 / UI | `node tools\unit-test.cjs`（渲染逻辑的源码级守卫） | DevTools 模拟器 + 至少一台真机 |
| 测试页（`pages/test` / `core/worker-tests.js` / `core/probes.js`） | `node tools\unit-test.cjs`（测试项注册表的源码级守卫） | `node tools\test-page-automator.cjs` + `node tools\product-automator.cjs` |
| 运行版本水印（`core/debug.js` 的 `versionBadge()`） | `node tools\unit-test.cjs` | `node tools\badge-automator.cjs`（**模拟 release，不必上线**）+ 体验版真机看观感 |
| 改动源码级守护（`tools/unit-test.cjs` 里的 regex 断言） | `node tools\unit-test.cjs` + `node tools\mutation-test.cjs`（故意改坏生产代码，断言守护会叫）—— 见 §6.2 | — |

**「正式版只有上线才能验」是个伪约束**：automator 的 `mockWxMethod` 能把
`wx.getAccountInfoSync` 整个换成任意返回值，于是在开发者工具里就能模拟
develop / trial / release / 取不到。改任何**按 envVersion 分支**的代码时，
用 `tools/badge-automator.cjs` 这套写法，不要把验收推到上线那天。
⚠️ 断言要**两层**：`data`（函数层）+ DOM 节点数（渲染层）。只查 data 证明不了
「文案置空但节点仍在」——界面上仍会留空标签/占位。

### 6.1 模拟器 / 真机验证（默认不跑，明确要求时才跑）

以下两类验证**默认不做**（R7）。仅在任务方明确要求时才执行，并按对应小节准备：

| 类型 | 工具 | 何时跑 | 章节 |
|---|---|---|---|
| 微信开发者工具（DevTools）模拟器 | `tools/product-automator.cjs` / `tools/test-page-automator.cjs` / `mvp/tools/automator-full.cjs` | 明确要求「模拟器验证」时；且需 DevTools 开启「服务端口」 | §5.1 |
| iOS / Android 真机 | `tools/ios-remote.cjs`（iOS）/ 真机调试（Android） | 明确要求「真机验证 / 真机读数 / 真机截图」时 | §6.3 |

⚠️ **为什么默认不跑**：模拟器有完整浏览器全局（TextDecoder / WebAssembly 等），真机没有——
历史上多次出现「模拟器通过、真机失败」。但反过来也一样：**没有真机读数就不能对
iOS/Android 的耗时/崩溃表现下结论**。所以这两类验证的定位是「按需取证」，
而不是「提交前的必过关卡」：默认按单元测试把关，真机结论只在真跑过之后才写进报告。

⚠️ **不要拿模拟器读数当 iOS/Android 性能结论**：iOS 的 wasm 惩罚与 workerMode 强相关
（约束 #11），模拟器上的耗时对 iOS 用户没有参考价值；同理，**没有真机读数就不能声称
「iOS 上如何」**。报告里要区分「单元测试通过」与「模拟器/真机验证通过」两种口径。

### 6.2 源码级守护的「有牙」自证（`tools/mutation-test.cjs`）

`tools/unit-test.cjs` 里有大量**源码级 regex 断言**（钉「这段代码不许被改坏」）。
它们有三种失明方式，都会让守护在代码已经坏掉时**依然绿着**：

1. **注释喂饱** —— 注释里出现同样的词就算匹配。实证：`core/bridge-factory.js`
   的 JSDoc 写着「① ensurePkgCad（…）」，真调用在更靠后处，于是
   「ensurePkgCad 出现在 ensureReady 之前」这条断言在**真调用被删后仍然绿**。
2. **名字是超集** —— `/__pickAmbiguityAudit/` 也匹配 `__pickAmbiguityAuditX`。
3. **函数被注释掉** —— `function __x(` 的字样还在，但函数已经没了。

因此源码级断言必须：**① 比对前先剥注释**（`stripComments`）；
**② 钉函数声明/调用形态而不是裸名字**（`/function __x\(/`、`/__x\(/`）；
**③ 能用运行时断言就别用正则** —— `R-DIAGW` 直接 `require` 两个诊断 module，
要求基线里的每个诊断名都还在且**是函数**。

改任何源码级断言后，跑：

```bash
node tools\mutation-test.cjs
```

它把 `miniprogram/` 复制到 `.tmp/` 沙箱，逐个施加 15 种**真实世界会发生的退化**
（容差改值、1/w 插值退化成朴素 lerp、裁决变非单调、投影行列约定写错、
工厂删掉 ensurePkgCad、诊断方法改名/注释掉/从导出表摘掉、页面把诊断方法抄回一份…），
断言对应守护确实变红。守护失声 ⇒ 断言本身有盲区，必须先修断言。

### 6.3 iOS 真机验证通路（`tools/ios-remote.cjs`）

> **默认不跑**（R7）。仅在任务方明确要求真机验证时才执行本节流程。

Windows 上的 DevTools 即可驱动 iPhone，**不需要 Mac / Xcode / Apple 开发者账号**：
官方 automator 的 `Tool.enableRemoteDebug` 会把工具桥接到真机，脚本侧靠
`Tool.onRemoteDebugConnected` 事件判定连上了（`tools/ios-remote.cjs`）。

**唯一必须人参与的一步**：脚本拉起 IDE 并开始监听后，在 IDE 里点【真机调试】、
用 iPhone 上的微信扫码。

**前置条件（缺一个都连不上）**：
- 账号已加为该小程序的**体验成员/开发者**；
- PC 与 iPhone **同一 Wi-Fi**；
- ⚠ **iOS「微信 → 设置 → 本地网络」已允许** —— 首连会弹「微信想要加入本地网络」，
  不允许则一直连不上。**这一条不弹第二次，不主动查会以为是别的问题。**

```bash
node tools\ios-remote.cjs probe        # 先跑这个：验证通路本身通不通
node tools\ios-remote.cjs test-page    # 再跑断言：kernel-load + parse-step + evidence
```

退出码刻意三分，因为处置完全不同：

| 码 | 含义 | 处置 |
|---|---|---|
| 0 | 全过 | — |
| 1 | **断言没过** | 改代码 |
| 2 | **断线/崩溃** | 重开 iPhone 微信、重扫一次码，跑同一条命令**从账本断点续跑** |
| 3 | 环境未就绪 | CLI 路径 / IDE / 扫码环节 |

**崩溃续跑为什么成立**（两条记录分开，别混）：
- **进度**记在 PC 侧 `logs/ios-remote-ledger.json`，粒度 = 一个测试项，每项跑完立刻记账。
  续跑跳过的是**已 pass** 的项；`fail`/`timeout` 一律重跑——崩在它后面 ≠ 它没过。
- **死在哪一阶段**由产品侧的 stage-guard 写前日志兜住（`parse-worker.js` 的
  `guardStage`：`setStorageSync` 先落「即将进入 stage」再放行，进程死在同步调用里，
  storage 最后一条就是确切失败阶段），由 `evidence` 测试项读出。

**两个别踩的坑**：
- 不要用 `systemInfo().platform === 'ios'` 判断「连上真机了」——**DevTools 模拟器选 iPhone 机型时同样返回 `ios`**，
  该判据恒成立。真/假的唯一可靠信号是 `Tool.onRemoteDebugConnected` 事件。
- 不要让脚本打**正式版线上小程序**（产生假用户行为数据、污染数据分析）。
  真机自动化只打开发包。

**实例唯一性（本通路头号故障源）**：「脚本起 IDE → 你在那个窗口点真机调试 → 扫码」隐含一一对应，
但**实例会残留** —— 上一轮结束时 `child.kill()` 只杀 `cmd.exe` 包装，IDE 本身活着；下一轮 CLI 又起新实例。
于是「你点的窗口」与「脚本连的端口」不属于同一个，扫码**静默发给错误的实例**：
表现为 iPhone 显示「已连接」而脚本收不到事件，一直等到超时 —— **症状与「扫码失败」同形，根因完全不同**。
脚本已加两道防线：启动前**端口占用预检**（有残留就立刻 exit 3 并说明症状，不干等 15 分钟）、
退出时**清理自起实例**。若你手动开过 DevTools，请先全部关掉再跑。

⚠ 期间**别让 iPhone 息屏**：`onHide` 后 iOS 会挂起 WeChat 进程，automator 调用全部停住。
脚本会调 `wx.setKeepScreenOn`（仅真机有效）兜底；若它失败会显式提示，届时需手动改系统「自动锁定」。

---

## 7. 常见坑（症状 → 根因 → 处置）

| 症状 | 根因 | 处置 |
|---|---|---|
| `Function.prototype.apply was called on [object Object]` | 小程序禁用 `new Function`，embind 初始化失败 | 重新构建加 `-sDYNAMIC_EXECUTION=0` |
| 真机 `TextDecoder is not defined`（模拟器正常） | `-Oz` 默认 `TEXTDECODER=2` | 加 `-sTEXTDECODER=1` |
| `missing import global` | 依赖了 wasm 导出的可变全局 | 改走 JS 创建 shared globals（§3.2） |
| `missing import function`（仅 iOS） | 用了 Proxy 作 imports 对象 | 改预填充普通对象 |
| 页面永久卡在「解析中」 | `readFile` 未回调 | 加超时 + 内嵌兜底 |
| `readFile: permission denied` | 读了分包内文件 / 后缀非白名单 | 数据件放主包 + `.json` 后缀 |
| 预览上传 `80058 ... exceed max limit 2MB` | `preloadRule` 多分包合计超 2MB | 只预下载一个包 |
| DWG「转换成功但图纸全空」 | 目标版本被降级（`--as r2000/r12` 会写出空 `ENTITIES`） | 保持源版本输出（`VERSION_KEEP_SOURCE = -1`） |
| DWG 第二次转换挂起 / 死锁 | 复用了同一个 LibreDWG wasm 实例 | 一文件一 Worker，切换即 `terminate()`（`dwg-bridge.dispose()`） |
| 真机打开 DWG 崩溃、模拟器正常 | glue 里 `self.location` 无守卫（worker 无 `self.location`） | 构建期 `tools/dwg-wasm/patch-glue.cjs` 强制加守卫，缺失即构建失败 |
| **首页进同一个文件正常，但「从聊天打开」报 `stage=placeholder-ns` + `pkg-cad/occt-primary.wasm.br=>load wasm failed!`** | pkg-cad 原本只挂在 welcome 的 `preloadRule` 上；从聊天冷启动直进 viewer 时页面栈里没有 welcome ⇒ preloadRule 不触发 ⇒ primary wasm 从未下载 | 新增 `app.ensurePkgCad()`，并在 viewer STEP 分支**第一次 `ensureReady` 之前**调用。守卫见 `tools/unit-test.cjs` 的 `R-CAD` 组。⚠️ 这类「只差入口」的缺陷模拟器零覆盖：分包文件在本地磁盘上，必成功 |
| 加了 `ensurePkgX()` 之后 `SUMMARY 0/10`，日志出现 `navigateTo with an already exist webviewId`、`initMs` 从 ~1.2s 涨到 ~13s | 前置检查里**任何**会触发跳转的路径：① 直接 `navigateTo`；② 把导航兜底挂在 `loadSubpackage` 的 fail 上 —— 而 pkg-cad 在 welcome 的 `preloadRule` 里、首页路径早已加载完成，再 load 属「重复加载已加载分包」必然 fail ⇒ 每次 STEP 加载都被带进二级导航 | `ensurePkgCad` 与 `ensurePkgStep` **分工不同**：前者只在实例化**之前**做「不跳页」的提前下载，失败也只 resolve；导航激活由 `warmupPkgCadByNavigation()` 负责，且**只在 Worker 实例化失败后**调用。⚠️ 抄同级方法时要问「那个分包的 preloadRule 状态是不是和我一样」——pkg-step 不在 preloadRule 里所以能 load 成功，pkg-cad 在，抄错分级结构就是抄了个更贵的 bug |
| 模拟器报 `RENDER FAIL` 但截图有线框 | `probeRender` 原先只采样 64 个单像素，2D 细线会被整体漏采 | 已改为整帧读回统计非背景像素（`render/viewer-render.js`）；勿退回点采样 |
| iOS 微信闪退 | wasm 含 `return_call` | 禁用 `-mtail-call` |
| 主模块启动期死循环（placeholder 递归） | secondary 实例化晚于 glue ctors | 严格按 §3.2 顺序 |
| 真机 `split instantiate failed: ...load wasm failed`（stage=primary-ready），模拟器正常 | 自测/诊断入口直接 `createBridge()`，没做分包激活（约束 #13） | 走 `core/worker-tests.js` 的 `createReadyBridge()` 三级兜底；**不要**在别处裸建桥 |
| iOS 打开较大的 STEP 要几十秒~几分钟，或直接卡死 | **通常是 `workerMode` 不是 `experimental`** —— 标准 worker 在 iOS 上非真并行，长时间同步计算会冻住整个小程序（约束 #11） | 先看摘要里的 `worker=`：是 `standard` 就是这个问题，检查 `createWorkerCompat()` 的三条件门控（iOS + 基础库 ≥2.13.0 + 实现提供 `onProcessKilled`）。⚠️ **不要**一上来就砍 wasm 工作量 —— 那是在标准 worker 下得出的错误方向；开对开关后 iOS 实测 **1803 ops/s，比 PC/JIT 的 1576 还快**，GL13035 从「死在 39 s」变成 1848 ms |
| 用某个调用的慢速去外推别的调用的慢速 | 惩罚**按调用类型不同**（标准 worker 下 `getVolume` 约 55× vs `importStep` 约 9× —— 这些倍率**同样作废**，只说明当时 worker 没开对） | 外推无效。判断耗时花在哪必须用 per-stage 实测（解析冒烟结果里的 `stages`）。⚠️ 任何 iOS 性能数字先确认 `workerMode=experimental`，否则整批结论都不成立 |
| bench 探针 `timerZeroDiffRatio = 1` 看着像异常 | 两次 `Date.now()` 之间没有工作，落在同一毫秒是正常的 | 这是「分辨率 1ms」的正常读数。判断计时器是否被冻结要看 `elapsedMs` 是否与设定时长吻合（PC / iOS / Android 实测均为 1，elapsed 正常）。更强的反证是 `iterations` 差异（iOS 86 vs Android 3309）——计时器冻结不可能产生这种分化 |
| 想把「总边长」也改成逐边 `curveLength` 之和——**已经改了，别再改回去** | 旧的整形状 `BRepGProp::LinearProperties` 按「边出现次数」积分，闭合实体每条边有 2 个相邻面 ⇒ 同一条边被积分两次，10×20×30 的方盒给出 480（真实值 240） | 2026-10-03 起 `length = Σ edgeMeta[i].length`（edges 阶段采样时已逐条算过，白捡）。**同时修掉了数字与那 2 倍重复曲线积分。** golden 的 `length` 已相应从 480 改为 240（`core/worker-tests.js` 有推导说明），别看着「和历史值不同」就改回去 |
| 判别实验只跑了「一次成功」的路径就以为兜底被覆盖 | 模拟器里分包/资源在本地磁盘上，第一级必然成功 | 兜底分支的回归守卫必须用**让第一级失败**的替身（见 `tools/unit-test.cjs` 的 `R-PKG` 组） |
| 从微信聊天打开文件后**空白页**，且原生 ⋯ 菜单点不开、回不到首页、弹窗突现又缩回 | `consumeForwardMaterial` 的进入参数兜底每次都重读 `wx.getEnterOptionsSync()`，而它全程返回**同一份**数据 ⇒ 同一文件反复交付 ⇒ `viewer.onShow` 无限 `redirectTo`、页面被持续重建 | 进入参数兜底**只补一次**（`app.js` 的 `_enterScanned`）。⚠️ 闸只拦兜底、**不拦** `globalData.forwardMaterial`（后者是事件驱动的，每次打开新文件都是新意图，拦了会静默吞掉第二次打开）。守卫见 `tools/unit-test.cjs` 的 `R-FWD` 组 |

**两类「入口数据」必须分开对待**（聊天素材是典型）：

| 来源 | 性质 | 允许交付次数 |
|---|---|---|
| `App.onShow` / `globalData` 捕获 | **事件驱动**：每次从聊天打开新文件都写入一条**新**记录 | 每次一条 |
| `wx.getEnterOptionsSync()` / `getLaunchOptionsSync()` | **静态**：全程是同一份「本次启动」参数 | 全会话一次 |

把静态参数当成事件流反复消费，会让拿到它的页面（如 viewer 的 `onShow`）判定「又来一个文件」
而不断重定向，症状是**页面被反复重建**，而不是一个安静的空数据。

---

## 8. 参考资料（只读）

| 内容 | 路径 |
|---|---|
| Worker 两阶段加载参考实现 | `mvp/miniprogram/workers/split-run.js` |
| POC 小程序工程（页面/探针/测试页） | `mvp/miniprogram/` |
| 平台约束详述 | `mvp/可行性验证技术报告.md` §7 |
| 拆分工具链 | `mvp/occt-trim/scripts/p05-*.sh` |
| 体积 / Golden 工具 | `mvp/tools/` |
