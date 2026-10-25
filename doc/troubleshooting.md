# 常见坑速查（症状 → 根因 → 处置）

> **何时需要读本文**：出现**异常行为、报错、或症状不明**时——真机崩溃、加载失败、页面白屏/卡住、数值对不上、自动化脚本结果异常。
> 日常改代码不需要读本文；本文是**排查时查的**，不是常驻规则。
> 平台约束本身在 `AGENTS.md` §2（改代码前必读），本文只收录「约束之外、只能靠经验记住」的坑。

---

## 1. 平台约束的典型症状速查

先按症状定位到 `AGENTS.md` §2 的约束编号，再去那儿看处置：

| 症状 | 约束 |
|---|---|
| `Function.prototype.apply was called on [object Object]` | #1 |
| 真机 `TextDecoder is not defined`（模拟器正常） | #2 |
| `readFile: permission denied` | #3 / #4 |
| 页面永久卡在「解析中」 | #5 |
| 真机打开 DWG 崩溃、模拟器正常 | #6 |
| iOS 微信闪退 | #7 |
| `missing import global` | #8 |
| 预览上传 `80058 ... exceed max limit 2MB` | #9 |
| `missing import function`（仅 iOS） | #10 |
| iOS 打开大 STEP 极慢或卡死 | #11 |
| 多 Worker 需求 | #12 |
| 真机 `load wasm failed`（模拟器正常） | #13 |

---

## 2. 约束之外的坑

| 症状 | 根因 | 处置 |
|---|---|---|
| 页面永久卡在「解析中」 | `readFile` 未回调（约束 #5） | 加超时 + 内嵌兜底 |
| 主模块启动期死循环（placeholder 递归） | secondary 实例化晚于 glue ctors | 严格按 `AGENTS.md` §3.2 的顺序 |
| **首页进同一文件正常，「从聊天打开」却报 `stage=placeholder-ns` + `pkg-cad/occt-primary.wasm.br=>load wasm failed!`** | pkg-cad 原本只挂在 welcome 的 `preloadRule` 上；从聊天冷启动直进 viewer 时页面栈里没有 welcome ⇒ preloadRule 不触发 ⇒ primary wasm 从未下载 | 新增 `app.ensurePkgCad()`，并在 viewer STEP 分支**第一次 `ensureReady` 之前**调用。守卫见 `unit-test.cjs` 的 `R-CAD` 组。⚠️ 这类「只差入口」的缺陷**模拟器零覆盖**（分包文件在本地磁盘上，必成功） |
| 加了 `ensurePkgX()` 后 `SUMMARY 0/10`，日志出现 `navigateTo with an already exist webviewId`、`initMs` 从 ~1.2s 涨到 ~13s | 前置检查里**任何**会触发跳转的路径（直接 `navigateTo`，或把导航兜底挂在分包下载的 fail 上——pkg-cad 已在 welcome 的 `preloadRule` 里、首页路径早已加载完成，再下载属「重复加载已加载分包」必然 fail） | `ensurePkgCad` 与 `ensurePkgStep` **分工不同**：前者只在实例化**之前**做「不跳页」的提前下载，失败也只 resolve；导航激活由 `warmupPkgCadByNavigation()` 负责，且**只在 Worker 实例化失败后**调用。⚠️ 抄同级方法时先问「那个分包的 preloadRule 状态是不是和我一样」——pkg-step 不在 preloadRule 里所以能提前下载成功，pkg-cad 在，抄错分级结构就是抄了个更贵的 bug |
| 真机 `split instantiate failed: ...load wasm failed`（stage=primary-ready），模拟器正常 | 自测/诊断入口直接 `createBridge()`，没做分包激活（约束 #13） | 走 `core/worker-tests.js` 的 `createReadyBridge()` 三级兜底；**不要**在别处裸建桥 |
| DWG「转换成功但图纸全空」 | 目标版本被降级（`--as r2000/r12` 会写出空 `ENTITIES`） | 保持源版本输出（`VERSION_KEEP_SOURCE = -1`） |
| DWG 第二次转换挂起 / 死锁 | 复用了同一个 LibreDWG wasm 实例 | 一文件一 Worker，切换即 `terminate()`（`dwg-bridge.dispose()`） |
| 真机打开 DWG 崩溃、模拟器正常 | glue 里 `self.location` 无守卫（worker 无 `self.location`，约束 #6） | 构建期 `tools/dwg-wasm/patch-glue.cjs` 强制加守卫，缺失即构建失败 |
| iOS 打开较大的 STEP 要几十秒~几分钟，或直接卡死 | **通常是 `workerMode` 不是 `experimental`**——标准 worker 在 iOS 上非真并行，长时间同步计算会冻住整个小程序（约束 #11） | 先看摘要里的 `worker=`：是 `standard` 就是这个问题，检查 `createWorkerCompat()` 的三条件门控。⚠️ **不要**一上来就砍 wasm 工作量——那是在标准 worker 下得出的错误方向；开对开关后 iOS 实测 **1803 ops/s，比 PC/JIT 的 1576 还快** |
| 用某个调用的慢速去外推别的调用的慢速 | 惩罚**按调用类型不同**（标准 worker 下 `getVolume` 与 `importStep` 差很多倍——这些倍率**同样作废**，只说明当时 worker 没开对） | 外推无效。判断耗时花在哪必须用 per-stage 实测（解析冒烟结果的 `stages`）。⚠️ 任何 iOS 性能数字先确认 `workerMode=experimental` |
| bench 探针 `timerZeroDiffRatio = 1` 看着像异常 | 两次 `Date.now()` 之间没有工作，落在同一毫秒是正常的 | 这是「分辨率 1ms」的正常读数。判断计时器是否被冻结要看 `elapsedMs` 是否与设定时长吻合；更强的反证是 `iterations` 差异（iOS 86 vs Android 3309） |
| 想把「总边长」改成逐边 `curveLength` 之和——**已经改了，别再改回去** | 旧的整形状 `BRepGProp::LinearProperties` 按「边出现次数」积分，闭合实体每条边有 2 个相邻面 ⇒ 同一条边被积分两次，10×20×30 的方盒给出 480（真实值 240） | 2026-10-03 起 `length = Σ edgeMeta[i].length`（edges 阶段采样时已逐条算过，白捡），同时修掉了数字与那 2 倍重复曲线积分。golden 的 `length` 已从 480 改为 240（`core/worker-tests.js` 有推导说明），别看着「和历史值不同」就改回去 |
| 模拟器报 `RENDER FAIL` 但截图有线框 | `probeRender` 原先只采样 64 个单像素，2D 细线会被整体漏采 | 已改为整帧读回统计非背景像素（`render/viewer-render.js`）；勿退回点采样 |
| 判别实验只跑了「一次成功」的路径就以为兜底被覆盖 | 模拟器里分包/资源在本地磁盘上，第一级必然成功 | 兜底分支的回归守卫必须用**让第一级失败**的替身（见 `unit-test.cjs` 的 `R-PKG` 组） |
| **拖动绕工件查阅时，拖到一定角度就拖不动了**（画面停住，甚至莫名自转） | 轨道姿态用 `(az, el)` 球坐标，且俯仰角被**硬钳制**在 `[0.05, PI-0.05]`（`EPS=0.05` ⇒ 视线距极点仅 2.86°）⇒ 拖到那儿 `el` 被钉住、画面不再变化；且该处 `up` 与视线几乎平行，three 的 `lookAt` 正交化方向对微小变化极敏感 ⇒ 画面出现自转 | 2026-10-25 起姿态改为「视线 `dir` + 屏幕上方 `up`」的**刚体帧**（`render/orbit.js`）：俯仰是 `dir` 的自然结果 ⇒ 无死区、可连续越过极点绕到工件下方；`up` 恒 ⟂ `dir` ⇒ `lookAt` 永不退化。守护见 `unit-test.cjs` 的 `R-ORBIT` 组（运行时数值断言）+ `R-VIEW` 组（接线）。⚠️ 手感等价性用 `tools/orbit-equivalence-check.mjs` 实证（新旧在旧版可工作区间逐步一致，误差 <1e-9） |
| 改写数值算法后单测全绿，但真机手感变了（画面歪 / 方向反了） | 数值断言只覆盖了「结果对不对」，没覆盖「过程等价」；方向与符号靠读代码推理容易搞反 | 用真实 three.js 投影做**逐帧对照**（`tools/orbit-*.mjs` 系列），量「模型上方向在屏幕上的角度漂移」与「极点处的有效性」；断言要同时钉住**不变量**（如 `dir·up ≈ 0`）与**旧版等价性** |
| 真机打开 STEP/BREP 报「Worker 创建失败」或直接无响应，而模拟器正常 | `app.json` 已把 worker 代码配成独立分包（`workers.isSubpackage: true`），此时 `createWorker` **必须**在 `wx.preDownloadSubpackage({packageType:"workers"})` 成功之后调用，否则平台直接报错 | 门控单源实现见 `core/worker-pkg.js`（两个桥共用）。⚠️ 基础库 < 2.27.3 没有这个 API ⇒ Worker 不可用，而 `isSubpackage` 是静态配置、**无降级路径**。已核实 2.x 系列 2023-06 封版、活跃用户远高于 2.27.3；真机实测读到过 SDKVersion 3.17.4。**尚未经本项目真机验证**（2026-10-25 引入，待扫码验证） |
| worker 分包下载失败后一直失败，重试也没用 | `core/worker-pkg.js` 的模块级缓存只在**成功**时保留；失败会清空以便重试 | 若反复失败先看 `wx.preDownloadSubpackage` 的 `fail` 原因（多为网络）。⚠️ 别把失败吞成 `resolve` —— 那会变成「看起来能跑、实际时好时坏」的幽灵故障 |
| `tools/product-size.mjs` 报主包体积虚高，且明细里仍出现 `workers/lib/occt-wasm.js` | 守卫从 `app.json` 的 `subpackages` 读分包根目录，但 **worker 分包不在 `subpackages` 里**（是单独的 `workers` 字段） | 守卫必须一并读 `app.json.workers`（对象形态且 `isSubpackage:true` 时，其 `path` 目录独立成包）。2026-10-25 漏读导致主包虚高 5.4KB |
| **点「进入测试页」没反应，页面停在首页**，而单测全绿 | 用了 `wx.loadSubpackage` 做分包预下载 —— **小程序里没有这个 API**（它是**小游戏**的 API，官方路径 `minigame/dev/api/subpackages/`）。实测：模拟器 App 上下文里 `wx` 共 594 个 API，可枚举属性与原型属性都没有它，`wx.canIUse('loadSubpackage') === false` | **直接 `navigateTo` 到分包页面**即可，框架会自行下载分包再跳转（实测 800ms 内进入，18 个测试项正常渲染）。小程序侧只有 `wx.preDownloadSubpackage`，官方明确说它「只开放了下载 worker 分包的能力，还不支持下载普通类型的分包」。⚠️ 这类缺陷形态恶劣：不报错不崩溃，只是那条路径**永远不执行** ⇒ 单测抓不到，只有真跑才发现。守卫：`unit-test.cjs` 的 `R-LOAD` 组 |
| 测试页某项报「示例不存在：box.step」 | 测试项与样本**不在同一个包里**：测试项在 `pkg-dev/worker-tests.js`，它 require 的是**同包**的 `./samples.js`；而 `box.step` 被留在了主包 `assets/samples.js`（给生产排障路径 `core/experiments.js` 用） | 分包之间**没有同步 require**（跨包要 `require.async`），所以同包样本必须**自成一套**：`pkg-dev/samples.js` 持有**全部 10 个**样本（含 box.step 副本），主包那份只给排障路径用。两份 `box.step` 内容必须一致（守卫：`R-WPKG` 组） |
| 模拟器里 `product-automator` 报 `SUMMARY 7/10`，STL/glTF/GLB 三项 FAIL（geometry + facePickPass） | **陈旧 golden**：`dacfffc`（feat(mesh): STL/GLTF 支持线框模式与选边选面）让网格格式**派生出了边和面**（边 18 / 面片 6），但 `tools/product-automator.cjs` 的 golden 还写着 `edgeCount: 0`，且 `expectFace` 用 `volume != null` 判「有无面」 | golden 改为 `edgeCount: 18, faces: 6`，`expectFace` 改读 `faces` 字段。权威值见 `unit-test.cjs` 的 `R-MESH` 组。⚠️ 功能扩展后**必须同步更新验证脚本的 golden**，否则一直红，掩盖真实问题 |
| **DevTools 同时显示「主包 1.09MB」和「主包大小（应小于 1.5M）未通过」** | 两个面板**口径不同**，不是数据矛盾：①「代码依赖分析」图里 worker 分包**单独成块**（`packageType="subpackage"`）、不计入它显示的「主包」（`packageType==null`）；②「代码质量 → 主包大小」判的是**上传时的整包** —— 含 worker 分包 | 依据：DevTools 导出的 `analyse-data.json` 里 `MainPackage:app.json` 的 `deps` 列表**包含 `workers/`**（app.json 的 workers 字段引用它）⇒ worker 分包被算进「主包」。⚠️ **单位陷阱**：DevTools **显示**大小用 ÷1048576（已用 pkg-cad 1.75MB / pkg-step 899KB / pkg-dwg 741KB / workers 415KB 逐一验证），但「1.5M」这条红线对应 **1.5×1000000 = 1,500,000 B** —— 若按 1.5MiB 算，所有口径都「通过」，与实际显示矛盾。⚠️ **worker 分包不减小上传包总量**（主包+workers 的字节数与 workers 留在主包时完全相同）——「把 worker 挪进分包以让主包变小」对上传体积毫无帮助。⚠️ **这条不阻断上传**（2026-09-15 该 App 在主包 1791KB 时就通过真机验证并可用） |

---

## 3. 两类「入口数据」必须分开对待

聊天素材是典型场景：

| 来源 | 性质 | 允许交付次数 |
|---|---|---|
| `App.onShow` / `globalData` 捕获 | **事件驱动**：每次从聊天打开新文件都写入一条**新**记录 | 每次一条 |
| `wx.getEnterOptionsSync()` / `getLaunchOptionsSync()` | **静态**：全程是同一份「本次启动」参数 | 全会话一次 |

把静态参数当成事件流反复消费，会让拿到它的页面（如 viewer 的 `onShow`）判定「又来一个文件」而不断重定向，症状是**页面被反复重建**，而不是一个安静的空数据。

⇒ 进入参数兜底**只补一次**（`app.js` 的 `_enterScanned`）；闸只拦兜底、**不拦** `globalData.forwardMaterial`（后者事件驱动，拦了会静默吞掉第二次打开）。守卫见 `unit-test.cjs` 的 `R-FWD` 组。
