# MiniCAD Viewer 可行性验证（POC）实施计划

> 目标：验证 v2.0 计划（`doc/1789380190611-step-viewer-miniprogram-plan-v2(2).md`）阶段 0 的三道核心门槛 **G1（裁剪体积）/ G2（双端运行时与解析正确性）/ G3（Worker×wasm 放置）**，输出完整技术报告。
> 性质：**可行性验证，不做完整程序开发**。所有产物放入 `mvp/` 文件夹。

---

## 1. 已确认的决策（用户访谈结论）

| # | 决策 | 内容 |
|---|---|---|
| D-1 | 范围 | G1+G2+G3 核心；**排除** G4（supportedMaterials 真机）、G5（内存压测）、three-platformize 渲染、STL 纯 JS 解析（D4 已定不走 OCCT）、DXF |
| D-2 | 真机资源 | Android（微信 8.0.25+）+ iPhone 齐备，用户配合扫码与回传结果；**AppID 尚未注册** → 新增 A0 注册步骤（个人主体即可满足 POC，含逐步指引，见 §5 Phase A0 与 §7 U0） |
| D-3 | 构建环境 | 本机 WSL2 Ubuntu（用户 `linxiang`，已有 rustup+nvm/Node）；WSL 内安装 emsdk 5.0.3；**无需 Docker** |
| D-4 | 测试基准 | Node 端生成已知几何的 STEP/BREP 测试件（解析精确值 + 同一 wasm 的 Node golden 值双重对照） |
| D-5 | 产物位置 | 全部在 `E:\workspace\coding-agent\minicad-viewer\mvp\` |
| D-6 | 安装约束 | 系统级开发工具（微信开发者工具、emsdk 等）**安装前必须通知用户**；npm 等包级依赖可自行安装。用户无小程序开发经验，需提供逐步操作指引 |

## 2. 验证门槛（判定标准，写死）

| 门槛 | 判定标准 |
|---|---|
| **G1 体积** | 裁剪构建 `.wasm.br`（brotli q11）≤ **1.9MB**；且 pkg-cad 分包总体积（DevTools 代码包报告口径）≤ **2MB** |
| **G2 运行时** | DevTools 模拟器 + Android 真机 + iOS 真机三环境：实例化 wasm → 解析全部 STEP/BREP 测试件 → 网格化+测量成功；数值与 Node golden 值最大相对误差 < **1e-6**，与解析精确值 < **1e-9**；记录实际误差 |
| **G3 Worker** | 至少一种 Worker×wasm 放置组合在 Android + iOS 真机双端实例化+解析成功 |

附加验证（非门槛，写入报告）：
- **V0 特性探针**：WXWebAssembly 对 SIMD / tail-calls / wasm-exceptions / bulk-memory / mutable-globals / BigInt 的支持矩阵（三环境），为 SIMD 双构建决策提供数据
- **观察项**：各测试件解析耗时（Date.now 计时）、wx.onMemoryWarning 触发情况

## 3. 环境现状与安装清单（安装前通知用户）

**已有**：Windows 侧 Node.js ✅；WSL2 Ubuntu（`\\wsl.localhost\Ubuntu\home\linxiang`）✅，内含 rustup、nvm/Node。

**需安装（执行时先经用户确认）**：
1. **emsdk 5.0.3**（WSL Ubuntu 内，用户目录，无 sudo）：`git clone https://github.com/emscripten-core/emsdk && cd emsdk && ./emsdk install 5.0.3 && ./emsdk activate 5.0.3`
2. **微信开发者工具 Stable**（Windows，官网 https://developers.weixin.qq.com/miniprogram/dev/devtools/download.html ，GUI 安装包，用户安装并用微信扫码登录——用户操作）

**WSL 调用方式提示**（实现 agent 用）：Windows 侧通过 `wsl -d Ubuntu --cd /home/linxiang/... -- bash -lc "<cmd>"` 执行；构建树放 WSL 原生文件系统（IO 快）。

## 4. 产物结构（全部落在 mvp/）

```
mvp/
├── 可行性验证技术报告.md          # 最终交付的技术报告（见 §8 结构）
├── occt-trim/                     # 裁剪补丁集（git patch 文件 + 复现说明）
│   ├── patches/*.patch            # 对 occt-wasm fork 的全部修改
│   └── README.md                  # WSL 内复现构建步骤
├── tools/                         # Node 脚本（Windows 侧运行）
│   ├── gen-tests.mjs              # 用 stock occt-wasm(npm) 生成 STEP/BREP 测试件+解析期望
│   ├── golden.mjs                 # Node 跑裁剪版 wasm 产出 golden.json
│   ├── brotli.mjs                 # wasm → wasm.br（zlib.brotliCompress q11）+ 体积检查
│   └── size-guard.mjs             # 分包体积守卫（>2MB 报错）
├── probes/                        # V0 特性探针（每特性一个 <1KB wasm + 源码）
├── miniprogram/                   # 微信开发者工具工程（原生 WXML，最简实现）
│   ├── project.config.json        # AppID 占位，用户填入
│   ├── app.json / app.js
│   ├── pages/index/               # 入口：导航按钮 + 环境信息展示
│   ├── workers/                   # G3 组合 A：主包 worker（parse.js + lib/glue.js）
│   ├── pkg-workers/               # G3 组合 B：workers 分包（isSubpackage 形式）
│   └── pkg-cad/                   # occt.wasm.br + 补丁后 glue.js + assets/（测试件+golden.json）+ pages/test/
└── logs/                          # 各轮验证原始输出（用户回传的 JSON、截图说明）
```

**例外说明（需向用户声明）**：occt-wasm 构建树（含 OCCT 源码子模块，数 GB）放 WSL `~/mvp-occt-build/occt-wasm`，不进 `mvp/`；`mvp/occt-trim/` 保存全部补丁与构建产物，保证可复现。WSL 侧临时目录 `~/mvp-occt-build/` 不属于交付物。

## 5. 执行步骤（有序任务列表）

### Phase A：环境准备
0. **A0 小程序账号注册（用户操作，agent 提供下述逐步指引；注册前与安装同批通知用户）**
   - 准备：① 一个未绑定过任何微信公众平台（公众号/小程序/开放平台）的邮箱（若无可用新注册一个）；② 本人身份证信息；③ 已完成实名的微信（用于管理员扫码）；④ 手机号
   - 步骤：浏览器打开 https://mp.weixin.qq.com/ → 右上角「立即注册」→ 选「小程序」→ 填邮箱并到邮箱收验证链接激活 → 注册地选中国大陆 → **主体类型选「个人」** → 主体信息登记（管理员身份证姓名/号码 + 管理员微信扫码验证，个人主体即时生效、免费）→ 填小程序名称（POC 阶段任意，后续可改，注意每年改名次数限制）与类目（建议「工具 > 效率」，个人主体可选，与 v2.0 §5 任务 1.1 一致）→ 完成
   - 取 AppID：管理后台「设置 → 账号信息（基本信息）」中的 **AppID（小程序ID）** 发给 agent，填入 `project.config.json`
   - 备案说明（对齐 v2.0 B3）：**开发版预览、真机调试、体验版均无需备案**；备案仅为发布上线前置条件，本 POC 不办，正式开发启动时并行办理（1-20 个工作日）
   - 主体选择备注：若团队已确定最终产品用企业主体（可避免日后"主体迁移"流程），也可现在直接注册企业主体（需营业执照 + 对公打款/法人微信认证，周期更长）；POC 本身不依赖此选择，默认推荐**个人主体**（最快，且 v2.0 配套调研确认"工具"类目个人可上线）
   - 若注册或后续预览环节遇政策变动提示（如要求先备案），截图反馈 agent，按微信页面指引处理并记入报告
1. 通知用户 → WSL 安装 emsdk 5.0.3；验证 `emcc --version`
2. 通知用户 → 安装微信开发者工具（用户操作，给出逐步指引：安装→微信扫码登录【用 A0 的管理员微信】→导入 `mvp/miniprogram` 工程→填入 A0 取得的 AppID→建议开启"设置→安全→服务端口"便于 CLI 预览）
3. 基础库版本设定 ≥2.27.3（覆盖 workers 分包形式；G3 组合 B 需要）

### Phase B：V0 特性探针
4. WSL 用 emcc 编译 6 个微型 wasm（simd / tail-call / wasm-exceptions / bulk-memory / mutable-globals / i64 导出），每个 <1KB
5. 小程序探针页逐个 `WXWebAssembly.instantiate` + 调用导出函数 → PASS/FAIL；DevTools 模拟器先跑，真机阶段（Phase E）双端复跑
6. 结果记入 `mvp/logs/probes-*.json`，形成三环境特性矩阵

### Phase C：G1 裁剪构建（管线 A：fork occt-wasm）
7. WSL 内 `git clone --recurse-submodules https://github.com/andymai/occt-wasm`（OCCT V8.0.1 子模块），装 WSL 侧 Rust 依赖，跑通**原版** `cargo xtask build`（基线，验证构建管线本身可用；此产物含激进 flags，仅作基线对照，不进小程序）
8. 应用补丁集（补丁即交付物，存 `mvp/occt-trim/patches/`）：
   - **flags 保守化**（xtask/src/build.rs 三处）：去掉 `-fwasm-exceptions`、`-msimd128`、`-mtail-call`（cmake C/CXX flags、facade 编译 flags、链接 flags 同步）；wasm-opt 去掉 `--enable-exception-handling --enable-simd --enable-tail-call`（保留 -O4 --strip-debug --strip-producers --converge --gufa）
   - **内存参数**：`-sINITIAL_MEMORY` 128MB → 32MB（保留 ALLOW_MEMORY_GROWTH）；STACK_SIZE 暂保 8MB
   - **glue 形态**：`-sEXPORT_ES6=1` → `0`（小程序 require 兼容）；保留 `-sMODULARIZE=1 -sEXPORT_NAME=createOcctWasm -sEXPORT_EXCEPTION_HANDLING_HELPERS=1`；去掉 `-sEVAL_CTORS=2`
   - **facade 裁剪**：按 v2.0 D1 清单删方法组——导出器（STEP/STL/BREP/glTF 全部 write）、布尔、扫掠、圆角/倒角/偏移/抽壳、healing、HLR/SVG 投影、XCAF **写**侧、evolution 追踪；**保留**：STEP/BREP 读、tessellate（含批量）、拓扑查询/类型谓词、测量（边长/面积/体积/bbox/端点）、arena/dispose 基础设施。注意：先读 `facade/src` 确认 `importStep` 是否依赖 XCAF 读链（STEPCAFControl_Reader），**读链依赖必须保留**
   - **EXCLUDED_LIBS 扩充**：在现有清单上按链接错误与体积报告迭代（候选：TKBool/TKBO/TKPrim/TKOffset/TKFillet 等；注意 STEP 读链可能依赖 TKShHealing，勿过裁）
9. 构建迭代：`-O3` 与 `-Oz` 双档对比；每轮记录体积明细（原始 wasm / wasm-opt 后 / brotli 后）→ `mvp/logs/size-*.md`
10. `mvp/tools/brotli.mjs` 产出 `occt.wasm.br`；`size-guard.mjs` 校验 G1（≤1.9MB + 分包 ≤2MB）；不达标 → 按回退梯子（§6）迭代

### Phase D：基准生成（Node，Windows 侧）
11. `gen-tests.mjs`：用 stock occt-wasm（npm 安装，属包级可自行装）生成测试件：box 10×20×30、cylinder r5 h20、圆角盒（含曲边）、双实体 compound，各出 `.step` + `.brep`；硬编码解析精确值（box：4×10+4×20+4×30 边、体积 6000；圆柱体积 1570.7963…等）
12. `golden.mjs`：Node 加载**裁剪版** dist（未打 WX 补丁的原版 glue）跑全部测试件 → 边长数组/体积/面积/bbox/三角形数 → `golden.json`；同时校验裁剪版 vs stock 的 Node 值一致（裁剪保真检查）

### Phase E：G2 运行时验证（小程序）
13. **glue 补丁**（`mvp/miniprogram/pkg-cad/glue.js`）：将 Emscripten glue 的 `WebAssembly.instantiate(binary, …)` 分支改为 `WXWebAssembly.instantiate('pkg-cad/occt.wasm.br', imports)`（路径式；参考社区模式：sanyuered/WeChat-MiniProgram-AR-WASM、掘金 jsquash 集成记）
14. 测试页（pkg-cad/pages/test，**放在 pkg-cad 分包内**避免跨包加载复杂度）：主线程依次执行——实例化 → 逐件解析（读 assets 内文件字节 → kernel 导入）→ 网格化+测量 → 与内嵌 golden 比对 → 展示 PASS/FAIL+数值+耗时；提供"复制结果 JSON"按钮（wx.setClipboardData）
15. DevTools 模拟器跑通（用户配合一次导入工程）→ 记录
16. **真机**：用户用 DevTools"预览"生成二维码 → Android/iPhone 微信扫码（开发版）→ 运行测试页 → 复制结果 JSON 发回对话 → 存 `mvp/logs/`。建议用户开启真机 vConsole（胶囊→开发调试）
17. 同页复跑 V0 探针（真机双端），补全特性矩阵

### Phase F：G3 Worker 组合验证
18. 组合 A：主包 `workers/`（parse.js + glue 副本，注意 worker 目录只打包 .js，wasm 必须在 worker 目录外）→ `WXWebAssembly.instantiate('/pkg-cad/occt.wasm.br')` **跨包路径**；主线程读文件字节 → postMessage → worker 解析 → 回传结果
19. 组合 B：`pkg-workers` workers 分包（app.json `workers` 对象形式 `isSubpackage:true`，2.27.3+）+ wasm 在 pkg-cad（或同包 worker 目录外），复测
20. 两组合 × 双端真机 → 矩阵结果；冻结可行组合写入报告

### Phase G：技术报告
21. 汇总输出 `mvp/可行性验证技术报告.md`（结构见 §8），含明确 go/no-go 结论

## 6. 失败回退梯子（对齐 v2.0 §5 阶段 0）

1. **G1 超限**：a) 继续裁 facade（评估 importStep 改走非 XCAF 的 STEPControl_Reader，代价是丢装配体/颜色，需在报告标注）；b) -Oz/更狠的 lib 排除；c) 仍失败 → 报告中按 v2.0 评估 MAIN/SIDE 侧模块拆分（**不在本 POC 实施**，记 iOS Global 导出不支持为最大风险）→ 呈报决策点，不得擅自降级
2. **G2 失败**：按环境分类排查（模拟器 OK 真机挂 → 真机特有问题；iOS 挂 Android OK → JSC 兼容：试关 WASM_BIGINT、换 emsdk 小版本、glue 再补丁）；全挂 → 改管线 B（OpenCascade.js WSL 原生构建，Docker 路径需另行向用户申请）
3. **G3 组合全败**：记录失败原因；以"主线程解析降级模式"作为可行性结论的限定条件写入报告（非可行性否决）

## 7. 用户配合节点清单（写进报告附录，逐步指引）

| 节点 | 用户操作 |
|---|---|
| U0 | **注册小程序账号（§5 Phase A0 逐步指引）**，取回 AppID 发给 agent（一次性，先于 U1） |
| U1 | 安装微信开发者工具（Stable）并用 A0 的管理员微信扫码登录（一次性） |
| U2 | 导入 `mvp/miniprogram` 工程、填入 AppID、（建议）开启服务端口 |
| U3 | DevTools 模拟器中点击测试页按钮，确认 UI 可用 |
| U4 | Android 真机：扫"预览"二维码 → 允许开发版 → 运行全部测试 → 页面点"复制结果" → 粘贴回对话 |
| U5 | iPhone 真机：同 U4 |
| U6 | （如需）真机调试 2.0 模式下观察 vConsole 日志并截图回传 |

每轮真机验证前，agent 会先在模拟器自测并告知用户预期看到的结果样例。

## 8. 技术报告结构（`mvp/可行性验证技术报告.md`）

1. 背景与目标（引用 v2.0 三门槛；范围界定：G1/G2/G3+V0，G4/G5/渲染排除及理由）
2. 验证环境矩阵（Windows/WSL/emsdk/DevTools/基础库/双端设备微信版本与系统版本）
3. V0：WXWebAssembly 特性矩阵（三环境 × 6 特性 + 结论：SIMD 双构建建议）
4. G1：构建管线与补丁、flags 差异表（vs upstream）、裁剪清单、体积明细表与迭代史、门槛判定
5. G2：glue 补丁方案、测试件与基准、三环境数值一致性表（vs golden 实际误差、vs 解析精确值）、耗时观察、门槛判定
6. G3：放置组合矩阵、冻结结论、分包结构建议（对齐 v2.0 §4）
7. 其他必须验证项的结论汇总（用户所问：embind glue 兼容性、.wasm.br brotli、跨包 instantiate、解析正确性基准、Worker 限制——逐项"已验/待验/已排除"）
8. 风险与遗留问题（内存初步观察、iOS 差异、MAIN/SIDE 拆分评估、G4/G5 待办）
9. go/no-go 结论与下一步（对齐 v2.0 阶段 1 入口条件）
10. 附录：复现步骤、产物清单、原始日志索引、用户操作指引

## 9. 明确非目标

- 不做 supportedMaterials 注册与真机验证（G4）
- 不做 20 次内存压测（G5）、性能调优、LOD
- 不集成 three-platformize 渲染（网格以数值形式验证；渲染另证）
- 不做 STL 纯 JS 解析、DXF、正式工程化脚手架、CI、隐私合规
- 不做 MAIN/SIDE 模块拆分实施（仅在 G1 失败时书面评估）

## 10. 风险登记（本 POC 视角）

| 风险 | 等级 | 处置 |
|---|---|---|
| importStep 依赖 XCAF 读链，裁剪后 STEP 解析断裂 | 中 | Phase C 第 8 步先读 facade 源码定边界；读链保留、只裁写链 |
| iOS JSC 与 embind/BigInt/glue 兼容 | 高（正是 G2 目的） | 保守 flags；失败按 §6.2 排查并如实记录 |
| 跨包 instantiate 在 Worker 中不可用 | 中 | 组合 A/B 双测 + 同包放置变体；主线程降级兜底 |
| 裁剪迭代轮次多导致体积仍超 1.9MB | 中 | 回退梯子 §6.1；如实报告（负结果也是可行性验证产出） |
| wasm-opt/EH 相关已知坑 | 低 | 不做 EH 编码转换（沿用 JS 异常模拟） |
| 注册/预览环节政策变动（如备案前置范围扩大） | 低 | 以微信页面实际提示为准，按指引处理并记入报告；真机验证可改用"真机调试 2.0"模式尝试 |
| 用户侧真机操作受阻 | 低 | U0-U6 逐步指引 + 模拟器先行自测 |
