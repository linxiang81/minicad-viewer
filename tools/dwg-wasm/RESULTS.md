# DWG（LibreDWG）可行性 spike 结果 — G1/G2/G3

> 本目录是**构建/验证工具**，不参与小程序打包。LibreDWG 为 **GPL-3.0-or-later**，
> 产物只落在 WSL 的 `~/dwg-wasm-out`，**未复制进仓库**。
> 执行：`wsl -d Ubuntu -- bash -l tools/dwg-wasm/build.sh`

## 结论摘要

| Gate | 结果 | 证据 |
|---|---|---|
| **G1 体积** | **PASS** | wasm 原始 5,307,980 B → brotli **757,041 B（739.3 KB）**；glue 63,802 B |
| **G2 平台** | **静态 PASS，真机未验** | 仅 18 个函数 import、无 globals/table/memory import；`new Function` 0 处；TextDecoder 存在；`instantiateWasm` 钩子可用 |
| **G3 覆盖率** | **转换 100%，渲染 71%** | 141 个上游 DWG（R1.4–R2018）全部转换成功、0 崩溃；100 个产出可渲染几何 |
| **G0 法务** | **未决，且是硬阻断** | 仓库内**无**任何 GPL-3 结论；PRD（`doc/minicad-viewer-pr.md:43`）把 DWG 列为**范围外**，`mvp/docs/...:440` 已标注「LibreDWG GPL 协议风险高」 |

## G1 体积

| 项 | 值 |
|---|---|
| `libredwg.wasm` 原始 | 5,307,980 B（5,183.6 KB） |
| `libredwg.wasm.br`（q11） | **757,041 B（739.3 KB）**，压缩比 7.01x（sha256 `30d991d5…`） |
| `libredwg.js`（glue） | 63,802 B（进主包，sha256 `3e502a9d…`） |

预算：主包 1217.6 → 约 **1219 / 2048 KB**；`pkg-dwg` 约 **740.7 / 2048 KB**，可容纳。
（`node tools/product-size.mjs` 当前：主包 1217.6、pkg-cad 1801.9、pkg-step 897.3）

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

> **后续状态**：G0 已由用户确认（「已有 GPL-3 结论，继续集成」），DWG 支持已实施并合入；
> 本节保留 spike 当时的记录。GPL-3 的分发义务与回滚方式见 `README.md` §5 与 `AGENTS.md` §3.1。

- 仓库（含 `doc/`、`README.md`、计划文件）**没有任何** GPL-3.0 分发结论。
- 事实：LibreDWG 为 GPL-3.0-or-later（强 copyleft）。把其 wasm 静态链入并随**闭源**小程序分发，
  与 GPL-3 的义务冲突；LGPL（OCCT）那套「保留声明 + 可替换」的做法在 GPL-3 下不成立。
- 计划 §3 已写明：G0 不过 → 本计划整体作废，只能回到方案 A（引导用户转 DXF）或其他非 GPL 路线。

## 复现命令

```powershell
wsl -d Ubuntu -- bash -l tools/dwg-wasm/build.sh
wsl -d Ubuntu -- bash -lc "node tools/dwg-wasm/corpus-scan.cjs ~/dev/minicad-viewer/dwg-wasm-out ~/dev/minicad-viewer/libredwg-src/test/test-data --ver=-1"
wsl -d Ubuntu -- bash -lc "node tools/dwg-wasm/corpus-analyze.cjs ~/dev/minicad-viewer/dwg-wasm-out ~/dev/minicad-viewer/libredwg-src/test/test-data > ~/dev/minicad-viewer/scratch/a.json"
wsl -d Ubuntu -- bash -lc "node tools/dwg-wasm/analyze-summary.cjs ~/dev/minicad-viewer/scratch/a.json"
```

## 构建来源与产物（provenance）

WSL 侧实际用到/产生的目录（`build.sh` 已把上游钉在固定 commit，保证可复现）。
**全部位于 `~/dev/minicad-viewer/`**（AGENTS §5 的 WSL 目录约定）：

| 目录 | 用途 | 来源 / 版本 |
|---|---|---|
| `~/dev/minicad-viewer/libredwg-src` | **唯一第三方源码**（LibreDWG） | `git clone https://github.com/LibreDWG/libredwg.git`，钉在 `34f02f54b9aacb5708c1d3d2070efb3e4b2d8c43`（2026-09-10）。**未被修改**：`git status` 干净，无本地补丁 |
| `~/dev/minicad-viewer/emsdk` | Emscripten 工具链 | 已安装 SDK **5.0.3**（`285c424dfa9e83b03cf8490c65ceadb7c45f28eb`）；emsdk 仓库本身在 `5eb0bde7`。原位留 `~/emsdk` 符号链接供只读归档脚本使用 |
| `~/dev/minicad-viewer/libredwg-build-wasm` | wasm 构建目录（out-of-source） | `emcmake cmake` + cmake 3.28.3；产出 `libredwg.a`（15.4 MB 静态库）与 `src/config.h` |
| `~/dev/minicad-viewer/libredwg-build-native` | 本机 gcc 构建，用于生成测试件与 golden | 同一份源码；产出 `dwg2dxf` / `dwgread` / `dxf2dwg` / `dwgwrite` |
| `~/dev/minicad-viewer/dwg-wasm-out` | 最终 wasm 产物（**仓库外**，GPL-3 边界） | `libredwg.js` 63,802 B、`libredwg.wasm` 5,307,980 B、`libredwg.wasm.br` 757,041 B |
| `~/dev/minicad-viewer/dwg-fixture` | 测试件生成器 | `gen-fixture`（编译自仓库内 `tools/dwg-wasm/gen-fixture.c`） |
| `~/dev/minicad-viewer/scratch` | 探针与临时产物 | `blockstats` 等（编译自仓库内 `tools/dwg-wasm/blockstats.c`） |
| `~/dev/minicad-viewer/dwg-corpus`、`libredwg-src/test/test-data` | 语料 | 仅本地分析，**未入库**（第三方图纸不再分发） |

在 WSL 中编译的**仓库内**源码（其余都是仓库外的上游/工具链）：

| 源文件 | 编译方式 | 产物 |
|---|---|---|
| `tools/dwg-wasm/dwg2dxf-wasm.c` | emcc 5.0.3，链接 `libredwg.a` | `libredwg.js` + `libredwg.wasm`（→ 复制为 `miniprogram/workers/lib/libredwg.js`、`miniprogram/pkg-dwg/libredwg.wasm.br`） |
| `tools/dwg-wasm/gen-fixture.c` | 本机 gcc，链接 native `libredwg.a` | `tools/dwg-wasm/fixtures/*.dwg` 测试件 |
| `tools/dwg-wasm/blockstats.c` | 本机 gcc | G3 语料统计（模型空间 vs 块内实体） |

未使用/未改动：autotools（WSL 未装 autoconf/libtool，改用 LibreDWG 自带 CMake 构建）、
`mvp/`（只读）、OCCT 相关产物。上游源码**无补丁**；唯一的 glue 改动是我方
`patch-glue.cjs` 对**编译输出**打的 worker 守卫，不涉及上游代码。

### 版本钉住与可复现性（已修复）

**症状**：libredwg 产物里嵌入的版本是**本仓库的 HEAD 短 SHA**，且每次提交后重建都变
（`PACKAGE_STRING "LibreDWG 31216a3"` → `"LibreDWG 1659668"`），造成 739 KB 二进制产物无意义 diff；
fixture 的 DXF 也同样带上（`999 LibreDWG 31216a3` 注释）→ fixture 无谓 churn。

**根因**：LibreDWG `CMakeLists.txt:21-29` 用**相对路径**判断 `if (EXISTS ".version")`，
缺失时 fallback `git describe --long --tags --always`——两者都相对 **cmake 的当前工作目录**；
而我们的构建脚本是从本仓库根目录调用的，于是抓到了本仓库的 HEAD。上游源码树里没有 `.version`
（该文件平时由 `autogen.sh` 生成）。

**修复**（不改上游源码）：

1. `build.sh` / `build-fixture.sh` 改为在 `$SRC` 目录内运行 cmake（`cd "$SRC" && cmake -S "$SRC" …`）；
2. 两个脚本都钉住 `REF`（默认 `34f02f54b9aacb5708c1d3d2070efb3e4b2d8c43`），构建后校验
   `config.h` 的 `PACKAGE_VERSION` 必须指向该 commit，否则告警；
3. 产物版本变为正确的 `0.14.8597-0-g34f02f5`（LibreDWG 自身 `git describe`）。

**验证**：清空构建目录重建后再连续构建一次，`libredwg.wasm` 与 `libredwg.wasm.br` **逐字节一致**
（`cmp` 无差异），且 DXF 头部注释为 `999 LibreDWG 0.14.8597-0-g34f02f5`；golden 数值不变
（plan 4 实体/125 段/总长 432.756757，solid 1 实体/总长 50）。

### 复现需要什么（环境锁定）

**不需要**把 `libredwg-src` 提交进本仓库：`build.sh` 会自行 clone 并按钉住的 commit checkout
（第三方源码入库会带来体积与许可问题，见 `AGENTS.md` §R3/R6）。要复现，只需保证下面几项：

| 项 | 已验证值 | 说明 |
|---|---|---|
| LibreDWG 源码 | `34f02f54b9aacb5708c1d3d2070efb3e4b2d8c43`（tag `0.14.8597`） | 已钉在 `build.sh` 的 `REF`；脚本负责 clone + checkout，**无需入库** |
| Emscripten | **5.0.3**（`285c424d…`） | 装在 `~/emsdk`（独立 git 仓库，repo `5eb0bde7`）；换 emcc 版本会改变 codegen → 脚本已加版本告警 |
| cmake | 3.28.3 | 影响 `config.h` 的探测结果 |
| gcc / Node | 13.3.0 / v20.20.2 | gcc 仅 native 侧（fixture、golden、blockstats）；Node 负责 brotli 打包与全部校验脚本 |
| brotli | Node zlib、q11 | 参数写死在 `brotli.cjs` |

两档「复现」要分开看：

- **功能复现**（产出等价产物、能过测试）：钉住 LibreDWG commit + 任一相近 emcc 即可。
  `tools/dwg-node-test.cjs` 校验的是**入库产物本身**，所以换环境也能给出结论。
- **字节复现**（hash 与入库一致）：必须 LibreDWG 同 commit + **emcc 5.0.3** + 同一 cmake/gcc +
  脚本内固定 flags 与 brotli q11。本机已实测同环境连续两次构建逐字节一致。

脚本自带的三个防呆：

1. cmake 必须在 `$SRC` 内运行（否则版本探测会抓到别的仓库 HEAD，见上文）；
2. 构建后校验 `PACKAGE_VERSION` 必须指向钉住的 commit，否则告警；
3. emcc 版本 ≠ 5.0.3 时告警（提示「功能等价但 hash 不可比」）。

### fixture 也是字节可复现的

`gen-fixture.c` 生成的两套测试件曾每次重新生成都产生无意义 diff，原因是两处**时间来源**：

1. `dwg_new_Document` 把「当前时间」写进 `$TDCREATE/$TDUPDATE/$TDUCREATE/$TDUUPDATE`
   （DXF 里表现为儒略日，如 `2461300.905850000`，实测两次生成相差 ~20 分钟）；
2. `dwg_add_BOX` 生成的 SAT 文本头部也带时间（ACIS 混淆后表现为几个字节的差异）。

修法：⑴ 在 `gen-fixture.c` 里把 6 个 `BITCODE_TIMEBLL` 字段钉成固定值（JD 2451545）；
⑵ solid fixture 改用 `dwg_add_3DSOLID(hdr, FIXED_SAT)` 传入**固定最小 SAT 文本**，不再用
`dwg_add_BOX`。

**验证**：连续两次完整重新生成，6 个产物（两个 `.dwg`、两个 `.native.dxf`、两个 `.golden.json`）
全部 `cmp` 一致。

> 注意：solid fixture 里的 ACIS 文本是**占位**（只为让 DXF 里出现 `3DSOLID`、触发提示链路），
> 不是真实几何——若将来做 B-native 的 ACIS 线框提取，需要另建真实实体的测试件。


