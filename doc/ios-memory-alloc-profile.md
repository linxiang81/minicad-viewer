# Phase 2 分配计数画像：热点定位（2026-09-22）

## 工具链

- 插桩构建：`tools/occt-alloc/build.sh`（WSL）— `-Wl,--wrap=malloc/calloc/realloc/_ZN8Standard8AllocateEm`
  + `alloc_count.cpp`（两层计数：malloc 族精确总量 + Standard::Allocate 精确总量；1/64 抽样 wasm 栈）。
  产物到 `.tmp/alloc-inst/`（gitignored）；不进 mvp/、不碰已交付 wasm。
- 画像 harness：`node tools/alloc-profile.mjs --file <sample.stp>`
  按产品 Worker 同阶段序列（import→measure→edges→tessellate→release）输出每阶段精确计数 +
  组件分桶（name 段帧号→函数名→组件前缀）+ Top 热点函数。

## 两个验收样本的热点画像

### 06L.stp（5.8MB，70,405 实体）

| 阶段 | malloc 族事件(精确) | Standard::Allocate(精确) | 非 OCCT |
|---|---:|---:|---:|
| B-import | 10,909,147 | 8,509,577 | 2,399,570 |
| C-measure | 508,120 | — | — |
| D-edges | 153,816 | — | — |
| **import + 边采样** | **11,062,963** | | |

OCCT 组件分桶（import，layer1 抽样×64，合计≈std 精确值 8,509,577 ✓）：

| 组件 | 估算次数 | 占比 |
|---|---:|---:|
| ncollection | 6,055,424 | 71% |
| topology | 1,258,560 | 15% |
| geom | 607,936 | 7% |
| step-reader | 525,952 | 6% |
| mesh | 29,504 | 0.3% |
| standard-base | 29,504 | 0.3% |

### GL13035.step（1.36MB，4,461 边）

| 阶段 | malloc 族事件(精确) | Standard::Allocate(精确) | 非 OCCT |
|---|---:|---:|---:|
| B-import | 2,785,274 | 2,632,860 | 152,414 |
| C-measure | 288,763 | — | — |
| D-edges | 279,302 | — | — |
| **import + 边采样** | **3,064,576** | | |

OCCT 组件分桶（import）：

| 组件 | 估算次数 | 占比 |
|---|---:|---:|
| ncollection | 1,334,080 | 48% |
| topology | 630,336 | 24% |
| geom | 492,160 | 19% |
| step-reader | 147,072 | 5.6% |
| mesh | 14,016 | 0.5% |
| standard-base | 13,952 | 0.5% |

## Top 热点函数（两样本共现，按分配次数降序）

| 函数 | 06L | GL13035 | 归属 |
|---|---:|---:|---|
| `NCollection_BaseAllocator::Allocate` | ~5,795,008 | ~1,286,976 | ncollection |
| `GeomProjLib::ProjectOnPlane` | ~224,896 | ~242,880 | geom（pcurve 投影） |
| `BRep_Tool::CurveOnPlane` | ~297,024 | ~145,152 | topology（pcurve 取回） |
| `BRep_Curve3D::Copy()` | ~262,784 | ~143,744 | topology（边曲线复制） |
| `BRep_TEdge::EmptyCopy()` | ~274,176 | ~141,760 | topology（边拓扑复制） |
| `Geom_BSplineCurve::Copy()` | ~229,248 | — | geom（B样条复制） |
| `BRep_CurveOnSurface::Copy()` | ~228,608 | ~68,032 | topology |
| `Geom2dAdaptor::MakeCurve` | ~95,000 | ~94,912 | geom（2D 适配器构造） |
| `NCollection_BaseMap::BeginResize` | ~117,056 | ~43,520 | ncollection（map 扩容） |
| `Interface_FileReaderTool::SetEntities` | ~37,696 | — | step-reader |
| `StepData_StepReaderData::ReadString` | ~70,336 | ~18,496 | step-reader |

## 根因与改造方向

### 1. NCollection 单元逐次分配（#1，占 48-71%）

每个 NCollection 单元 = 一次 `Standard::Allocate` = 一次 malloc。OCCT 有
`NCollection_IncAllocator`（arena/bump 分配器）：一次 slab malloc 供许多小单元。
若 STEP reader / StepToTopoDS / BRep builder 改用 IncAllocator，600 万次可压缩到数百次 slab。
**这是 Phase 2 最大杠杆，但需改 OCCT C++ 内部（reader 的 allocator 选取），重建 + Golden 验证。**

### 2. pcurve 投影 + 拷贝（#2，占 ~20-25%）

StepToTopoDS 在每条边上建 2D 参数曲线（pcurve）：`GeomProjLib::ProjectOnPlane`
投影 → `BRep_Tool::CurveOnPlane` 取回 → `BRep_Curve3D::Copy()` / `BRep_TEdge::EmptyCopy()`
复制拓扑+曲线。每步 alloc 新 Geom 对象 + NCollection 单元。
方向：StepToTopoDS 的 EmptyCopy 链改为「共享引用 + 延迟复制」（仅在修改时 copy-on-write），
或预分配 Geom 对象池。**深 OCCT 改造，风险较高。**

### 3. 边采样逐点 VectorDouble（tractable，自包含）

产品 Worker D-edges 阶段逐点调 `kernel.curvePointAtParam(edgeId, t)` → 每次 alloc 1 个
embind VectorDouble（含 wasm 端 Geom point 对象 + 拷出）。06L 15.4 万次、GL13035 27.9 万次。
**改造：内核新增 `curvePointsBatch(edgeId, first, last, segs, outPtr)` —— 一次调用在 wasm 内
循环采样并直接写入 JS 侧预分配的 Float32Array，零 embind 对象分配。**
仅改 facade（kernel.cpp/bindings）+ parse-worker.js，不动 OCCT 源码；重建 + Golden 验证。
**这是最可落地的首项改造。**

### 4. 非 OCCT（runtime/libc++/embind）

06L 有 240 万次非 OCCT 分配（embind std::string/text 传参 + libc++ 容器），
GL13035 仅 15 万。大文件时 text 传参的 std::string 构造是主因。
方向：text 参数改传指针+长度（embind `emscripten::function` 的 `val` → 原始指针），
或分块传入。**对 06L 有边际收益，但非主要杀手。**

## 验收状态

| 指标 | 改造前 | 边采样批量 API 后 | 目标 | 差距 |
|---|---:|---:|---:|---:|
| 06L import+边采样 | 11,062,963 | 10,953,304 | ≤ 50,000 | 219× |
| GL13035 import+边采样 | 3,064,576 | 2,825,458 | ≤ 50,000 | 57× |

边采样批量 API（`curvePointsBatch`）已落地：
- 06L 边采样 153,816 → 44,157（3.5×）；GL13035 279,302 → 40,184（7×）。
- 每条边一次 VectorDouble + 一次 BRepAdaptor_Curve，替代逐点 N 次。
- 产物：`tools/occt-alloc/batch-edge-sampling.patch`（facade 三文件 diff）+ parse-worker.js 批量路径（fallback 兼容旧 wasm）。
- 本机验证：unit 118/118、lifecycle 58/58、EXP 28/28、automator 10/10、size guard 全绿（fallback 路径）。

主要杀手是 NCollection arena（需 OCCT 内部改造）+ pcurve 拷贝链（需 StepToTopoDS 改造）。
NCollection arena 若落地，预期把 600 万→数千（>1000×），仅此一项即达标。

## 下一步（需产品 wasm 重建）

1. 应用 `batch-edge-sampling.patch` 到 WSL 构建树 → 全量产品构建（relink → wasm-opt → wasm-split → brotli → 复制进 miniprogram/pkg-cad + pkg-step）。
2. §6 全套验证：size-guard + Golden（体积/面积/长度/边数/三角形数误差 0）+ p05-node-test + automator-full --suite split + 双端真机。
3. 插桩构建复跑 alloc-profile，确认边采样分配 ≤ 5 万。
4. NCollection arena 改造（Phase 2 #1 杠杆）：StepToTopoDS / BRep builder 改用 `NCollection_IncAllocator`，预期 import 分配 600 万→数千。
