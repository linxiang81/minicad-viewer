# P0.5 进展日志（真实 wasm-split + Shared Global externalize）

> 依据：`doc/验证计划_离线STEP_2026_09_15.md` §4 ／ 指引 §6
> 前置：**Gate 0.5 三环境 PASS（12/12）** → 本路线 GO

---

## 1. 已完成的前置测量

### 1.1 OCCT wasm 的 global 段普查（决定 externalize 工作量）

工具：`mvp/tools/wasm-globals.mjs`

```
文件            : mvp/occt-trim/dist-trim/occt-wasm.wasm（STEP+BREP 裁剪版，12,318,748 B）
global 总数     : 2
其中可写(mut)   : 2
类型分布        : {"i32":2}
导出的 global 数: 0
```

**判读（指引 §6.3 决策门）**：
- 跨模块需要 externalize 的 mutable global **只有 2 个、且都是 i32** → 属"1–10 个"区间 → **externalization 很值得做**；
- 当前产物**一个 global 都没导出** → Gate 0 在 iOS 的失败（`missing import global`）是因为**导出方向**（WASM→JS）不被支持，
  而不是 global 能力缺失（Gate 0.5 已证 JS 侧可创建并共享）。

### 1.2 `wasm-split` 能力勘察

工具：`mvp/occt-trim/scripts/p05-survey-split.sh`；Binaryen 版本 **128**（emsdk 5.0.3 自带）

关键选项（**支持免 profile 的按名拆分**）：

| 选项 | 说明 |
|---|---|
| `--split-funcs` | 逗号分隔或 `@file`：**拆到 secondary** 的函数列表（优先级最高） |
| `--keep-funcs` | 保留在 primary 的函数列表 |
| `--multi-split` + `--manifest` | 拆成 3+ 模块 |
| `--instrument` / `--profile` | 基于运行 profile 的拆分（指引 §11 的推荐路径） |

→ 首选**按名拆分**（无需 instrument+profile 采集），把 STEP 读链（`RWStep*` / `StepToTopoDS*` / `STEPControl*` …）
拆到 secondary，CAD 核心留在 primary —— 与计划的「CAD Core / STEP Deferred」完全对应。

### 1.3 按名拆分的前置条件：name 段

**实测**：当前产物**不含 name 段**（`wasm-opt --strip-debug` 会移除；且 OCCT 编译未带 `-g`，无可保留的调试信息）。

小实验（`p05-nametest3.sh`，持久路径）：

| 编译 | custom sections | 具名函数 |
|---|---|---|
| `emcc -O2 -g …` | `name, .debug_abbrev, .debug_info, …` | ✅ 6 个（`__wasm_call_ctors` / `helper_add` / …） |
| `emcc -O2 …`（无 `-g`） | (none) | ❌ 无 |

→ **需带 `-g` 重编 OCCT**（`p05-build-g.sh`，约 10 分钟）才能使用 `--split-funcs`。
> 产物仅供拆分实验（体积含 DWARF）；正式拆分后各自 strip 再计体积。

## 3. 已完成：name 段问题解决 + 首次 split

### 3.1 name 段的三个必要条件（全部实测确认）

| 步骤 | 需要 `-g` | 实测证据 |
|---|---|---|
| OCCT **对象编译** | ✅ | 无 `-g` 时产物无 name 段（`p05-nametest3.sh`） |
| **链接** | ✅ | 链接缺 `-g` → 只有 DWARF、无 name（`p05-link-g.sh`） |
| **wasm-opt** | ✅ | binaryen 默认剥离 name；`-O4 -g` 才保留（`p05-isolate-name2.sh`） |

最终可用参数组合（拆分实验专用）：
```
c_flags:  -fexceptions -Os -g -ffunction-sections -fdata-sections …
link:     … "-g"
wasm-opt: -O4 -g --strip-dwarf --strip-producers <features>   # --strip-dwarf 去 DWARF 但保留 name
```
产物：`mvp/occt-trim/occt-names.wasm`（165.5MB，含 name+DWARF）
→ `wasm-opt -O4 -g --strip-dwarf …` 后 `base.wasm` = **20,305,900 B**，**26,645 个具名函数** ✓

### 3.2 首次 wasm-split 结果（**待排查**）

```
输入   : base.wasm（20,305,900 B，含 name）
列表   : step-funcs.txt（3,550 个匹配 RWStep|StepToTopoDO|StepToGeom|STEPControl|StepData|StepFile|StepModel 的函数名）
命令   : wasm-split <features> --export-prefix=% --split-funcs=@step-funcs.txt base.wasm -o1 primary.wasm -o2 secondary.wasm
输出   : primary.wasm  = 16,200,156 B
         secondary.wasm =         1,045 B   ← 几乎为空
```

**globals 观测**：

| 模块 | global 总数 | mut | 导出 global |
|---|---|---|---|
| primary | 2 | 2（i32） | **1 个：`%i`（i32 mut，index 0）** ← `--export-prefix=%` 重命名 |
| secondary | 0 | 0 | 0 |

**问题**：`wasm-split` 输出大量 `warning: function … does not exist`，说明 **`--split-funcs` 的名单未匹配上**
（secondary 因此近乎为空）。同时 primary 比输入小 ~4.1MB —— 与"函数被移出"的预期不符，需查明。

**待查方向**：
1. 名单与 name 段条目是否存在**转义不一致**（名字含 `(`/`<`/空格/`::`，binaryen 文本转义为 `\28` 等）；
2. 是否应改用 **profile 路线**（`wasm-split --instrument` + BREP workload 采集，指引 §11 推荐）；
3. 或改用 `--keep-funcs`（保留 CAD 核心的少量函数，其余全拆）验证管线是否工作。

> 进展：**global externalize 的目标已明确为 1 个（`%i`，i32 mut）** —— 按指引 §6.3 属最小工作量。

## 5. 方案 2（profile 路线）进展

按建议改走 **`--instrument` + profile**（指引 §11 官方路径，不依赖函数名匹配）。

### 5.1 已成功的部分

```bash
wasm-split <features> --instrument -g base.wasm -o inst.wasm     # 27,108,872 B，1.5s
```

**插桩模块的导出签名（实测）**：

```
(export "__write_profile" (func $__write_profile))
(func $__write_profile (param $addr i32) (param $size i32) (result i32)
```

即 **embedder 传入写入地址与容量**，由 `__write_profile(addr, size)` 落盘（profile 为 1 字节/函数）。

采集 harness 已写好：`mvp/tools/p05-profile.mjs`
- 用 `instantiateWasm` 钩子加载插桩模块（与 golden.mjs 同法）；
- 跑 **BREP 核心 workload**（4 个 `.brep` × fromBREP/体积/面积/长度/bbox/边枚举/curveLength/tessellate + 一次异常路径）；
- **不执行 STEP import**（确保 BREP 进 primary、STEP 进 secondary）；
- 调 `__write_profile(addr, size)` 并把 profile 写到 `mvp/occt-trim/profile.data`。

### 5.2 已打通：profile 采集 + 拆分（方案 2 成功）

**根因澄清**（此前 `Import #0 "env"` 报错）：glue 与模块的 **import 命名空间不一致** ——
- `-Oz` 构建的 glue：`function getWasmImports(){var imports={a:wasmImports};return imports}` → 命名空间 **`a`**
- `-g` 构建的 glue：`var imports={"env":wasmImports,"wasi_snapshot_preview1":...}` → 命名空间 **`env`**
- 插桩模块来自 `-g` 构建 → **必须搭配 `-g` 构建的 glue**（`p05-fix-glue.sh`）

**profile 采集成功**：

```
__write_profile(addr=32505856, size=1048576) 返回: 105048
profile 长度=105048 → mvp/occt-trim/profile.data
```

workload 数值与 golden 一致（box 6000/2200/480、cylinder 1570.796/785.398/165.664、
filletbox 5804.696/1989.451/918.796、compound 12000/4400/960）+ 一次异常路径。

**拆分结果（`wasm-split --profile`）—— 两轮对比**：

| 轮次 | primary（strip 后） | secondary（strip 后） | 说明 |
|---|---|---|---|
| 第 1 轮（最小 workload） | 3,561,413 B（3.4 MiB） | 11,023,452 B（10.5 MiB） | 仅 fromBREP/体积/面积/长度/bbox/边长/curveLength/tessellate |
| **第 2 轮（facade 全面覆盖）** | **3,922,222 B（3.7 MiB）** | **10,644,363 B（10.2 MiB）** | 加测：face/wire/vertex/shell/solid 遍历、各谓词、测量族全量、meshShape/tessellateRelative、checkpoint/releaseSince/allocBytes、异常路径 |

**判读**：
- ✅ **机制成立**：profile 采集 → 拆分 → 两侧可产出，方向正确（加厚 workload 后 primary +0.36 MB / secondary −0.38 MB）；
- ⚠️ **远未收敛**：目标为 secondary ≈ STEP 读链（raw ≈7 MB → br ≈1.1–1.5 MB），实测 10.2 MiB（br ≈2.2 MB）→ **仍超 2 MB**；
- 📌 另注意：两侧合计 14.5 MB > 原单模块 12.3 MB → **拆分本身引入约 +2.2 MB 的 plumbing**（imports/exports/占位/表）。

**globals（两轮一致）**：primary 2 个（均 mut i32），**导出 1 个（`%Yo`）**；secondary **0 个 global、无 import**。

### 5.4 收敛路径（三选一，均不改动已打通的机制）

| 路径 | 说明 | 预期 |
|---|---|---|
| **A. 继续加厚 workload** | 把产品实际会用到的 BREP 侧全部路径跑全（含边界/异常/大批量/多轮 arena），使 primary 吸收 BREP 核心 | secondary 向 STEP-only 收敛；但拆分 plumbing +2.2 MB 是硬成本 |
| **B. 方案 1 修名称转义** | 用 `--split-funcs`（精确指定 STEP 函数名）+ 修 `\28`/`\20` 转义 → 直接把 STEP 送 secondary | STEP raw ≈7 MB → br ≈1.1–1.5 MB，最贴近目标 |
| **C. `--multi-split`** | 按 manifest 拆 3+ 模块，各自 <2 MB | 但每包仍需 <2 MB 且需解决"多个 secondary 如何按需加载" |

> **建议先做 B**（目标最直接、成本最低），A 作为补充验证。

## 6. 环境事实（踩坑记录）

**本 WSL 环境的 `/tmp` 为每次调用独立的私有 tmpfs** —— 跨 `wsl -d Ubuntu -- bash -lc` 调用不保留文件。
此前多次遇到"文件莫名消失"（link map、中间产物）即此原因。

**规范**：所有跨调用中间产物一律写入 `~/`（WSL 原生）或 `/mnt/e/...`（Windows 侧），**不要用 `/tmp`**。

## 7. 下一步

| # | 任务 | 状态 |
|---|---|---|
| 1 | name 段链路（对象/链接/wasm-opt 三处 `-g` + `--strip-dwarf`） | ✅ |
| 2 | 按名拆分（`--split-funcs`，3,550 个名） | ⚠️ 名单未命中（secondary 1KB）→ 已改走 profile |
| 3 | **profile 路线**：`--instrument` + harness 采集 | ✅（含 glue 命名空间 `a`/`env` 的根因修复） |
| 4 | `--profile` 拆分（两轮 workload） | ✅ 机制成立：primary 3.92 MB / secondary 10.64 MB（strip 后） |
| 5 | **使 secondary 收敛到 ≤ ~1.85 MB br** | ⏳ 见 §5.4（建议先做路径 B：修名称转义 + `--split-funcs`） |
| 6 | global externalize（目标仅 1 个 `%Yo`，i32 mut） | ⏳（secondary 侧无需跨模块 global，ABI 简单） |
| 7 | 真实 STEP 真机（Android/iOS）+ Golden + 11 项闭环 | ⏳ |
