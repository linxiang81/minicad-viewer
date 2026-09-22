# iOS STEP 解析内存不足：排查与缓解计划

## 背景与症状

- iOS 真机：1.36MB STEP → 内存不足解析失败或**微信整个退出**；67KB STEP 正常。
- Android 真机 / DevTools 模拟器：同文件均正常。
- 已修复的相邻问题（commit 36a43b7）：iOS 原生 utf8 解码 GBK 字节返回空文本导致 `importStep: failed to read STEP data`；本计划处理的是另一类症状（OOM / 进程被杀）。
- 根因假设：STEP 文本 → OCCT 接口模型放大 30~100 倍，加上 TopoDS 几何（×2~4）与 BRepMesh 三角化，峰值达数百 MB；iOS 进程内存上限（jetsam 杀微信）与 wasm `memory.grow` 实用上限远低于 Android。1.36MB ≈ 1.2~2 万实体行，67KB 峰值仅数 MB——与症状曲线吻合。
- 峰值位置待实测确认：`parse`（ReadFile/TransferRoots，接口模型主导）还是 `tessellate`（网格主导）。

## 已核实的代码锚点

| 位置 | 现状 |
|---|---|
| `miniprogram/workers/parse-worker.js` | `wasmMemory` 引用已有（initKernel）；`progress(stage, percent, detail)` L23；runParse L168：`deflect=0.003`、`MAX_TRIS=400000`、`EDGE_POINT_BUDGET=150000`、`useRelative` 当 `diag>500`（L263-278）；解析后 `kernel.releaseAll()` |
| `miniprogram/core/worker-bridge.js` | `parse()` 文本直传**无 transfer**（L136-146）；task 已带 `linearDeflection/angularDeflection`（L133-134）；返回路径 wire=buffer 因模拟器 quirk 禁用 transfer（L338-340 注释，不得回退） |
| `miniprogram/pages/viewer/index.js` | `onWorkerProgress` L423、`passedStages` L427、`load.ok` L339、`load.fail` L382（detail 拼装）、`kernel.milestone` L389 |
| `miniprogram/core/log.js` | 字段白名单 `ALLOW` L15（**无内存字段**）；`sizeBucket` L52；worker 内禁止 wx/log（AGENTS §3.3），只能靠 progress 消息带数据 |
| `miniprogram/core/model.js` | STEP/BREP 已走 `readFileBuffer + bytesToText`（36a43b7） |
| 平台检测 | core/ 中无现成 platform 工具，需新增（`wx.getDeviceInfo().platform`，基础库 2.20.1+，回退 `getSystemInfoSync`） |

## Phase 1 — 内存埋点定位（纯 JS，无风险，先做）

**目标**：拿到 iOS 上 67K / 1.36M 两个文件的「阶段 → wasm 堆字节」轨迹，确定峰值死点。

1. **worker 侧堆探针**（`parse-worker.js`）：
   - `progress()` 的 detail 增加 `memMB = Math.round(wasmMemory.buffer.byteLength / 1048576 * 10) / 10`（wasmMemory 为空时省略）；
   - 在 `initKernel` 各里程碑与 `runParse` 的 decode/parse/measure/edges/faces/tessellate/done 处均经 `progress()` 带出。
2. **主线程白名单与事件**（`core/log.js`、`pages/viewer/index.js`）：
   - `ALLOW` 增加 `memMB: 1`、`peakMemMB: 1`（数字字段，不涉隐私）；
   - viewer `onWorkerProgress` 维护 `this._peakMemMB`；`load.ok` / `load.fail` / `kernel.milestone` 附带 `peakMemMB`；
   - 关键节点（tessellate 前、done）用 `console.warn` 双写——微信被 jetsam 杀掉时实时日志可能丢失，本地 ring 也随进程消失，console（真机调试 vConsole）是唯一可回收渠道。
3. **真机采集矩阵**：
   - iOS：67K、1.36M（另备一个 3~5M 若可得）；Android：同文件对照；DevTools：同文件。
   - 记录：每阶段 memMB、失败时 stage 与 fatal 原文、是否整进程退出。
4. **判定表**（写进采集结论）：
   - 死在 `parse` 且 memMB 飙升 → 接口模型/TransferRoots 主导 → Phase 3 门槛命中；
   - 死在 `tessellate` → 网格主导 → Phase 2 参数下调大概率足够；
   - memMB 不高但微信退出 → JS 堆/进程级 jetsam → 看文本克隆与 mesh 返回拷贝。

## Phase 2 — JS 层缓解（低风险，可独立发布）

1. **iOS/大文件参数分级**：
   - 新增平台/规格判定（core 内小工具函数即可，不引依赖）：`platform==='ios'` + `sizeBucket(p.size)`；
   - 参数表：默认维持现状（Android、小文件不受影响）；**iOS 且 size ≥ ~500K**：初始 `deflect` 放粗（0.006~0.01 档）、`MAX_TRIS` 降到 200000、`EDGE_POINT_BUDGET` 降到 80000；
   - 传递：`linearDeflection/angularDeflection` 走现有 task 字段；`MAX_TRIS`/`EDGE_POINT_BUDGET` 在 task 上新增可选字段 `maxTris`/`edgeBudget`，worker 侧读不到时用现默认值（向后兼容）。
2. **输入路径 transfer 优化**（`worker-bridge.parse`）：
   - 文本路径改为 `readFileBuffer` 的 ArrayBuffer + transfer list（zero-copy）；worker `runParse` 已兼容 `data`→`abToString`（latin1 逐字节映射，STEP/BREP 纯 ASCII 场景安全）；
   - 返回路径（worker→main）**不动**，保持 wire=buffer 无 transfer（模拟器 quirk，勿回退）。
3. **及时释放**：
   - `runParse` 中 embind 调用完成后 `task.text = null; task.data = null`；
   - `core/model.js` 主线程 `bytesToText` 后不再持有 buf/text 引用。
4. **OOM 体验兜底**：
   - 确认 `Cannot enlarge memory` / `abort(...)` 类原文命中 errors.js 既有 `/memory|OOM|allocation/i` 映射（已覆盖，补一条针对性测试）；
   - iOS 大文件失败页文案追加引导：「建议在 CAD 中简化模型或导出 STL」。

**验证**（AGENTS §6 对应行）：DevTools 模拟器回归 + Android 真机回归（67K/1.36M 均须与改动前行为一致）+ iOS 真机（目标：1.36M 不崩微信——要么成功出模型，要么清晰 OOM 提示）。不改 wasm，无体积影响。

## Phase 3 — wasm 重建（**门槛执行**：仅当 Phase 1 判定「parse 阶段接口模型主导」且 Phase 2 后 iOS 1.36M 仍失败）

1. **内核改动**（在 WSL 侧 `~/dev/minicad-viewer` 的工作树改内核源码；**遵守 R1/R4：不向 `mvp/` 写入任何文件、不动已交付 wasm 产物**）：
   - `importStep`：`reader.OneShape()` 取得形状后、返回前调用 `reader.ClearModel()`（或等价接口模型释放），削减接口模型与拓扑共存的峰值；
   - 链接参数：提高 `-sINITIAL_MEMORY` 预分配（避免 grow 时新旧 buffer 双倍瞬时峰值），配合 `ALLOW_MEMORY_GROWTH`。
2. **重建流程**（AGENTS §5）：`wsl-setup` → `apply-trim.py` → `p05-build-g`（带 name 段）→ 拆分 → 产物复制进 `miniprogram/pkg-cad/`、`miniprogram/pkg-step/`。
3. **§6 全套验证（全部必过，缺一不可）**：
   - `node mvp\tools\size-guard.mjs`（pkg-cad ≤2MB、wasm.br ≤1.9MB——预分配可能顶爆体积预算，若超需重调拆分）；
   - `node mvp\tools\p05-node-test.mjs`（两阶段实例化 + golden 误差须为 0）；
   - `node mvp\tools\automator-full.cjs --suite split`；
   - 双端真机 + iOS 1.36M 实测（成功/清晰报错，不崩微信）。
4. **回滚**：旧 wasm 产物在 git 历史中，直接还原两分包文件即可，无迁移成本。
5. **风险**：`ClearModel` 时机不当会使形状引用失效（OneShape 返回独立 TopoDS 后应安全，须先过 node 级 golden 再上真机）；体积预算顶满需重新评估拆分。

## Phase 4 — 产品策略（小改动）

- welcome 选文件 / viewer 加载前：iOS 且 `sizeBucket(p.size)` 落在 `1-5M` 及以上 → 可取消的提示「文件较大，部分设备可能内存不足」（参考现有 `showSolidNotice` 的可关闭提示模式）。

## 验收标准

- Phase 1：产出两文件的阶段-内存轨迹与峰值死点结论（写入 `tools/` 下结果笔记或 PR 描述）。
- Phase 2：iOS 1.36M 不再崩微信；Android/DevTools 行为零回归；`load.ok/load.fail` 带 `peakMemMB`。
- Phase 3（若触发）：golden 0 误差 + size-guard 通过 + iOS 1.36M 成功解析。
- 全程遵守：不改 `mvp/`（R1/R4）、无新增依赖（R3）、真机验证不可省略（§6）。

## 开放问题 / 风险

- **轨迹可回收性**：微信被杀时本地日志随之丢失——依赖 Phase 1 的 console 双写 + 实时日志；若两者都拿不到，只能降级用「是否整进程退出」这一粗信号定位。
- **iOS 画质影响面**：参数分级按 sizeBucket 收敛（<500K 不变），把画质损失限制在大文件场景。
- **1.36M 峰值估算（300~500MB）为理论值**，以 Phase 1 实测为准校准 Phase 3 的预分配值。
