# 方案 B：DWG → ASCII DXF 本地转换（独立 wasm），复用现有 DXF 渲染

> 实施需切换到可写代码的 agent（本模式只能写计划文件）。
>
> 本计划只做**方案 B**。方案 A（识别+引导）与方案 C（DXF 保真度）均不在本轮范围。

## 0. 目标与非目标

- **目标**：在 Worker 内用**独立 wasm**（LibreDWG）把 `.dwg` 本地转成 **ASCII DXF**，交给现有 `parseDXF` 渲染。**全程不上传**（满足 PRD §6.3）。
- **非目标**：DXF 保真度扩展（INSERT/块、TEXT、HATCH、DIMENSION）、DWG 写回/导出、3D 实体（ACIS/3DSOLID）建模渲染、ipt/iam、IGES、聊天「用XX打开」DWG（无稳定 MIME）。

## 1. 已核实事实（勿再假设）

| 事实 | 来源 |
|---|---|
| LibreDWG 许可 = **GPL-3.0-or-later**（强 copyleft） | LibreDWG 仓库 README / GPL-3.0 |
| LibreDWG **reader 已完成，可读所有 DWG 版本**；部分 R2010+ 高级对象会被跳过 | 上游 README |
| `dwg2dxf`：DWG→DXF（ascii 或 binary、minimal 或 full、可指定版本），**上游自述约 90% 覆盖率** | 上游 README |
| 可裁剪体积：`--disable-write`（不需要 DWG 写出）、`--disable-python`、`--disable-bindings`、`--disable-docs`、`--enable-release` | 上游 README |
| **不可用 `--disable-dxf`**（会去掉 DXF in/out，本方案必需） | 上游 README |
| `--with-dxf-precision` 默认 16，上游推荐 rfc(6) | 上游 README |
| 上游未提供 wasm/Emscripten 构建，需自建 | 上游 README 无相关说明 |
| `parseDXF(buffer)` 只吃 **ASCII**：二进制 DXF 抛 `DXF_BINARY_UNSUPPORTED`；按 **latin-1 逐字节**解码；`\r\n|\n|\r` 均可 | `miniprogram/core/dxf-parser.js:10-15, 126-135` |
| 解析器**忽略** `TEXT/MTEXT/INSERT/HATCH/DIMENSION` | `miniprogram/core/dxf-parser.js:2-4` |
| 2D 渲染/测量/工具栏已在 `parseDXF` 产物上工作（`viewer.setDXF`） | `miniprogram/pages/viewer/index.js`、`core/model.js` |
| 平台约束 #4：FSM 只认 `.json/.wasm`；#5 读文件需超时兜底；#9 `preloadRule` 合计 ≤2MB；§3.3 Worker 无 wx API | `AGENTS.md` §2/§3.3 |
| 体积余量：主包 1,112.9/2,048 KB；pkg-cad 1,801.9 KB；pkg-step 897.3 KB | `node tools/product-size.mjs` |

## 2. 数据丢失预期（交付前必须先对齐口径）

| 环节 | 会丢什么 | 依据 |
|---|---|---|
| DWG → DXF（LibreDWG） | **约 10% 实体**；R2010+ 部分高级对象被跳过 | 上游自述 90% coverage |
| DXF → 渲染（现有解析器） | **`TEXT/MTEXT/INSERT/HATCH/DIMENSION` 全部忽略** → 图框/标题栏（块）、文字、尺寸标注、填充不可见 | `dxf-parser.js:2-4` |
| 3D DWG | `3DSOLID`/ACIS 实体**不会**变成 3D 网格；只可能显示二维线框 | DXF 路径不解析 ACIS |
| 文字类字段 | 解析器按 latin-1 解码，UTF-8 中文图层名会乱码 | `dxf-parser.js:132` |

**结论**：方案 B 单独交付 = 「**能打开并看到几何线框**」，**不是**"完整还原图纸"。

> 回答"有没有不明显丢数据的方案"：**有，但不在本计划内**——不走 DXF 中间层，直接用 LibreDWG 的文档模型提取几何（含 INSERT 展开、TEXT/HATCH 自行处理），即 **B-native**。它能绕开上游 DXF writer 的约 10% 损失，并把块/标注的取舍握在自己手里；代价是自建提取层，工作量显著大于 B，且**同样受 GPL-3 约束**。「零丢失」不存在：任何 CAD 渲染都要把曲线细分、把标注取舍，ACIS/代理对象本质上无法还原。

## 3. Gate（未通过不得进入实施）

| Gate | 内容 | 不过的后果 |
|---|---|---|
| **G0 法务** | **GPL-3.0 对闭源小程序分发的书面结论**（含 Tencent 审核合规） | **本计划整体作废**；无法用 LibreDWG，只能回到引导（方案 A）或放弃 DWG |
| **G1 体积** | LibreDWG wasm（原始 + br）+ glue 实测；wasm 分包 ≤2MB；glue 计入主包后主包 ≤2MB | 体积不可行 → 作废 |
| **G2 平台** | WeChat flags 构建可在 Worker 内按路径实例化分包 wasm（复用 OCCT 既有模式）；**iOS 优先** | 不可行 → 作废 |
| **G3 覆盖率** | 真实 DWG 语料上转换成功率、产物可被 `parseDXF` 解析的比例 | 明显低于 90% → 需重估价值 |

## 4. 实施任务（有序）

### 阶段 A：wasm 构建（WSL，仅产工具链产物）
- **A1** 取 LibreDWG master；`autogen.sh` → `emconfigure ./configure --disable-write --disable-python --disable-bindings --disable-docs --enable-release --with-dxf-precision=rfc`（**保留** dxf 模块）。
- **A2** 导出 C 入口：包装"内存 → FS 临时文件 → `dwg_read_file` → 写 DXF → 读回"，或直接编译 `programs/dwg2dxf.c` 的逻辑，导出 `dwg_to_dxf(uint8_t* in, int len, uint8_t** out, int* outLen)`；`-sEXPORTED_FUNCTIONS` + `-sEXPORTED_RUNTIME_METHODS=['cwrap','FS']`。
- **A3** Emscripten flags（AGENTS §2）：`-sDYNAMIC_EXECUTION=0`、`-sTEXTDECODER=1`、**禁用 tail-call**、`-sENVIRONMENT=worker`、`-sMODULARIZE=1`、`-sALLOW_MEMORY_GROWTH=1`、`-sFORCE_FILESYSTEM=1`。
- **A4** 强制 **ASCII DXF 输出**（关闭 binary）；输出目标版本默认 **R2000**，R12 作为备选矩阵项（R12 兼容性更高但会退化 SPLINE/ELLIPSE）。
- **A5** 测量并记录：wasm 原始/br 体积、glue 体积、转换耗时（小/中/大 DWG）、峰值内存。**产出 G1/G3 报告。**
- **A6** 构建脚本落 `tools/`（**不得写入 `mvp/`**，除非用户显式授权 `AGENTS.md §R1` 例外）。

### 阶段 B：产品集成
- **B1** `app.json` 新增分包 `pkg-dwg`（含 `pages/loading/index` 占位页，复制 `pkg-step` 模式）；**不加 `preloadRule`**（约束 #9）。
- **B2** `app.js` 新增 `ensurePkgDwg()`，镜像 `ensurePkgStep()`（导航触发下载 + 20s 兜底 + `notifyPkgDwgReady`）。
- **B3** `workers/lib/libredwg.js`（glue，主包）+ `workers/dwg-worker.js`（主包）：`init` 实例化 `pkg-dwg/…wasm.br`（按路径，复用 OCCT 的两阶段经验）；`convert` 返回 DXF 字节；消息形态沿用 `progress`/`fatal` 以便主线程统一上报（§3.3）。
- **B4** `core/dwg-bridge.js`：`ensureReady()/convert(bytes)/isReady()/getFatal()/getLastError()/onProgress()/dispose()`；回传二进制按 `worker-bridge.js:20-28` 的 `detectWire` 经验做 typed/buffer/plain 兜底。
- **B5** `core/file-intake.js`：`detectFormat` 加 `dwg`；`pickFile.extension` 加 `dwg`。
- **B6** `core/model.js` 新增 `dwg` 分支：`readFileBuffer` → `dwgBridge.convert` → `parseDXF` → 附 `metadata.format='DWG'` 与 `timings{readMs,convertMs,parseMs}`。
- **B7** `pages/viewer/index.js`：`KNOWN` 加 `dwg`；`modelKind='dxf'`（复用 2D 渲染/测量/工具栏）；`startLoad` 对 dwg **只创建 dwg bridge、不创建 OCCT bridge**（同一页面同一时刻只需一个 Worker）；进度文案加"转换图纸…"；`load.ok` 增加 `convertMs`。
- **B8** `core/errors.js`：LibreDWG/转换错误 → 中文可读；移除 DWG 的"不支持"分支。
- **B9** `core/log.js`：字段白名单增加 `convertMs`。
- **B10** 大文件保护：转换独立超时（与 12s 读超时分离）、回传 DXF 体积上限与降级提示。

### 阶段 C：验证
- **C1** `tools/unit-test.cjs`：对 LibreDWG 产出的 DXF 跑 `parseDXF`，断言实体数/图层/bbox（纯 Node，无需 wx）。
- **C2** `tools/dwg-node-test.cjs`：Node 内加载 wasm 完成转换 → 与 golden 比对（相对误差 <1e-6）。
- **C3** Golden 语料：新建 DWG 测试件（可用 LibreDWG `dwgadd`/`dwgwrite` 从现有 DXF 样品反向生成小 DWG）；**注意 GPL-3 传染性与仓库/产品的许可合规**，语料不入 `mvp/`。
- **C4** `node tools/product-size.mjs` + 主包预算核验。
- **C5** DevTools 模拟器：小/中/大 DWG、损坏 DWG、非 DWG 冒充 `.dwg`、含大量 INSERT/HATCH 的图纸。
- **C6** **双端真机**（iOS 优先）：分包下载触发、wasm 实例化、内存与崩溃、转换耗时、中文图层名表现。

## 5. 失败模式与处置

| 失败 | 处置 |
|---|---|
| LibreDWG 读失败（损坏/不支持版本/被跳过的对象） | 中文提示"该 DWG 无法解析"，附可复制诊断；`load.fail` 记录 `convertFail` |
| 转换成功但无几何实体 | 提示"图纸中没有可显示的几何"，对应 `DXF_NO_GEOMETRY` 语义 |
| 转换超时 / OOM | 独立超时 + 体积前置提示（超大图纸建议先在 CAD 中处理） |
| DXF 回传体积过大 | 上限截断并提示；必要时改为分片回传或降级为明确错误 |
| 分包下载失败 | 复用 `ensurePkgStep` 的失败/兜底语义 |
| 中文图层名乱码 | 已知限制，写入文档；后续如需修正要改 `parseDXF` 的解码（本计划不含） |

## 6. 回滚

`pkg-dwg` 是**独立按需分包**：移除 `app.json` 中的分包与 `startLoad` 的 dwg 分支即可完全回滚，**不影响** `pkg-cad`/`pkg-step`/OCCT ABI 与现有格式。

## 7. 待确认决策

1. **G0 法务**：GPL-3.0 结论——这是唯一能让本计划作废的门，建议优先拿到。
2. **DXF 输出目标版本**：默认 R2000（保真更高，解析器支持 LWPOLYLINE/ELLIPSE/SPLINE）；若实测解析失败率高，回退 R12。
3. **交付口径**：是否接受"**能看几何线框、看不到块与标注**"作为首版 DWG 体验（不接受则必须追加方案 C 或 B-native）。
4. **DWG 语料来源与合法性**（GPL-3 与第三方图纸的再分发问题）。

---

## 8. 实施记录（本轮已完成）

### 8.1 用户决策（已确认）

| 决策 | 结论 |
|---|---|
| G0 法务 | **已由用户确认**（用户明确选择「已有 GPL-3 结论，继续集成」）→ 进入实施 |
| 实施路径 | **只做方案 B**（DWG→ASCII DXF→现有 `parseDXF`），**不做 B-native** |
| 交付口径 | **接受仅几何线框**（无块/文字/标注/3DSOLID） |
| 文字 | 本轮**未实现**；后续若做，限定「ASCII 单线字体」，不做中文（CJK 需改渲染层 + 字体体积评估） |
| 方案 C | **不做**（复核结论：上限更低且工作量相同，见 `tools/dwg-wasm/B-NATIVE-REVIEW.md`） |

### 8.2 与计划原文的偏差（均有实测依据）

1. **A4 作废**：不降级目标版本。实测 R2000/R12 目标会把 `ENTITIES` 写空 → 改为**保持源版本**
   （`VERSION_KEEP_SOURCE = -1`）。
2. **DWG 语料**：上游 `test/test-data` 是单实体夹具（141 个里 117 个无块），**不能代表真实图纸**；
   测试件改为用 LibreDWG 公共 API **自建**（`tools/dwg-wasm/gen-fixture.c`），golden 由 native
   `dwg2dxf` 产出，无第三方图纸再分发问题。
3. **`-sENVIRONMENT=worker,node`**（计划写 worker）：为让 C2 的纯 Node 回归能加载同一份 wasm；
   WeChat 内仍走 worker 分支，代价约 1–2 KB。

### 8.3 落地内容

| 位置 | 内容 |
|---|---|
| `miniprogram/pkg-dwg/` | `libredwg.wasm.br`（737.8 KB）+ `pages/loading/index`（占位页，**不进 preloadRule**） |
| `miniprogram/workers/lib/libredwg.js` | LibreDWG glue（63.8 KB，构建期强制 worker 守卫） |
| `miniprogram/workers/dwg-worker.js` | 独立 Worker：wasm 按路径实例化 + 二进制通道探测 + 体积/输入上限 |
| `miniprogram/core/dwg-bridge.js` | `ensureReady/convert/isReady/getFatal/getLastError/getWire/onProgress/dispose`；转换独立超时 90s |
| `miniprogram/app.js` | `ensurePkgDwg()` / `notifyPkgDwgReady()`（镜像 pkg-step 语义） |
| `core/file-intake.js` / `core/model.js` / `core/errors.js` / `core/log.js` | 格式识别、`dwg` 分支（read→convert→parseDXF）、错误码、`convertMs` 白名单 |
| `pages/viewer/index.js` | `dwg` → `modelKind='dxf'`；只创建 dwg 桥；进度「转换图纸…」；`cleanup` 释放 dwgBridge |
| `pages/welcome/*` | 支持格式文案 + 「图纸 DWG」「3D 实体 DWG」示例（DWG 能力提示改由打开后按需弹出，不在首页预告） |
| `tools/dwg-wasm/` | 构建脚本、harness、glue 守卫补丁、brotli、fixture/golden 生成、语料扫描与复核报告 |

### 8.4 验证结果（本轮实测）

| 项 | 结果 |
|---|---|
| 体积（`tools/product-size.mjs`） | 主包 1202.1 KB、pkg-dwg 738.4 KB、wasm.br 737.8 KB → **SIZE_GUARD_PASS** |
| 纯 Node 单测（`tools/unit-test.cjs`） | **74 passed / 0 failed**（含 LibreDWG 产物与 golden 一致性、新错误码、`.dwg` 脱敏） |
| DWG golden（`tools/dwg-node-test.cjs`） | **12 passed / 0 failed**（实体/图层/段数一致，总长与 bbox 相对误差 <1e-6） |
| 真实 DWG 抽样（141 文件全量已跑） | 转换 141/141、0 崩溃；100/141 产出可渲染几何；p50 59 ms |
| DevTools 模拟器（C5） | **9/9 PASS**（含 `plan.dwg`：`load.ok {fmt:"dwg", readMs:4, initMs:650, convertMs:47, edges:4}`，bbox 误差 0） |
| 双端真机（C6） | **未执行**（需要真机；AGENTS §6 要求不可省略） |

### 8.5 本轮发现并修复的两个问题

1. **`pkg-dwg` 缺 `.wxml`/`.wxss`** → IDE 编译报「未找到 pkg-dwg/pages/loading/index.wxml」。
   补齐（与 `pkg-step` 占位页同形，保持导航触发下载时不闪烁）。
2. **`probeRender` 的 2D 假失败**：原来只采样 8×8=64 个单像素，而 2D 线框是细线，
   同一张图 DXF 得 `nonBg=2`、DWG 得 `nonBg=0`（截图证明两者都已渲染）→ DWG 自动化被误判
   `RENDER FAIL`。改为**整帧读回后全量统计非背景像素**（>4M 像素才退回点采样）：
   DWG `nonBg=6405`（`samples=2962440`），全量 9/9 PASS。
   `probeRender` 只被诊断/自动化调用，不在渲染循环内。

### 8.6 剩余风险 / 待办

- **真机验证未做**：分包下载触发、`WXWebAssembly` 按路径实例化 `.br`、内存与崩溃、转换耗时、
  中文图层名表现（latin-1 解码 → 乱码，属已知限制）。
- **观感未用真实图纸验证**：请提供 2–3 张真实工程 DWG 复核（计划 §7.4 仍未解决）。
- `probeRender` 整帧读回在设备上会产生约 12MB 临时缓冲（仅诊断路径调用，非用户路径）。

### 8.7 增量：含 3D 实体（ACIS）图纸的可关闭提示

真实图纸复核（用户提供的 `visualization_-_condominium_with_skylight.dwg`，1.4MB）暴露了一个体验问题：
模型空间 75 个实体里 **52 个是 `3DSOLID`**（其余为 LIGHT/INSERT/VIEWPORT），可渲染的只有 3 个
`LWPOLYLINE` + 2 个 `LINE`；7 个 INSERT 的块内也全是 3DSOLID。文件体积主要来自 ACIS 数据 +
635 个 `OBJECTS`（渲染/材质/天光）+ 134KB 缩略图，**不是**二维线稿。native `dwg2dxf` 得到完全相同的
实体直方图，排除转换器问题。

实现：

- `core/dxf-parser.js`：遍历时顺带统计被忽略实体类型（`skipped`），并在 `DXF_NO_GEOMETRY` 异常上携带
  该计数（不增加额外遍历）。
- `core/errors.js`：新增 `DWG_SOLID_MODEL` ——「该图纸为3D实体模型，当前支持不完整，建议预先导出
  STEP/STL格式」；`DWG_NO_GEOMETRY` 文案里的「首版」改为「当前」。
- `core/model.js`：`metadata.solids = 3DSOLID + REGION + BODY`；无可渲染几何时按 `solids` 区分
  「3D 实体模型」与「真的空图纸」。
- `pages/viewer`：`metadata.solids > 0` 时弹出**可关闭**提示卡（标题「3D 实体模型」+ 关闭 × + 知道了）；
  与首次引导不叠层（引导关闭后再弹）；`__diag` 暴露 `solidNotice` 供自动化断言。
- `core/log.js`：白名单增加 `solids`，上报 `dwg.solid` 事件（可观测这类图纸的占比）。

验证：

- 新增自建 fixture `fixtures/solid-r2000.dwg`（LINE + ACIS box，无第三方图纸）→ 示例 `solid.dwg`
- `unit-test.cjs` **84/84**（+3：solid fixture 渲染实体/`skipped['3DSOLID']`/总长 golden）
- `product-automator.cjs` **10/10 ALL PASS**，且新增逐样例断言：仅 `solid.dwg` 出现提示且可关闭，
  其余样例（STEP/BREP/STL/DXF/DWG/glTF/GLB）断言**不出现**提示（防回归）
- 用户真实文件：`skipped = {3DSOLID:52, INSERT:7, LIGHT:8, VIEWPORT:2}` → `solids = 52` → 提示显示
- `product-size.mjs`：主包 1217.6 KB（含新示例）→ SIZE_GUARD_PASS

### 8.8 增量：首页文案精简 + 主按钮居中（并修掉换行）

用户三次迭代后的最终口径：

- 首页**不再预告** DWG 能力边界（「DWG 在本机转为 DXF…」删除）——打开后按需提示即可；
- 删除 iOS 相关提示与「也可在聊天中长按…」提示；随之移除已无引用的 `isIOS` 探测与 `.hint.warn` 样式；
- 删掉「从微信聊天中选择 CAD 文件」提示行，信息合并进主按钮；
- 主按钮文案：`选择文件打开` → **`从聊天中选择文件`**。

**修掉的真问题**：按钮文字被折成两行。DOM 实测 `.pick = 184×62`，且 `.btn-block { width:100% }`
**从未生效**——微信原生 `<button>` 忽略 `width`（含 `%` 与 `rpx`），始终按 shrink-to-fit 排布；
10 字文案在 184px 内容盒里放不下 → 折行，白占 21px 高度。

修法：`.cta { display:flex; justify-content:center }` 包住按钮，`.pick { flex: 0 0 520rpx; white-space: nowrap }`
（用 flex-basis 给宽度，绕开原生 button 忽略 width 的行为），并让 `.hero { text-align:center }`
整体居中。

实测结果（DevTools DOM + 截图）：`.pick = 270×41`（**单行**）、`offset.left = 60.14`、
页面中心 195 = 按钮中心 195.14（**居中**）、hero 高度 163 → **142px**、控制台 0 异常。

> 取舍说明：首屏只有标题/副标题/主按钮三行，居中且不等宽的胶囊按钮比左对齐 + 满宽色块更轻、留白更均衡；
> 下方示例列表仍保持左对齐，首屏作为独立的「欢迎块」呈现。

### 8.9 增量：自测区开关（区分「开发」与「客户使用」）

首页「示例模型（模拟器自测）」整块（9 个格式示例入口 + 「模拟聊天转发（dev）」）在**客户使用**时
不应出现，但代码保留以便随时自测。

- 新增 `core/debug.js`：`isDebug()`，判定优先级 `FORCE`（`null`=不覆盖）> 运行环境 `envVersion`。
  **只有 `develop`（开发者工具 / 预览 / 真机调试）算开发态显示**；`trial`（体验版）与 `release`
  （正式版）都算客户使用 → 隐藏。环境取不到时按客户态处理（宁可不显示自测内容）。
- `pages/welcome`：`showSelfTest = debug.isDebug()`；wxml 用 `<block wx:if>` 整块包裹，
  **内容保留、只隐藏不移除**。
- **发布无需改代码**：上传审核发布的版本自动隐藏；仅当需要「develop 下也隐藏」或
  「客户环境强制显示」时才改 `FORCE`。
- AGENTS §4 已写入该开关的影响范围与判定规则，并要求新增自测 UI 必须挂在该开关下。
- 验证：
  - `unit-test` **94/94**（+10：`decide` 五种环境/覆盖组合、`isDebug()` 三种环境、无 wx 时不泄漏）
  - DevTools 实测两态：`FORCE=null`（默认）→ `showSelfTest=true`、`.sample=10`、「示例模型（模拟器自测）」
    在列、dev 转发按钮存在；临时 `FORCE=false` → `showSelfTest=false`、`.sample=0`、该区整体消失；
    两态控制台均 0 异常，随后已恢复 `FORCE=null`
  - `product-automator --sample solid.dwg` ALL PASS（首页改动未影响加载链路）




