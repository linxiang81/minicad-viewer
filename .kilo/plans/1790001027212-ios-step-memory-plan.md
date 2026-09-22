# iOS STEP 解析「内存不足/微信退出」：排查与修复计划（基于 bugfix/oom 分支成果去重后重写）

## 0. 本计划与 bugfix/oom 分支的关系（已去除的重叠）

bugfix/oom 分支已完成大量探索与验证，以下内容**不再重复执行**，直接作为既成事实引用：

| 分支已交付 | 证据/位置 |
|---|---|
| 诊断管线：`core/diag.js`+`workers/lib/diag.js` 持久化阶段轨迹（stage-guard 握手+wasmBytes）、B0–B7/G1/G2/G3/T1 探针、`diag=1` 入口、崩溃横幅、`stopAfter/statsOnly` | `doc/plan-IOS-memory-optimize.md` 阶段 A/B/C；round2 §1 |
| Embind 所有权修复：逐采样点 `VectorDouble` 泄漏已修，统一收尾释放；wasm-leak 3M 次 delete 0B | `doc/memory-optimize-results.md` §1–2；`tools/wasm-leak-test.mjs` 6/6 |
| 生命周期/渲染修复：Worker 单次解析后关闭、延迟建 renderer、边线延迟+坐标共享、错误分类 `classify()` | round2 §1；`doc/PLAN_memory_optimize.md` §4–5 |
| Node 侧直跑产品 Worker 的审计工具 | `tools/ios-memory-audit.cjs`、`tools/large-step-node-test.mjs` |
| 本地全绿基线 | unit 53/53、lifecycle 58/58、EXP 28/28、automator 8/8、size guard、p05 |

**分支真机证据已定案（iPhone 13 mini / iOS 26.6.2 / 微信 8.0.76）：**
- 06L（5.66MB 纯 ASCII，70,405 实体）6/6 次死在 `importStep`，从未到达 tessellate；Jetsam `per-process-limit @2355MB` 实锤（死时 wasm 堆仅 55MB）。
- G1：`memory.grow` 到 288MB 无恙 → **grow 病理已排除**。
- G3：25s 纯计算无恙 → **时长/Watchdog 已排除**（watchdog 击杀是退出路径的次生现象）。
- G2：分配/释放 churn ~5–8.5 万次即死（361µs/次，Node 7µs，52x），死时堆 32→55MB → **杀手是 wasm 分配次数在原生侧的累积，预算 ≈5–10 万次，随微信占用浮动**。
- 量化：06L import ≈18 万次 + 边采样 ≈3.3 万次 ≈ **21 万次** → **候选方案 2 验收目标：降到 ≤5 万（≥4x，≤0.7 次/实体）**，属 OCCT/reader 分配策略改造（pooling/arena/批量容器）。
- 证据文档：`doc/ios-memory-optimize-round2.md` §7–8、`doc/ios-memory-audit-round3.md`。

**据此从旧计划中剔除**：重做内存埋点；`INITIAL_MEMORY` 预分配（G1 证伪）；`ClearModel` 削峰（死因是分配次数而非堆容量）；iOS 网格参数降级（违反「不降画质」约束，且死点在 importStep，早于 tessellate）；输入路径 transfer 优化（对分配次数问题无边际价值）。

## Phase 0 — 合并 bugfix/oom 进 dev（用户已确认策略）

1. `git merge bugfix/oom` 进 dev。预期冲突文件：`core/worker-bridge.js`、`workers/parse-worker.js`、`pages/viewer/index.js`、`core/model.js`、`core/errors.js`、`app.js`、`pages/welcome/*`。
   - 调和原则：生命周期/诊断以**分支版本为准**；dev 侧增量重新并回——viewer 的 DWG 桥集成、probeRender 缓存、solid notice；model.js 的 `readFileBuffer+bytesToText`（36a43b7）与分支的 `text=null` 释放共存；errors.js 两侧 CODES 合并。
2. 合并后在本机重跑分支全套测试，全绿才算合并完成：
   `node tools/unit-test.cjs`、`node tools/worker-lifecycle-test.cjs`、`node tools/product-experiments.cjs`、`node tools/wasm-leak-test.mjs`、`node tools/product-automator.cjs`、`node tools/product-size.mjs`、`node mvp/tools/p05-node-test.mjs`。
3. DevTools 冒烟：DWG 链路与 STEP 链路各开一次（注意已记录的平台坑：主线程不可 require `workers/` 文件）。

## Phase 1 — 用新样本重定位（复用现有诊断管线，不新写探针）

用户最新复现：**1.36MB STEP 在 iOS 内存不足失败或微信退出，67KB 正常**（与分支预算模型吻合：1.36MB ≈ 数万次 import 分配，正撞 5–10 万浮动预算）。

1. 样本登记：1.36MB 文件与 67KB 对照，记录 SHA-256（样本只留本机，不入库，同 06L 约定）。
2. 真机（不连调试器）：`diag=1` 跑 B0/B1/G1/T1 阶梯（含该文件），确认死点是否同为 `importStep`、wasmBytes 轨迹与 Jetsam 时间窗。
3. 产出：1.36MB 的阶段-分配规模结论，写入测试记录（补充 round3 文档），作为 Phase 2 改造的第二验收样本。

## Phase 2 — 候选方案 2：内核分配次数削减（核心工作）

前置条件已满足（分支 §7.3/§8.20：全新 Worker 仅 `importStep` 稳定失败）。

1. **分配计数插桩构建**（隔离构建，在 WSL `~/dev/minicad-viewer` 工作树；**不改 `mvp/`、不动已交付 wasm**，R1/R4）：
   - malloc 包装计数器 + 按组件分桶（STEP reader / NCollection / 字符串 / 拓扑构造 / Embind），导出 `__alloc_count()`；
   - 现有 `mvp/occt-trim/scripts/p05-instrument.sh` 仅覆盖率插桩，不含分配计数，需新增脚本（放产品侧 `tools/` 或 WSL 构建目录）。
2. **Node 热点画像**：用 `tools/ios-memory-audit.cjs` 跑 06L 全量 import + 边采样，输出各桶次数/字节的排序表，锁定前 3 个热点。
3. **按热点改造**（每项独立提交，逐项验证）：
   - reader/容器层：pooling/arena/批量容器，目标 ≤0.7 次分配/实体；
   - 边采样批量 API：内核新增一次调用返回打包坐标（替代逐点 `curvePointAtParam` 的 VectorDouble 分配）；JS 侧已是单 Float32Array 填充，只换数据来源；
   - 任何影响拓扑/数值的选项必须过 Golden。
4. **验收指标**：插桩构建下 import+边采样总分配 **≤5 万次**（保守留量，预算随微信占用浮动）；06L 与 1.36MB 样本在插桩构建下 Node 全流程通过。
5. **产品构建回归**（§6 全套，缺一不可）：
   - `node mvp\tools\size-guard.mjs`（插桩代码不得进产品产物）；
   - Golden：体积/面积/长度/边数/三角形数误差 0，测量精确值 <1e-9；
   - `node mvp\tools\p05-node-test.mjs` + `node mvp\tools\automator-full.cjs --suite split`；
   - 双端真机：06L 与 1.36MB 反复加载（判定见 Phase 3 矩阵）。

## Phase 3 — 真机矩阵与预算基准（分支计划 §6.4 落地）

1. iPhone 13 mini：06L 冷启动 ×5、打开/交互/返回/重开 ×10 轮、加载中退出 ×5；Android 真机同矩阵；两端小型样本（STEP/BREP/STL/DXF/glTF/GLB）全功能回归。
2. 每次成功后覆盖：四种显示模式、选边/选面/清除高亮、两点测距、前后台切换。
3. **G2 预算基准横测**（低成本并行）：同一 G2 探针在其它 iOS/微信版本上跑，判断 5–10 万预算是否版本回归所致（DevTools 可跑满 20 万）。
4. 产品策略（最小化）：大文件失败页文案沿用「内存不足，模型过大…」并建议导出 STL/简化模型；不承诺文件大小阈值（文件大小不是可靠复杂度指标）。

## 明确不做（证据驱动否决）

- `INITIAL_MEMORY` 预分配 / 模块上限调整（G1 证伪 grow 病理）。
- `ClearModel`/削峰类容量优化（死时堆仅 55MB，容量非杀手）。
- iOS 网格精度/采样降级（违反「不降画质不砍功能」硬约束）。
- 输入路径 transfer / 分块协议（对分配次数无收益，分支计划 §5.6 已排除）。
- 云端解析/桌面预处理（架构替代，仅当 Phase 2 后真机仍失败才按分支 §6.3 升级讨论）。

## 风险与开放问题

1. **机制未 100% 钉死**：round3 显示完全无泄漏的 churn 在 32MiB 下仍被杀——「分配次数累积」是唯一能解释全部观测的工作模型，但原生侧确切累积物（碎片 vs 运行时记账）未定；若 Phase 2 把分配降到目标后真机仍死，升级路径是平台/运行时专项（携带 T1/G2 数据），不是回退应用层。
2. **预算浮动**：验收目标取 ≤5 万（预算下沿以下）以留安全边际；不能贴着一次测得的死亡值运行。
3. **插桩产物混入**：诊断构建与产品构建严格分离，size-guard + 产物哈希双检。
4. **合并回归**：Phase 0 后 DWG/STEP 双链路必须全绿后才开 Phase 2；两侧 errors.js 分类语义（`classify()` vs dev 新增 CODES）需人工核对不互相遮蔽。
5. 1.36MB 死点若**不是** importStep（Phase 1 例外情况）：按分支判别表走——死在 tessellate → 先做「重网格化先删旧网格」核对与插桩复验；死在 measure → 评估测量调用拆分；死在传输/渲染 → 走 B5/B6 判别，另立小方案。

## 验证清单（汇总）

- 本机：unit / lifecycle / product-experiments / wasm-leak / large-step-node-test（06L+1.36MB）/ ios-memory-audit / product-size / product-automator / p05-node-test / automator-full --suite split / size-guard。
- 真机（每次结果回传 JSON 存档，模拟器不可替代）：Phase 1 死点确认 → Phase 2 双样本反复加载 → Phase 3 完整矩阵。
- 证据链延续：结论追加进 `doc/ios-memory-audit-round3.md` 后续轮次记录。
