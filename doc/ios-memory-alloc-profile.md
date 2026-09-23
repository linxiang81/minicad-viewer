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

## 轮次 5：NCollection/Standard 分配器 arena 改造（2026-09-23）

**根因定位（修正 early 误判）**：`OCCT_MMGT_OPT_FLEXIBLE` 未定义时，
`Standard_MMgrRaw` 类被 `#ifdef` 编译掉，实际生效的是 `Standard::Allocate`
等 4 个函数的 `#else` 直连分支：`Allocate=calloc`、`Free=free`、
`Reallocate=realloc`、`AllocateOptimal=malloc`。每实体几十次系统调用（GL13035
import 实测 278 万次 malloc）就是 iOS 进程被杀的直接原因。

**改造**（`tools/occt-alloc/arena-patch.py`）：把这 4 个函数的 `#else` 分支改为
**free-list bump arena**：
- 块布局 `[4B magic][4B roundedSize][data 8B aligned]`；slab=1MB 链表；
- 同尺寸桶 LIFO 复用（churn 诊断的「零堆增长」断言依然成立）；
- magic 不符的指针回退真实 `free()/realloc()`（兼容 AllocateAligned 等真实指针）；
- `Free` 不再逐个系统调用；slab 在 Worker terminate（wasm 实例销毁）时释放。

**结果（插桩构建实测，分配次数 = malloc 族事件）**：

| 样本 | import 前 | import 后 | import+边采样 前 | import+边采样 后 | 目标 |
|---|---:|---:|---:|---:|---:|
| GL13035 (1.36MB) | 2,785,274 | **1,584** (1758×) | 2,825,458 | **37,299** | ≤50,000 ✓ |
| 06L (5.8MB) | 10,909,147 | **3,589** (3040×) | 10,953,304 | **33,071** | ≤50,000 ✓ |

剩余额度由边采样 embind 层占用（每边 ~8 次 VectorDouble 编组分配，下一步可加
批量参数 API 再降）。

**Golden 零误差**（arena 只改分配策略，不动几何）：
- GL13035：volume=109321815.17896287 / area=28762892.45961381 / length=1147375.7863947088 / edges=4461 / tris=31520；
- 06L：volume=10565.60385860385 / area=19381.83319880553 / length=23776.47215082719 / edges=3682 / tris=46710。

**已发现问题：arena 保留导致后段内存峰值升高**（free-list 只支持同尺寸复用）：

| 阶段峰值 | arena 前 | arena 后 |
|---|---:|---:|
| 06L import | 55.4 MB | 115.0 MB |
| 06L tessellate | 165.6 MB | 286.3 MB |
| GL13035 import | 32.0 MB | **32.0 MB**（无增长）|
| GL13035 tessellate | 79.8 MB | 115.0 MB |

GL13035（用户复现样本）import 阶段零增长；06L 为极端压力样本，后段峰值上升。
该权衡待真机（Phase 3）确认；若 06L 峰值成为问题，可加「≥4KB 大块走真实
malloc」或「块级引用计数的 slab 归还」缓解。

## 下一步

1. 真机验证（Phase 3）：预览构建跑 GL13035 直接打开 + diag=1 阶梯，确认不再退出。
2. 批量参数 API（curveType/curveLength/curveParameters 合并）可把边采样再降 ~2/3。
3. 若 06L 峰值需压制：大块绕过 arena / slab 归还。
