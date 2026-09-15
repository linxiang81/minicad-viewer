# 微信小程序 STEP/STL 模型查看器开发计划（审核修订版 v2.0）

> 项目代号：MiniCAD Viewer（沿用原文档）
> 本文档是对 `research/STEP模型查看微信小程序开发计划.md`（v1.0，原文保持不动）的审核修订版，**替代其作为后续开发执行基线**。
> 核心约束不变：纯客户端解析与渲染，模型文件不离开设备。
> 审核方法：逐条对照微信官方文档（supportedMaterials / WXWebAssembly / 分包加载 / 多线程 Worker）与依赖库现状（occt-wasm / OpenCascade.js / three-platformize / dxf）核实。
> 说明：本计划不提供工时/人数/周期估算，以阶段顺序、依赖关系与决策门槛（gate）表达节奏；估时由团队评审时自行补充。

---

## 0. 核心矛盾（一页判定）

本项目技术上的**核心矛盾**：产品价值主张（CAD 内核级精确测量，误差 <0.1%）必须引入 OCCT；而小程序平台只允许"代码包内 ≤2MB 的 `.wasm` / `.wasm.br`"这一种 wasm 运行形态——无 buffer 实例化、无网络/用户目录加载（各绕行方案逐项判定见附录 A）。

化解该矛盾的唯一主路径（裁剪构建）分解为**三道连环门槛**，全部围绕同一个 wasm 产物，任一失败即触发 §5 阶段 0 回退梯子：

| 门槛 | 内容 | 失败含义 |
|---|---|---|
| G1 体积 | 裁剪后 `.wasm.br` ≤1.9MB（brotli 压缩率约 22% → 容纳约 8-9MB 未压缩 OCCT 子集） | 放不进任何分包 |
| G2 运行时 | 保守 flags（关 tail-calls / wasm-exceptions，SIMD 可选）构建在 WXWebAssembly 上 iOS(JSC) / Android(V8) 双端实例化且计算正确 | 小程序跑不了这枚 wasm |
| G3 部署 | Worker × 跨包路径 instantiate 组合成立 | 只能主线程解析（≤10MB 降级）或换放置方案 |

**反例说明矛盾本质**：若放弃 OCCT 精确测量（改纯 JS 网格近似），上述矛盾立即消失、包体毫无压力——因此回退梯子终点是**团队产品决策**而非技术问题；这也解释了为什么阶段 0 是硬门槛而非普通验证。

**次要矛盾**（门槛通过后仍伴随，但可分级缓解、非全有全无）：iOS 内存压力与 Worker postMessage 数据复制（R4/R5）。

---

## 1. 审核结论（对 v1.0 的判定）

**总体判定**：需求规格部分（原文档 §1）质量较高，可作为需求基线沿用；但技术架构存在 **1 个致命错误**和若干事实性错误，按 v1.0 执行会在阶段 1 中期遭遇不可逾越的包体限制，必须先修正再执行。

### 1.1 致命问题（原架构不成立）

| # | v1.0 主张 | 审核结论 | 依据 |
|---|---|---|---|
| A1 | 主用 occt-wasm（~4.5MB brotli），"塞进 30MB 总包限制内"（阶段 0 决策）；架构图另称分包内 wasm 为 1.5-2MB（自相矛盾） | 小程序**单个分包/主包 ≤ 2MB**（总包 30MB）。wasm 文件计入所在分包体积，4.5MB 的 `.wasm.br` 无法放入任何分包。且 `WXWebAssembly.instantiate(path, imports)` **只接受代码包内路径**，不能从 CDN/网络动态加载（v1.0 的 CDN 兜底路线亦不可行）。补充核查（2026-09）：小程序 JS 运行时**不暴露标准 `WebAssembly` 全局对象**（微信 8.0 起以 WXWebAssembly 替代），故"从多分包读 chunk → 内存拼接 → `WebAssembly.instantiate(bytes)`"路线也不成立，逐项判定见附录 A | 微信官方《分包加载》《WXWebAssembly》；社区实证见 §10 |
| A2 | ——（由 A1 推出） | 唯一可行主路径 = 把 OCCT **裁剪构建到 ≤1.9MB brotli**（预留分包内 glue 等其他文件），放入独立分包。官方 Q&A 仅给出两种补救：拆分 wasm + 分包加载；brotli 压缩（`.wasm.br`，基础库 ≥2.14.0）。实证参考（sanyuered/WeChat-MiniProgram-AR-WASM）：brotli 压缩后约为原始体积的 22%，即 1.9MB `.wasm.br` ≈ 最多约 8-9MB 未压缩 wasm 预算——这是 D1 裁剪清单的真实容量上限 | 同上 |

### 1.2 事实性错误（已修正）

| # | v1.0 主张 | 事实（官方核实） |
|---|---|---|
| B1 | iOS 可通过 supportedMaterials 从聊天打开 .stp（微信 8.0.0+）；".step 走应用内"是 iOS MimeType 限制 | supportedMaterials **仅支持 Android**（官方明示"支持平台：Android"）。iOS 无任何聊天直开入口，全部走应用内 `wx.chooseMessageFile` |
| B2 | F1.3：.stl 可从聊天长按打开 | MimeType 白名单**不含 .stl / .step / .brep / .gltf**；白名单相关项仅 `application/step`(.stp)、`application/dxf`(.dxf)、`application/acad`(.dwg) 等。.stl/.step 全平台只能应用内选择 |
| B3 | 备案放在阶段 4（工作量 1 天） | 备案是上架前置条件（2023-09 起强制），流程 1-20 个工作日，必须在项目启动时并行办理 |
| B4 | `wx.chooseMediaFile` | 该 API 不存在。应用内选聊天文件用 `wx.chooseMessageFile`；PC 拖拽（基础库 ≥3.7.6，触发 reLaunch）是另一机制 |
| B5 | occt-wasm 可直接加载使用 | occt-wasm 真实存在（OCCT V8，~4.5MB brotli），但要求 WASM SIMD + **tail calls** + wasm-exceptions。WXWebAssembly：SIMD 需微信 ≥8.0.25；tail calls 未经验证，很可能不兼容 → 必须 fork 其构建管线改为保守 flags |
| B6 | DXF → SVG 转换 → 显示 | 小程序 `<image>`/canvas 不能渲染 SVG 字符串。正确方案：解析 DXF 实体后 **canvas 2D 直绘** |
| B7 | Worker 内 `import('pkg-occt-step/...')` | Worker 只能 require worker 目录内文件；worker 目录**只打包 .js**（wasm 必须置于 worker 目录外）；Worker 内无 wx API（文件读取只能在主线程） |

### 1.3 内部矛盾（已消解）

- C1 文件大小阈值三处不一致（BR-3 >30MB 拒 / NFR-R2 >50MB 拒 / §8.2 20-50MB LOD）→ 统一为 **30MB 硬上限**（≥20MB 给出耗时与内存提示）
- C2 分包命名三处不一致（pkg-occt-step / pkg-occt / pkg-occt-stl）→ 统一为 pkg-cad / pkg-render / pkg-workers / pkg-dxf
- C3 §1.4.x 标题 F 编号区间与表格编号错位 → 重排
- C4 v1.0 §0 结论"8-10 周"与 §1.13 变更记录"10-12 周"不一致 → 已移除估算，不适用

### 1.4 v1.0 中正确且保留的部分

- 需求规格（用户画像/用户故事/功能编号/NFR/业务规则/术语表）：沿用，仅修正 B1/B2 对应的验收标准（见 §2）
- STL 纯 JS 解析、three-platformize 渲染选型、自写 store、dxf 库（bjnortier/dxf）选型：保留
- 隐私与安全需求（NFR-S 全部）：保留并加强（新增 Worker 数据复制的内存代价，见 R4）
- 阶段划分骨架（POC → MVP → 测量 → 模式 → 发布 → V1.1）：保留，阶段 0 重构为硬门槛

---

## 2. 修订后入口矩阵（替代 v1.0 §1.4.1 / F1.1-F1.3 / BR-4）

| 格式 | Android 聊天直开 | iOS | PC | 应用内（welcome → chooseMessageFile） |
|---|---|---|---|---|
| .stp | ✅ `application/step` | ❌ 无入口 | 拖拽（基础库 ≥3.7.6） | ✅ |
| .step | ❌ 白名单外 | ❌ | ❌ | ✅ |
| .stl | ❌ 白名单外 | ❌ | ❌ | ✅ |
| .dxf（V1.1） | ✅ `application/dxf` | ❌ | ❌ | ✅ |
| .brep / .glb | ❌ | ❌ | ❌ | ✅（V1.1+） |
| .dwg / .iges | 不注册。注册后仅提示"不支持"会被审核认定为低价值处理，直接不注册更安全 | — | — | 引导转 DXF / STEP 文案 |

配套事实（团队认知基线）：
- supportedMaterials 入口仅对**曾使用过本小程序**的用户出现；小程序需过审后入口才生效
- `name` 必须含 `${nickname}` 且其余 ≤6 字；`desc` ≤22 字
- 触发场景值 **1173**，启动参数 query 同级携带 `forwardMaterials: [{type, name, path, size}]`
- Android 端"文件打开小程序"需微信 ≥8.0.0
- 体验版支持单独配置 supportedMaterials，可用于 POC 真机验证

---

## 3. 架构决策（修订后）

| # | 决策 | 内容 |
|---|---|---|
| D1 | CAD 内核 | **自建裁剪版 OCCT WASM**。候选管线 A：fork `andymai/occt-wasm` 构建管线（Rust xtask + emsdk）；管线 B：OpenCascade.js custom build（yaml 配置）。构建 flags：**关闭 tail-calls 与 wasm-exceptions**（保留 Emscripten JS 异常模拟，OCCT 解析失败可被捕获翻译）；SIMD 双版本（默认关，微信 ≥8.0.25 覆盖率满意后启用）；`-O3/-Oz` + `wasm-opt` + brotli → `.wasm.br`，**体积门槛 ≤1.9MB**。保留模块：STEP 读（仅读侧）、TopExp / BRep_Tool / GCPnts（边长）/ BRepGProp（面积体积）/ BRepMesh_IncrementalMesh（网格化）/ RWBRep（BREP 读，廉价）。裁掉：一切导出（STEP/glTF/BREP/STL 写出）、布尔/扫掠/建模算子、healing、HLR、NURBS 工具、XCAF 写 |
| D2 | 渲染 | three-platformize（pkg-render 分包）。主包经**分包异步化** `require.async` 加载（基础库 ≥2.17.3） |
| D3 | 解析线程 | Worker：主线程读文件（Worker 内无 wx API）→ postMessage 传输（**数据被复制**，见 R4）→ Worker 内 `WXWebAssembly`（基础库 ≥2.15.0）解析 → 分批回传网格。wasm.br 置于 worker 目录外，具体放置组合由 POC-3 冻结 |
| D4 | STL | 纯 JS 解析器（三角网格直出，无 OCCT 依赖；仅体积测量为网格近似值） |
| D5 | DXF（V1.1） | bjnortier/dxf 解析实体 → **canvas 2D 直绘**（LINE/ARC/CIRCLE/LWPOLYLINE 白名单；MTEXT/HATCH 显示占位符）+ 手势缩放平移 + 线段命中测长（1% 容差） |
| D6 | 状态 / UI | 自写 ~50 行 store；原生 WXML 自写组件（不引 TDesign/Vant） |
| D7 | 大小阈值 | ≤30MB 可解析（≥20MB 提示耗时与内存风险），>30MB 拒绝。取代 v1.0 三处矛盾表述 |
| D8 | 许可 | OCCT 为 LGPL-2.1（含例外条款）：构建脚本 + 绑定封装层开源，业务层闭源；仓库提供许可声明与"自行替换构建"说明 |
| D9 | 版本下限 | 基础库 ≥2.17.3（分包异步化）；若 worker 采用分包形式则 ≥2.27.3。微信客户端：Android ≥8.0.0（文件直开），启用 SIMD 构建后 ≥8.0.25；iOS ≥8.0.0（chooseMessageFile 路径） |

---

## 4. 分包结构（修订后）

```
主包 (≤2MB，CI 守卫)
  pages/welcome          入口页（介绍 + 选文件 + 格式说明）
  pages/viewer           3D 查看页
  components/            model-canvas / info-panel / tool-bar
  core/                  model-store / file-receiver / selection-manager / worker-bridge
  utils/                 format / logger
  app.json               supportedMaterials + preloadRule（welcome 页 network:all 预下 pkg-cad、pkg-render）

pkg-cad    (≤2MB)        occt.wasm.br（≤1.9MB）+ embind glue（patch: WebAssembly→WXWebAssembly）+ step-parser / stl-parser 封装
pkg-render (≤2MB)        three-platformize + OrbitControls + 按需 loader
pkg-workers              worker JS（app.json: {"workers":{"path":"...","isSubpackage":true}}，2.27.3+；若 POC-3 判定并入主包更优则去掉）
pkg-dxf    (V1.1, ≤2MB)  dxf 库 + viewer-2d 页面 + canvas 绘制层
```

app.json 与 v1.0 §7.2 的关键差异：
- `workers` 为对象形式（isSubpackage），且 worker 目录内只放 .js
- supportedMaterials 仅注册 `application/step`（V1.1 追加 `application/dxf`），name 形如 "用`${nickname}`查看"
- 预下载用 `preloadRule` 配置（普通分包）或 `wx.preDownloadSubpackage({packageType:'workers'})`（worker 分包）
- viewer-2d 页面归属 pkg-dxf 分包；3D viewer 留主包保证聊天直开路径稳定

---

## 5. 分阶段计划（无工时估算；含 go/no-go 门槛）

### 阶段 0：可行性硬门槛（POC）

| # | 任务 | 门槛 |
|---|---|---|
| P1 | 裁剪构建（管线 A 优先、B 备选），按 D1 模块清单与保守 flags 产出 `.wasm.br`，记录体积明细 | **G1：≤1.9MB** |
| P2 | 微信最小 demo：真机加载 `.wasm.br`，跑通 STEP → 网格 → 边长全链路（Android 8.0.25+ 与 iOS 各一台；开发者工具场景 1173 调试） | **G2：双端跑通，边长数值与参考件一致** |
| P3 | Worker × wasm 放置组合实测：(a) worker 在主包 + wasm 在 pkg-cad；(b) workers 分包 + 跨包路径；(c) wasm 入主包（体积预算更紧，需进一步裁剪） | **G3：至少一种组合双端真机通过，冻结分包结构** |
| P4 | supportedMaterials 体验版真机验证（Android：.stp 直开、forwardMaterials 读取；确认 .step/.stl 不可直开，符合预期） | G4：符合 §2 矩阵 |
| P5 | 内存压测：中低配 iPhone 连续 20 次加载-释放循环；确定 dispose 红线与低内存设备策略 | G5：内存回落稳定，无累积泄漏 |

**回退梯子（团队已确认的决策）**：
1. G1 失败（>1.9MB）→ 尝试 **Emscripten MAIN/SIDE 侧模块拆分**（每模块 ≤1.9MB `.wasm.br`，各占一个分包，跨分包动态链接），重过 G2/G3。机制要点与风险：
   - 正确机制为 `-sMAIN_MODULE` / `-sSIDE_MODULE` + Emscripten `dlopen`（或 `Module.loadWebAssemblyModule`）——**不是** `--separate-asm`（那是 asm.js 时代拆分 JS 产物的老选项，与多 WASM 模块无关）
   - Emscripten 的 dlopen 默认经 fetch/XHR 取 side module 字节 → glue 必须补丁为 `WXWebAssembly.instantiate('pkg-xxx/side.wasm.br', imports)`（imports 携带主模块 Memory/Table；WXWebAssembly 支持 Memory/Table 对象，理论可行）
   - **iOS 风险（最大单点）**：官方明示"export 支持函数、Memory、Table，iOS 平台暂不支持 Global"。Emscripten 动态链接要求主模块导出 `__stack_pointer` 等可变 Global 供 side module 导入 → iOS 端可能直接失败，POC 必须最先验证此点
   - C++ 陷阱：OCCT 深度使用虚表/RTTI/Handle 智能指针/异常，Emscripten 动态链接对 C++ 异常与 RTTI 跨模块边界有已知限制与历史 bug
   - 体积不划算：跨模块无法 LTO，符号经共享 Table 间接寻址有开销 → 拆分后 brotli 总量大概率**大于**单模块 LTO 构建（如单模块 2.4MB → 拆分后总计 3-3.5MB），需拆 2-3 个模块；且不能按功能理想化切分（step_parser.wasm 等），须按 OCCT toolkit 依赖组（TKSTEP→TKBRep→TKMath 强耦合）分组
   - 分包加载顺序：side module 所在分包必须先下载完成（preloadRule / require.async / preDownloadSubpackage）才能 instantiate
2. 侧模块拆分仍失败（含 iOS Global 阻断）→ **停止推进，向团队呈报决策点**：是否接受"纯 JS 网格近似测量"降级（测量精度从 OCCT 精确值降为网格近似值），或调整产品形态。**不得擅自降级**——本项目以保留 OCCT 精确测量为核心目标。
3. G2 因 flags 兼容性失败 → 关 SIMD / 切换管线 B 重试；仍失败 → 进入停止决策点。
4. G4 失败不阻断（iOS 本就无入口，welcome 引导本就是全平台主路径）。

### 阶段 1：MVP 3D 查看器（.stp / .step / .stl）

| # | 任务 | 依赖 |
|---|---|---|
| 1.1 | 注册小程序账号 + **启动备案**（并行，贯穿至阶段 4 过审；个人主体可选"工具"类目，见配套调研《微信小程序上线资质与要求调研》） | - |
| 1.2 | 脚手架：分包 / 分包异步化 / workers 配置；**CI 体积守卫**（主包与每个分包 >2MB 即构建失败） | - |
| 1.3 | file-receiver：`wx.chooseMessageFile` + 场景 1173 `forwardMaterials` 双入口；格式路由（按 §2 矩阵）；DWG/IGES 引导文案 | - |
| 1.4 | pkg-cad 集成 POC 产物（含 kernel release / dispose 生命周期） | 阶段 0 |
| 1.5 | worker-bridge：消息协议（阶段式进度、错误码翻译、分批传输、terminate 取消） | 1.4 |
| 1.6 | pkg-render + viewer 页面（webgl 画布、进度条、错误处理、onUnload 释放链） | 1.5 |
| 1.7 | 真机回归 + 内存监控（iOS JSC 与 Android V8 差异） | 全部 |

验收：Android 聊天直开 .stp 出模型；双端应用内打开 .step/.stl；旋转/缩放/平移流畅；连续 20 次打开-关闭内存稳定（G5 红线内）；>30MB 友好拒绝；错误信息中文化（不暴露 OCCT 内部异常）。

### 阶段 2：选边测量（OCCT 精确）

| # | 任务 | 说明 |
|---|---|---|
| 2.1 | 解析期**预计算** EdgeInfo[]（id/类型/长度/端点/meshRange） | 取代 v1.0 "点击后 getEdgeInfo 二次 worker 往返"设计，选边零等待 |
| 2.2 | 边 overlay：单批次 LineSegments + 每边 index 区间 | 避免逐边 Line2 对象；>10 万边降级为按需查询 |
| 2.3 | 拾取：raycaster `Line.threshold` 按屏幕像素换算；命中 → edgeId | - |
| 2.4 | 高亮 + 信息面板（长度/类型/端点；mm/cm/inch 切换） | - |
| 2.5 | 面积 / 体积（BRepGProp）/ 两点距离 | - |
| 2.6 | 测量结果复制 / 分享微信好友 | - |

验收：点击边 ≤200ms 出结果（预计算后目标 <50ms）；边长与 SolidWorks 对比误差 <0.1%（基准为 OCCT 计算值本身）。

### 阶段 3：显示模式与 UX

3.1 着色 / 线框 / 混合（透明度）；3.2 标准视图（正/俯/侧/等轴）；3.3 暗/亮主题；3.4 大文件 LOD 渐进网格化（分批网格化 + 分批上传）；3.5 首次使用引导。
验收：模式自由切换；10MB+ 文件交互不卡顿（≥30FPS 参考值）。

### 阶段 4：合规与发布（备案此时应已通过）

4.1 隐私协议 / 用户隐私保护指引（声明"模型文件不离开设备、全程本地处理"）；4.2 LGPL 合规落地（D8）；4.3 类目"工具-效率"、名称规则；4.4 supportedMaterials 声明 + 审核演示（展示真实 CAD 处理价值：测量、多显示模式）；4.5 提审 → 灰度 → 发布 + 告警阈值配置。
验收：过审上线；灰度崩溃率 <0.1%（DAU）。

### 阶段 5：V1.1（DXF + BREP / glTF）

5.1 pkg-dxf 分包 + dxf 库；5.2 实体 → canvas 2D 直绘；5.3 viewer-2d 页面（缩放/平移/选线测长）；5.4 .dxf 路由 + `application/dxf` 注册；5.5 BREP（OCCT 原生读）与 glTF（three-platformize loader）接入；5.6 welcome 格式说明更新。
验收：Android 聊天直开 .dxf 看到 2D 图；线长与 AutoCAD 对比误差 <1%。

---

## 6. 数据结构与接口（沿用 v1.0 §5 / §1.8.2，微调）

- `ParsedModel` / `EdgeInfo` / `FaceInfo` 结构沿用 v1.0 定义（mesh.positions/normals/indices + topology + edgeIdToMeshRange）
- 变更：`edges` 为解析期预计算产物；`ModelParser.getEdgeInfo` 改为主线程本地查表（无 worker 往返）
- `FileReceiver` / `SelectionManager` 接口签名沿用

---

## 7. 风险登记册（修订）

| # | 风险 | 等级 | 处置 |
|---|---|---|---|
| R1 | 裁剪构建 >1.9MB | 高 | P1 硬门槛 → 侧模块拆分（注意：iOS 暂不支持导出 Global 可能阻断动态链接；跨模块无 LTO 导致总量膨胀）→ 停止决策点（§5 阶段 0 回退梯子） |
| R2 | WXWebAssembly 兼容性（tail-calls / iOS JSC 差异 / SIMD） | 高 | 保守 flags + 双管线备选 + 双端真机矩阵（G2） |
| R3 | Worker 跨包 instantiate 失败 | 中 | P3 三组合实测；兜底 wasm 入主包（需进一步裁剪至 ~1.5MB）；注意 wasm 不可放在 miniprogram_npm 内（禁止访问），须置于分包普通目录 |
| R4 | Worker postMessage 数据复制（30MB 文件 → 主/worker 各 30MB 瞬时；网格回传同样复制） | 高 | 分批传输、传输后立即置空引用、低端设备下调文件上限、必要时 ≤10MB 文件走主线程解析降级 |
| R5 | iOS 内存压力（v1.0 引用案例：反复加载崩溃） | 高 | dispose 链（kernel release + worker terminate + canvas 销毁）+ onMemoryWarning 响应 + G5 压测门槛；内存峰值 NFR 从 v1.0 的 500MB 收紧为 **300MB**（参考值） |
| R6 | 解析耗时长 | 中 | Worker + 阶段式进度（OCCT 同步调用期间只能不定进度；网格化阶段按面批次报百分比）+ 可取消（terminate） |
| R7 | 边拾取精度 / 性能 | 中 | 预计算 + 批量线段 + 像素阈值换算 |
| R8 | 审核（supportedMaterials 价值认定） | 中 | 演示真实处理能力（测量/多模式）；不注册 DWG；入口文案遵守字数规则 |
| R9 | LGPL 合规 | 低 | D8 开源构建与封装 |
| R10 | 平台政策演进（若未来放宽 wasm 分包限制） | 低 | 可直接回切 occt-wasm 官方发行版；以 ADR 记录观察点 |

---

## 8. 验证与质量

- **体积**：CI 守卫——主包/每分包 ≤2MB；`occt.wasm.br` ≤1.9MB，超限即构建失败
- **单元测试**：解析封装、边长计算（与 OCCT 参考值 golden file 对比）、格式路由、错误翻译
- **真机矩阵**：Android（8.0.0 / 8.0.25+ 两档）+ iOS + PC 微信（拖拽）
- **性能参考值**（非门槛）：冷启动 ≤2s；5MB 文件首屏 ≤8s；30MB ≤60s；交互 ≥30FPS；内存峰值 ≤300MB
- **代码覆盖**：核心模块（解析、测量、路由）≥70%
- **合规**：备案材料清单与流程按配套调研《微信小程序上线资质与要求调研》执行

---

## 9. 开放问题（执行中决策，不阻塞启动）

1. SIMD 双构建是否值得（体积差异 vs Android ≥8.0.25 覆盖率）
2. 低端设备（内存 <3GB）策略：硬拒、警告降级还是自动降低文件上限
3. occt-wasm 构建管线（Rust + cargo + emsdk）的 CI 环境（Docker 方案沿用 v1.0 docker/ 目录思路）
4. welcome 预下载策略：preloadRule 全量预下 vs 按需，及首次等待体验
5. 微信若未来放宽 wasm 分包限制 → 重新评估直接采用 occt-wasm 发行版

---

## 10. 参考资料

**微信官方文档**
- 聊天素材支持小程序打开（supportedMaterials）：https://developers.weixin.qq.com/miniprogram/dev/framework/material/support_material.html
- WXWebAssembly：https://developers.weixin.qq.com/miniprogram/dev/framework/performance/wasm.html
- 分包加载（大小限制）：https://developers.weixin.qq.com/miniprogram/dev/framework/subpackages.html
- 多线程 Worker：https://developers.weixin.qq.com/miniprogram/dev/framework/workers.html
- 分包预下载 / 分包异步化：https://developers.weixin.qq.com/miniprogram/dev/framework/subpackages/preload.html 、.../async.html

**依赖库**
- occt-wasm（andymai，OCCT V8，~4.5MB brotli）：https://github.com/andymai/occt-wasm
- OpenCascade.js custom builds：https://ocjs.org/docs/app-dev-workflow/custom-builds
- three-platformize：https://github.com/deepkolos/three-platformize
- dxf（bjnortier/dxf）：https://github.com/bjnortier/dxf

**配套调研（本工作区）**
- `research/STEP模型查看微信小程序开发计划.md`（v1.0 原文档，保持不动，需求规格基线）
- `微信小程序上线资质与要求调研.md`（备案/类目/资质）
- `research/中国大陆轻应用调研报告.md`（形态对比背景）

---

## 附录 A：>2MB wasm 绕行方案核查（2026-09 复核）

针对"能否绕过单分包 2MB 限制加载一个大 wasm"的各候选方案逐项判定。结论先行：**官方认定的"拆分 wasm"仅指多个可独立实例化的模块，不存在"一个模块字节级分段后拼接实例化"的通道**。

| 方案 | 判定 | 依据 |
|---|---|---|
| ① 多分包读 chunk（.bin）→ JS 内存拼接 → `WebAssembly.instantiate(buffer)` | ❌ 不可行 | 小程序 JS 运行时不暴露标准 `WebAssembly` 全局（微信 8.0 起以 WXWebAssembly 替代，社区大量 "WebAssembly is not defined" 实证，如 tfjs#5021、掘金 @jsquash/jpeg 集成记）。读 chunk 本身可行（FileSystemManager 可读已下载分包内静态资源），卡在最终无 API 可喂字节 |
| ② 拼接后写入 `wx.env.USER_DATA_PATH` → `WXWebAssembly.instantiate(该路径)` | ❌ 不可行 | `instantiate` 第一参数只接受**字符串型代码包内路径**（.wasm / .wasm.br）；社区实证明确"不能是网络文件和下载后保存的文件"（sanyuered AR-WASM）。另：wasm 也不可放 miniprogram_npm（禁止访问） |
| ③ binaryen wasm-split（延迟加载分割） | ❌ 不可行 | 其运行时依赖标准 `WebAssembly.instantiate(bytes)` 加载被拆出的延迟部分 → 撞同一堵墙（方案①） |
| ④ web-view 内嵌 H5，用浏览器标准 WebAssembly | ❌ 排除 | web-view 是真实浏览器环境、技术可行，但需在线托管 H5 + 业务域名配置 → 违反"纯客户端、文件不出设备"硬约束，且失去聊天直开与原生体验 |
| ⑤ Emscripten MAIN/SIDE 侧模块动态链接（每模块 ≤1.9MB `.wasm.br` 各占一分包） | ⚠️ 理论可行，POC 验证 | 唯一不违反"代码包路径实例化"原则的拆分方式。WXWebAssembly 支持 Memory/Table 导入导出；但存在 iOS 暂不支持导出 Global（`__stack_pointer` 等）、C++ RTTI/异常跨模块边界、跨模块无 LTO 总量膨胀三重风险（详见 §5 回退梯子第 1 条） |
| ⑥ 裁剪到 ≤1.9MB brotli 单模块（主路径） | ✅ 主路径 | 官方 Q&A 认可的两种补救之一；实证压缩率约 22% → 容纳约 8-9MB 未压缩 OCCT 子集（D1） |

**佐证链接**：
- tfjs#5021（WebAssembly → WXWebAssembly 迁移实证）：https://github.com/tensorflow/tfjs/issues/5021
- sanyuered/WeChat-MiniProgram-AR-WASM（Go/OpenCV wasm 小程序实践；"wasm_url 必须是打包文件，不能是网络文件和下载后保存的文件"）：https://github.com/sanyuered/WeChat-MiniProgram-AR-WASM
- 掘金《小程序集成第三方 WASM npm 包》（"WebAssembly is not defined" 与 glue 补丁实录）：https://juejin.cn/post/7491220027199586323
