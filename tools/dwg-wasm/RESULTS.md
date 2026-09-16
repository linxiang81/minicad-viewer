# DWG（LibreDWG）可行性 spike 结果 — G1/G2/G3

> 本目录是**构建/验证工具**，不参与小程序打包。LibreDWG 为 **GPL-3.0-or-later**，
> 产物只落在 WSL 的 `~/dwg-wasm-out`，**未复制进仓库**。
> 执行：`wsl -d Ubuntu -- bash -l tools/dwg-wasm/build.sh`

## 结论摘要

| Gate | 结果 | 证据 |
|---|---|---|
| **G1 体积** | **PASS** | wasm 原始 5,308,011 B → brotli **756,029 B（738.3 KB）**；glue 65,393 B |
| **G2 平台** | **静态 PASS，真机未验** | 仅 18 个函数 import、无 globals/table/memory import；`new Function` 0 处；TextDecoder 存在；`instantiateWasm` 钩子可用 |
| **G3 覆盖率** | **转换 100%，渲染 71%** | 141 个上游 DWG（R1.4–R2018）全部转换成功、0 崩溃；100 个产出可渲染几何 |
| **G0 法务** | **未决，且是硬阻断** | 仓库内**无**任何 GPL-3 结论；PRD（`doc/minicad-viewer-pr.md:43`）把 DWG 列为**范围外**，`mvp/docs/...:440` 已标注「LibreDWG GPL 协议风险高」 |

## G1 体积

| 项 | 值 |
|---|---|
| `libredwg.wasm` 原始 | 5,308,011 B（5,183.6 KB） |
| `libredwg.wasm.br`（q11） | **756,029 B（738.3 KB）**，压缩比 7.02x |
| `libredwg.js`（glue） | 65,393 B（进主包） |

预算：主包 1112.9 → 约 **1178 / 2048 KB**；`pkg-dwg` 约 **738 / 2048 KB**，可容纳。
（`node tools/product-size.mjs` 当前：主包 1112.9、pkg-cad 1801.9、pkg-step 897.3）

## G2 平台

构建 flags（`tools/dwg-wasm/build.sh`）：`-Oz`、`-sDYNAMIC_EXECUTION=0`、`-sTEXTDECODER=1`、
`-sENVIRONMENT=worker,node`、`-sMODULARIZE=1`、`-sALLOW_MEMORY_GROWTH=1`、`-sFORCE_FILESYSTEM=1`、
未使用 `-mtail-call`。

- wasm ABI：`{"a.function": 18}` — 只有 18 个函数 import，**无 globals / table / memory import**，
  不会触碰 OCCT 的 `SHARED_INIT` / `PH_MAX`（§3.2 不受影响）。
- glue 中 `new Function|Function(` 出现 **0** 次 → `DYNAMIC_EXECUTION=0` 生效。
- glue 中出现 `TextDecoder` → `TEXTDECODER=1` 生效。
- glue 含 `instantiateWasm` 与 `wasmBinary` 钩子 → 可按 OCCT 同款方式用
  `WXWebAssembly.instantiate('pkg-dwg/libredwg.wasm.br', imports)` 注入，绕开 glue 内置
  `fetch/XMLHttpRequest` 加载路径（小程序 Worker 内均不可用）。
- `-sENVIRONMENT=worker,node` 中的 `node` 是为了让 C2 的纯 Node 测试能加载，代价约 1–2 KB。

**未验证**：真机（iOS 优先）的分包下载触发、`WXWebAssembly` 按路径实例化 `.br`、内存与崩溃。

## G3 覆盖率（语料：LibreDWG `test/test-data`，141 个 DWG，R1.4 → R2018）

| 指标 | 值 |
|---|---|
| 转换成功 | **141 / 141**（0 读失败、0 挂起、0 崩溃） |
| 产出可被 `parseDXF` 解析 | **100 / 141（70.9%）** |
| 无任何可渲染几何 | 41（全部因为图纸内容整体落在渲染器支持范围外） |
| 转换耗时 | p50 **59 ms**、p90 **73 ms**、max **329 ms**（最大输入 2.18 MB） |
| DXF 回传体积 | 最大 **6.35 MB**（输入 2.18 MB）；简单图约 3.3x 膨胀 |

### 两个决定性发现

1. **必须保持源版本输出，不能降级目标版本。**
   目标 R2000（`--as r2000`）会把 `ENTITIES` 写空（`2018/Line.dwg` 转出 79,833 B 但 0 实体）；
   保持源版本（R2018）则正确写出 LINE，`parseDXF` 解析出 1 实体、bbox 10..20。
   → 计划 §4 A4 的「默认 R2000、R12 备选」**作废**，改为「保持源版本」。
2. **同一 wasm 实例连续转换多个文件会挂起。**
   逐文件独立进程扫描 141 个文件全部正常；单进程内复用同一实例会在中途死锁。
   → 产品侧「一文件一 Worker、切换即 terminate」（AGENTS §3.3）天然满足，但要写进实现约束。

### 不可见内容（渲染器忽略 / 转换跳过）

41 个「零几何」样本的成因分布：`3DSOLID`(ACIS)、`XLINE`、`MLINE`、`RAY`、`MTEXT/TEXT`、
`VIEWPORT`、`PDFUNDERLAY`、以及**只含块定义或 INSERT** 的图纸（`r2.10/block.dwg`、`r10/tmp_line.dwg`）。

全语料实体实例统计：可渲染 ≈ 3,215（LINE 2094 / ARC 290 / SPLINE 366 / LWPOLYLINE 205 /
CIRCLE 70 / ELLIPSE 64 / POLYLINE 51 / POINT 28 / SOLID 25 / 3DFACE 22）；
**不可见 ≈ 1,032（约 22%）**：INSERT 225、DIMENSION 187、TEXT 103、3DSOLID 68、MTEXT 49、
ATTRIB 44、IMAGE 35、ATTDEF 27、VIEWPORT 18、REGION 17、LEADER 15、RAY 15、MLINE 15、
XLINE 14、HATCH 13、MULTILEADER 13 等。

### 交付口径影响（对应计划 §2 / §7.3）

上游语料是「单实体样例」，71% 不代表真实图纸。真实工程图以**块（INSERT）+ 文字 + 标注**为主，
这三类恰好全部不可见 → 首版观感会是**能看清线框几何、但图框/标题栏/文字/尺寸全空**。
这与计划 §2 的预判一致，但**必须在交付前让用户确认可接受**。

### 语料代表性（重要限制）

上游 `test/test-data` 是**单实体夹具**：141 个文件里 **117 个不含任何 INSERT/DIMENSION**
（`circle.dwg`、`Text.dwg`、`RAY.dwg` 这类一个文件一个实体），另有 12 个 `example_*` 是同一张图的
不同版本。因此：

- 「100/141 可渲染」**不能**外推到真实图纸；
- 真实工程图以块（INSERT）+ 文字 + 标注为主，观感会明显差于本语料；
- 本语料只能证明**机制**可行（转换、解析、遍历），不能证明**真实图纸的可用度**。
- 仓库内没有真实 DWG 语料（计划 §7.4 的语料来源/合法性问题仍未解决）。

## G0 法务（阻断项）

- 仓库（含 `doc/`、`README.md`、计划文件）**没有任何** GPL-3.0 分发结论。
- 事实：LibreDWG 为 GPL-3.0-or-later（强 copyleft）。把其 wasm 静态链入并随**闭源**小程序分发，
  与 GPL-3 的义务冲突；LGPL（OCCT）那套「保留声明 + 可替换」的做法在 GPL-3 下不成立。
- 计划 §3 已写明：G0 不过 → 本计划整体作废，只能回到方案 A（引导用户转 DXF）或其他非 GPL 路线。

## 复现命令

```powershell
wsl -d Ubuntu -- bash -l tools/dwg-wasm/build.sh
wsl -d Ubuntu -- bash -lc "node tools/dwg-wasm/corpus-scan.cjs ~/dwg-wasm-out ~/libredwg-src/test/test-data --ver=-1"
wsl -d Ubuntu -- bash -lc "node tools/dwg-wasm/corpus-analyze.cjs ~/dwg-wasm-out ~/libredwg-src/test/test-data > /tmp/a.json"
wsl -d Ubuntu -- bash -lc "node tools/dwg-wasm/analyze-summary.cjs /tmp/a.json"
```
