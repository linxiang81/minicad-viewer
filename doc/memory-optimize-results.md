# STEP 大模型内存优化：实施与验证记录

对应计划：`doc/PLAN_memory_optimize.md`。本记录只写**已执行、可复现**的证据；未执行项在 §7 明确列出。

## 1. 先决结论（Embind 所有权，实测）

用 `mvp/occt-trim/dist-split-ext` 的真实产物（与产品 `pkg-cad`/`pkg-step` 的 `.wasm.br` 字节一致：1844389 / 917552）在 Node 侧探测：

| 返回调用 | 实测类型 | 是否调用方拥有 | 需要 `delete()` |
|---|---|---|---|
| `getSubShapes` | `VectorUint32` | 是 | 是 |
| `curveParameters` | `VectorDouble` | 是 | 是 |
| `curvePointAtParam` | `VectorDouble` | 是 | 是 |
| `tessellate` / `tessellateRelative` | `MeshData` | 是 | 是 |
| `getBoundingBox` | 普通 `Object`（value_object） | 否 | 否（调用会报错） |

glue 仅在 `$$.smartPtr` 存在时注册 `FinalizationRegistry` 自动回收；以上均为 raw 句柄，**不自动回收**。

泄漏量化（`node tools/wasm-leak-test.mjs`，6/6 PASS）：

- 采样 3,000,000 次显式 `delete`：线性内存 delta = `0 B`。
- 采样不 `delete`：第 `464046` 次触发扩容，delta ≈ `6.44 MB`（继续增长）。
- `MeshData` no-delete：第 `5203` 次触发扩容，delta = `8,060,928 B`。

修正前 `parse-worker.js` 对每条边每个采样点都泄漏一个 `VectorDouble`（大模型达数万~十几万个）。

## 2. 代码改动

| 文件 | 改动 |
|---|---|
| `workers/parse-worker.js` | 显式 `delete()` 所有拥有对象（`curveParameters`、每个 `curvePointAtParam`、`getSubShapes`、每次 `MeshData`）；成功/失败/取消统一在收尾释放 + `releaseAll()`；重网格化前先删旧网格；边采样改为一次分配 `Float32Array`/`Int32Array` 直接填充（去掉 `edgePts`/`edgeGroups` 普通数组中转）；网格拷贝失败不再静默返回空数组；每次拷贝取当前 `memory.buffer`；`dispose` 回执 `closed`；阶段进度带任务 ID |
| `workers/lib/diag.js`（新增） | Worker 侧轻量诊断：阶段耗时、拥有对象创建/释放/存活/峰值计数、wasm 字节、去重数据副本、故障记录、可导出 JSON |
| `core/diag.js`（新增） | 主线程版同实现（因 Worker require 隔离而有意重复，`tools/unit-test.cjs` 用正文比对防漂移）+ 退出前中断标记（`markRunStart/End`、`readUnfinishedRun`） |
| `core/worker-bridge.js` | 状态机 `idle→initializing→ready→parsing→closing→closed`；`close()` 可等待（`dispose` 回执，上限 1s，超时强制终止）且幂等；关闭/超时拒绝全部 pending 并清定时器；初始化 60s、解析 120s 超时统一走收尾；迟到/串任务消息按任务 ID 过滤；`getEdgeInfo` 改读本地缓存；删除未声明的 `readyReject` 赋值；错误附带 `category` |
| `core/errors.js` | 新增 `classify()`：区分 OOM / wasm 越界 / 解析 / 超时 / 取消 / 缺失导入等；**内存越界不再被 `/memory/` 误报为 OOM** |
| `pages/viewer/index.js` | 加载代次 + 销毁标记（异步恢复后校验）；解析完成即关闭 Worker（结束其 Wasm 实例生命周期，使 165MB 级线性内存可回收）；卸载幂等清理；`__diagExport` 导出诊断 JSON |
| `render/viewer-render.js` | 边线延迟创建（默认着色不建边线；进入线框/混合/透明或选边时才建）；GPU `position` 与屏幕拾取**共用同一份线段坐标**（删除 `segP0`/`segP1` 重复副本）；移除未被材质使用的 `edgeId` GPU 属性；边高亮改可复用容量缓冲 + `drawRange`；`dispose` 取消 RAF、从场景移除并释放全部几何/材质 |
| `tools/unit-test.cjs` | 新增错误分类、diag、双份实现同步校验 |
| `tools/worker-lifecycle-test.cjs`（新增） | 用 Worker/Embind 替身验证生命周期协议 |
| `tools/wasm-leak-test.mjs`（新增） | 真实拆分产物的所有权/泄漏量化 |
| `tools/large-step-node-test.mjs`（新增） | `06L.stp` 阶段隔离（B/C/D/E）诊断 |

## 3. `06L.stp` 阶段隔离实测

样本：`C:\Users\linxi\Desktop\06L.stp`，5,797,200 B，SHA-256 `7bc8d66b2ad9367004f266450f5b092ddd135152f734f2b0993bdaafa668bab8`。
命令：`node tools/large-step-node-test.mjs`（修复后模式）。

| 阶段 | 耗时 | wasm 线性内存 |
|---|---|---|
| B 导入 `importStep` | 12363 ms | 32.0 → **55.4 MB** |
| C 测量 | 21681 ms | 55.4 → 55.4 MB |
| D 边提取+采样（3682 边 / 32908 采样点，`scale=1.000`） | 369 ms | 55.4 → 55.4 MB |
| E 网格化+拷出（46710 三角形、46942 顶点、`remesh=0`） | 2283 ms | 55.4 → **165.6 MB** |
| 释放 `releaseAll` | 23 ms | 165.6 → 165.6 MB（容量不回收） |

- 拥有对象计数：`created=36592, deleted=36592, 未释放=0, 释放错误=0`。
- 不 `delete` 对照：`created=36592, deleted=0`（36592 个未释放）；最终容量同为 165.6 MB（本次被已有容量空余吸收，未触发新页）。
- Wasm 内存声明：初始 32 MB、上限 4096 MB —— 因此失败不是 wasm 上限中断，而是**进程总内存**（wasm 高水位 165.6 MB + 主线程网格/边数据 + GPU）超过 iOS 限制。
- 峰值主因：`tessellate` 阶段的 OCCT 内部工作内存（55.4 → 165.6 MB）；释放对象后容量不下降。

## 4. 自动化验证结果

| 命令 | 结果 |
|---|---|
| `node tools/unit-test.cjs` | `UNIT 46 passed, 0 failed` |
| `node tools/worker-lifecycle-test.cjs` | `LIFECYCLE 31 passed, 0 failed` |
| `node tools/wasm-leak-test.mjs` | `WASM_LEAK_TEST 6 passed, 0 failed` |
| `node tools/large-step-node-test.mjs` | `LARGE_STEP_TEST_PASS`（with delete） |
| `node tools/product-size.mjs` | 主包 1126.0 KB / pkg-cad 1801.9 KB / pkg-step 897.2 KB / 预下载 1801.9 KB → `SIZE_GUARD_PASS` |
| `node mvp/tools/p05-node-test.mjs` | `P05_NODE_TEST_PASS`（Golden 全 true） |
| `node tools/product-automator.cjs` | `SUMMARY 8/8 PASS`（box.step/brep、compound.step、box.stl、plan.dxf、box.gltf、box.glb、forwardMaterial；含精确测量、渲染像素、选边 12/12、选面、测距、四种显示模式、标准视图、主题、网格） |

生命周期测试覆盖：成功释放全部拥有对象；采样异常 / 网格拷贝失败仍完整收尾；重网格化先删旧网格；无双重删除；初始化与解析超时收尾；发送失败；关闭拒绝 pending；重复关闭安全；关闭后迟到消息忽略。

## 5. 平台坑（本轮新增）

- **主线程不能 `require` `workers/` 下的文件**：DevTools 会把该文件按 worker 上下文编译，生成 `workers/@swc/runtime/_sliced_to_array` 辅助模块，主线程解析失败（实测报错 `module 'workers/@swc/runtime/_sliced_to_array.js' is not defined`）。因此诊断模块在 `core/` 与 `workers/lib/` 各存一份。
- Worker 只能 require worker 目录内文件（归档文档 B7 已记录）。

## 6. 语言选择说明

计划要求新增独立模块用 TypeScript。当前 `project.config.json` 的 `useCompilerPlugins` 为 `false` 且无 `tsconfig`，TypeScript 编译未启用；启用属于整项目构建改造。按计划「不夹带整项目语言迁移」的约束，本轮新增模块以现有 JavaScript/CommonJS 风格落地。

## 7. 未完成 / 未验证

- **真机矩阵未执行**：iPhone 13 mini 与 Android 的 `06L.stp` 冷启动、交互、加载中退出、连续开关等（计划 §6.4）需要真机，本环境无法执行。因此 §6.5「06L 在规定轮次内全部通过」**尚未证明**。
- `06L.stp` 未在产品小程序内实际加载（仅 Node 侧同源 wasm 验证算法与所有权）。
- 计划的 A–G 独立实验开关（开发诊断入口）未实现；阶段隔离改由 `tools/large-step-node-test.mjs` 提供。
- 面高亮仍为「复制选中面顶点到独立 overlay，旧几何显式 dispose」的自有缓冲方案（计划允许的保底方案），未改为共享实体属性。
- 首轮未新增 plain 模式分块协议（计划亦声明不做）。
- 计划 §7.3 触发条件已满足一条：对象释放后主要峰值仍来自 OCCT 内部（`tessellate` 阶段 55.4 → 165.6 MB）。是否升级为内核专项，取决于真机结果。

## 8. 建议后续

1. 在 iPhone 13 mini 上按计划 §6.4 跑 `06L.stp`，回传 `page.__diagExport()` JSON（含阶段、对象计数、wasm 字节、退出前标记），对照本文件 §3 的 Node 数据。
2. 若真机仍在渲染阶段失败，且 wasm 高水位无法通过应用层继续下降，按计划 §7.3 另立内核方案（降低 tessellate 峰值 / 流式网格）。
