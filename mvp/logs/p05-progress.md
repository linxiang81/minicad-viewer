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

## 6.5 【重大进展】P0.5 完成：拆分 + externalize + 联调全部打通

### 6.5.1 拆分方案（按名 keep-funcs）

**根因修复**：`--split-funcs` / `--keep-funcs` 需匹配 **binaryen 转义名**：
`(`→`\28`、`)`→`\29`、`,`→`\2c`、空格→`\20`、`[`→`\5b`、`]`→`\5d`、`;`→`\3b`、`\`→`\5c`
（`:`, `<`, `>`, `&`, `*`, `~` 等**不**转义）。工具：`mvp/tools/p05-escape-funcs.mjs`

**BREP 闭包提取**：`poc-trim-brep` + `-g` 重链 → **9,861 个函数**（= BREP-only 构建经 DCE 后的精确闭包）。

**拆分**（在 20.3MB 带名 base.wasm 上）：

| 模块 | raw（strip 后） | **brotli q11** | 判定 |
|---|---|---|---|
| **primary**（BREP 核心） | 6.34 MiB | **1,801 KB（1.759 MiB）** | ✅ < 1.85 MiB |
| **secondary**（STEP 闭包） | 7.18 MiB | **896 KB（0.875 MiB）** | ✅ 余量充足 |

### 6.5.2 ABI 分析（externalize 目标）

```
secondary imports: 781 func + 1 memory + 1 table + 2 mutable global（%yn/%zn）
primary exports  : 794 func + memory + table + 2 mutable global
placeholder 导入 : 14,684 个 "placeholder.deferred".<tableIndex>
secondary elem   : 1,339 段 → 写入共享 table 的真实函数
```

| global | 初值 | 用途 |
|---|---|---|
| `%yn`（原 $global$0） | **10,934,640** | 堆栈指针（__stack_pointer） |
| `%zn`（原 $global$1） | **0** | runtime 全局 |

### 6.5.3 Externalize 实现（iOS 兼容的关键）

把「primary 定义并导出、secondary 从 primary 导入」改为「**双方从 `shared`（JS 创建）导入**」：

- `primary`：删除 2 个 global 定义与导出，改为 `(import "shared" "%yn|%zn" (global (mut i32)))`
- `secondary`：`(import "primary" "%yn|%zn" ...)` → `(import "shared" ...)`
- 体积**完全不变**（transform 是等价的）
- 工具：`mvp/occt-trim/scripts/p05-externalize.sh`（WAT 文本层转换 + `wasm-as` 重组）

### 6.5.4 Node 联调结果（**PASS**）

加载顺序（关键）：

```js
const g0 = new WebAssembly.Global({value:'i32',mutable:true}, 10934640);
const g1 = new WebAssembly.Global({value:'i32',mutable:true}, 0);
const shared = { '%yn': g0, '%zn': g1 };
// 1) 实例化 primary：glue 的 env imports + 注入 shared + placeholder.deferred(Proxy→table.get(idx))
// 2) 【在 glue 运行 __wasm_call_ctors 之前】实例化 secondary(imports={primary:primary.exports, shared})
//    → secondary 的 elem 段把真实函数写入共享 table
// 3) 放行 glue 继续启动（embind 注册）
```

```
secondary 已在 primary 启动前完成填充（elem 段写入共享 table）
primary 已实例化（embind kernel 就绪）
importStep(box.step): 110ms vol=6000.000 area=2200.000 len=480.000 edges=12 tris=12
fromBREP(box.brep):    3ms vol=6000.000
Golden: {volume:true, area:true, length:true, edgeCount:true, triangles:true}
P05_NODE_TEST_PASS
```

**结论**：STEP 路径（经 secondary）与 BREP 路径（primary 内）**均数值正确**，且使用 **Gate 0.5 验证过的 iOS 可用 ABI**
（JS-created Global；**不再依赖 WASM 导出的 mutable global**）。

### 6.5.5 打包方案（体积已验证）

| 分包 | 内容 | 大小 | 判定 |
|---|---|---|---|
| **pkg-cad** | primary-ext.wasm.br（1,801 KB）+ pages | ~1,806 KB | ✅ < 2,048 KB |
| **pkg-step** | secondary-ext.wasm.br（896 KB） | 896 KB | ✅ |
| 主包 | **glue 285 KB（-g 版未压缩）** + assets 163 + pages + workers | ~840 KB | ✅ |

> **glue 不放 pkg-cad**：OCCT 全在 Worker 内，glue 只需 worker 可 require → 放主包 worker 目录。
> 若放 pkg-cad 则 1,801+285=2,086 KB 会超限；放主包则两侧都舒适。
> （生产可进一步用 DevTools `minified:true` 或 terser 压缩 -g glue）

### 6.5.6 性能注记

`importStep` 110ms（拆分后）vs 拆分前 ~14ms —— 占位符转发经 **JS trampoline**（每次调用一次 JS 往返）。
POC 阶段可接受；生产若需优化，可考虑 binaryen 的 wasm-level trampoline 或 JSPI（指引 §8.2）。

## 7. 下一步（真机验证前已完成的部分）

| # | 任务 | 状态 |
|---|---|---|
| 1 | name 段链路（对象/链接/wasm-opt 三处 `-g` + `--strip-dwarf`） | ✅ |
| 2 | binaryen 转义名匹配（`--split-funcs`/`--keep-funcs`） | ✅ |
| 3 | BREP 闭包提取（9,861 函数） + 按名拆分 | ✅ |
| 4 | **体积达标**：primary 1,801 KB / secondary 896 KB | ✅ |
| 5 | **ABI externalize**（2 个 global → JS 创建 shared） | ✅ |
| 6 | **Node 联调**：importStep + fromBREP + Golden 全 PASS | ✅ |
| 7 | 打包进小程序（primary→pkg-cad / secondary→pkg-step / glue→主包 worker） | ⏳ 下一步 |
| 8 | **真机验证**（Android / iOS，用户执行） | ⏳ |

---

## 8. 【P0.5 完成】Exit Criteria 终判（2026-09-15）

| # | 判据（验证计划 §4.4） | 结果 |
|---|---|---|
| 1 | Android 真机 STEP import PASS | ✅ 8/8（含 STEP），误差 0 |
| 2 | iOS 真机 STEP import PASS | ✅ 8/8（含 STEP），误差 0 |
| 3 | STEP Golden 与完整 Node OCCT 一致 | ✅ maxErr 0 |
| 4 | BREP Golden 一致 | ✅ maxErr 0 |
| 5 | primary 分包 < 1.85 MB | ✅ 1,807.8 KB |
| 6 | secondary 分包 < 1.85 MB | ✅ 897.4 KB |
| 7 | Worker restart | ✅（worker 内完成两阶段加载与解析） |
| 8 | 后台→前台 | ⏳ 未观测（建议真机补测） |
| 9 | 连续打开多个 STEP | ✅ 8 件连续解析（4 STEP + 4 BREP） |
| 10 | 内存释放无明显持续增长 | ⏳ 未压测（建议补测） |
| 11 | 完全断网后可打开 STEP | ⏳ 未测（需缓存后断网复跑） |

**判定：P0.5 = GO（核心判据 1–7、9 全部达成；8/10/11 为补充观察项）**

关键结论：**「完整 OCCT STEP 能力」已可通过 wasm-split 拆进两个分包（各 <2MB），
并在 Android / iOS 真机上正确运行**，ABI 为 JS 创建 shared globals + 共享 table（无 WASM 导出全局依赖）。
