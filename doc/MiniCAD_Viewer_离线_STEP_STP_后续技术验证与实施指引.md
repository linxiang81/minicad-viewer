# MiniCAD Viewer 离线 STEP/STP 后续技术验证与实施指引

> 版本：2026-09-15  
> 用途：跨团队实施交接 / 后续技术验证  
> 目标平台：微信小程序（Android / iOS）  
> 核心目标：**在无需业务网络连接的情况下，本地打开 STEP/STP 文件，并完成 STEP → OCCT B-Rep → 测量 / 拓扑 / Tessellation / 渲染。**
>
> 本文基于现有 POC、最新 Gate 0 / MiniSTEP 实测结果，以及对微信 `WXWebAssembly`、Emscripten / Binaryen、OCCT STEP 读取链的进一步分析整理。
>
> **重要要求：除本文 P3 路线以外，P0.5 / P1.5 / P2.5 均必须做到底，不能只做概念验证或局部实验后提前判死。**
> 每条路线都必须至少完成：  
> **微型机制验证 → 真实 OCCT 集成 → Android 真机 → iOS 真机 → 最终分包体积 → STEP Golden 正确性 → 离线稳定性 → 明确 Go/No-Go。**

---

# 1. 当前项目事实基线

当前已经明确：

- OCCT WASM 本身可以在微信小程序中运行。
- BREP-only 已在 Android / iOS 真机通过。
- BREP-only 分包约 1.62 MB，具备实际发布余量。
- STEP+BREP 完整构建 Brotli 后约 2.59 MiB，对应微信分包约 2.77 MB，超过单分包 2 MB 硬限制。
- 微信 `WXWebAssembly.instantiate()` 只能从包内 `.wasm` / `.wasm.br` 路径实例化，不能接收任意 ArrayBuffer。
- iOS 微信运行时不暴露 WASM 导出的 mutable Global。
- iOS 下 `return_call` 会造成微信进程崩溃，因此正式构建必须禁止 tail-call。
- `eval` / `new Function` 在小程序环境不可依赖，因此需要 `-sDYNAMIC_EXECUTION=0`。
- `-Oz` 场景下必须显式使用 `-sTEXTDECODER=1`。
- MiniSTEP 已实测裁掉约 41% STEP 实体类型后，Brotli 仅从约 2.59 MiB 降至约 2.52 MiB，收益明显不足。
- 现有 `wasm-split` Gate 0 失败原因是：iOS 不把 primary 的 mutable Global 暴露到 `instance.exports`，导致 secondary 缺失 Global import。

因此当前真正的问题不是：

> “OCCT / STEP 能不能运行？”

而是：

> **“如何在微信单分包 2 MB 限制内，保留足够完整的 STEP → BRep 能力，同时保证 Android / iOS 双端离线运行。”**

---

# 2. 最新报告中需要修正的一个结论

最新技术结论中写道：

> “剩余唯一可能保住离线完整 STEP 的路线是 P3：独立轻量 STEP frontend → 中性 IR → BREP-only 内核。”

这个结论目前下得过早。

现有实验已经否定的是：

1. **标准 `wasm-split` ABI**：primary 导出 mutable Global → secondary 从 primary import；
2. **当前完整 Viewer 目标上的实体级 MiniSTEP 裁剪**：仅裁 STEP entity dispatch 不足以把单 WASM 压到 2 MB。

但这两个实验并没有否定以下三条路线：

- **P0.5：JS 创建 `WXWebAssembly.Global`，primary / secondary 共同 import**
- **P1.5：独立“STEP → BREP Converter WASM”**
- **P2.5：改写 wasm-split 的跨模块 Global ABI，使用 getter/setter 或 Memory 代替 Global export**

这三条路线在进入 P3 前必须全部得到彻底验证。

---

# 3. 全局实施原则

## 3.1 禁止提前下结论

后续团队不得使用以下逻辑直接关闭路线：

### 错误推论 A

> iOS 不导出 mutable Global  
> → iOS 完全不能跨 WASM 共享 mutable Global  
> → wasm-split 永远不可行

错误。

现有实验只证明：

> **“WASM-defined mutable Global → export → JS → secondary import” 在 iOS 微信运行时不可行。**

尚未验证：

> **“JS-created `WXWebAssembly.Global` → primary import + secondary import”**

这是不同的 ABI。

---

### 错误推论 B

> MiniSTEP 已经 2.52 MiB  
> → STEP reader 本地无论怎么做都不可能低于 2 MB

错误。

当前 2.52 MiB 是现有 Viewer 目标程序上的结果。

尚未测量：

> **一个只包含 STEP 读取 / Transfer / BREP 序列化，不包含测量、拓扑查询、tessellation、curve API、Viewer facade 的专用转换 WASM。**

其最终链接闭包可能明显不同。

---

### 错误推论 C

> wasm-split 默认 ABI 失败  
> → Binaryen 拆分思路全部失败

错误。

真正失败的是：

> **“secondary 直接 import primary 导出的 mutable Global”**

如果把这些 Global 改成：

- JS-created Global
- function getter/setter
- shared Memory slot

则 `Memory / Table / Function` 等已经由现有 Gate 0 证明在 iOS 可正常工作。

---

# 4. 后续路线优先级

建议按以下顺序实施：

| 优先级 | 路线 | 目标 |
|---|---|---|
| P0.5 | JS-created shared Global + wasm-split | 尽量保住完整 OCCT STEP |
| P1.5 | 独立 STEP → BREP Converter WASM | 不共享 OCCT 状态，按 BREP 数据交接 |
| P2.5 | wasm-split Global ABI 改写 | 绕过 iOS Global export 限制 |
| P3 | 轻量 STEP frontend → Neutral IR → BREP-only OCCT | 最后路线，不要求当前阶段做到底 |

**P0.5 / P1.5 / P2.5 必须全部获得完整 Go/No-Go 证据。**

不能因为其中某一个机制实验失败，就直接跳 P3。

---

# 5. P0.5：JS-created `WXWebAssembly.Global` 共享方案

# 5.1 背景

现有 Gate 0 已经证明：

- primary / secondary 跨分包实例化可行；
- shared Memory 可用；
- shared Table 可用；
- function import 可用；
- Android 全部通过；
- iOS 唯一失败点是 mutable Global 不存在于 primary `instance.exports`。

典型失败：

```text
primary exports:
[add, getGlobal, target, memory, table]

sharedGlobal 缺失
```

secondary 因而报：

```text
missing import global
```

这说明 iOS 微信运行时的问题是：

> **Global export 不暴露给 JS**

而不是：

> **mutable Global 语义本身不可用**

事实上内部 mutable-global 语义已经在现有 V0 探针中通过。

---

# 5.2 Gate 0.5 的核心实验

必须验证：

> **由 JS 创建一个 `WXWebAssembly.Global`，然后将同一个 Global object 同时作为 import 传给 primary 和 secondary。**

目标结构：

```text
                   JS
                   │
       WXWebAssembly.Global
                   │
        ┌──────────┴──────────┐
        ▼                     ▼
    primary.wasm         secondary.wasm
    import g             import g
```

两个模块均不定义 / 导出这个 Global。

---

# 5.3 最小 WAT 设计

## primary

```wat
(module
  (import "shared" "g" (global $g (mut i32)))

  (func (export "inc")
    global.get $g
    i32.const 1
    i32.add
    global.set $g)

  (func (export "get") (result i32)
    global.get $g)
)
```

## secondary

```wat
(module
  (import "shared" "g" (global $g (mut i32)))

  (func (export "add10")
    global.get $g
    i32.const 10
    i32.add
    global.set $g)
)
```

JS：

```js
const g = new WXWebAssembly.Global(
  { value: 'i32', mutable: true },
  7
);

const imports = {
  shared: { g }
};

const p = await WXWebAssembly.instantiate(
  'pkg-cad/g-primary.wasm',
  imports
);

const s = await WXWebAssembly.instantiate(
  'pkg-step/g-secondary.wasm',
  imports
);

p.instance.exports.inc();
s.instance.exports.add10();

const result = p.instance.exports.get();

// 必须为 18
```

---

# 5.4 Gate 0.5 验证矩阵

必须全部执行：

| 环境 | 必须验证 |
|---|---|
| DevTools | create Global / 两模块共享 / 修改可见 |
| Android 真机 | 同上 |
| iOS 真机 | **重点** |
| Worker | 必须放 Worker 环境再次验证 |
| 跨分包 | primary / secondary 位于不同 subpackage |
| `.wasm.br` | 最终还需使用 `.wasm.br` 再验证一次 |

---

# 5.5 Gate 0.5 判定

## GO

满足：

```text
iOS:
WXWebAssembly.Global 可创建
primary import 成功
secondary import 成功
两模块对同一个 Global 的修改互相可见
Worker 可用
跨分包可用
```

则继续做真实 `wasm-split` ABI externalization。

## NO-GO

只有满足以下条件才能判死：

```text
iOS 无法创建 mutable WXWebAssembly.Global
或
同一个 Global 不能被两个实例共同 import
或
真机行为不稳定 / 崩溃
```

仅仅模拟器失败 / Android 失败 / glue 不匹配，不允许直接判机制失败，必须先确认是模块 import 类型、namespace、value type 等问题。

---

# 6. P0.5 第二阶段：把 wasm-split 的 Shared Globals externalize

如果 Gate 0.5 通过，则继续：

```text
完整 OCCT STEP
      ↓
正常构建
      ↓
wasm-split
      ↓
primary.wasm
secondary.wasm
      ↓
post-link ABI rewrite
      ↓
Shared Global 改由 JS 创建
```

---

# 6.1 目标

原始：

```text
Primary:
  define global G
  export G

Secondary:
  import G from primary
```

改成：

```text
JS:
  create Global G

Primary:
  import G from shared

Secondary:
  import G from shared
```

---

# 6.2 实施要求

必须首先执行：

```bash
wasm-objdump -x primary.wasm > primary.abi.txt
wasm-objdump -x secondary.wasm > secondary.abi.txt
```

统计：

- secondary 导入了多少 mutable Global；
- 哪些是 i32 / i64 / f32 / f64；
- 哪些 Global 真正需要跨模块共享；
- 哪些可以被 Binaryen 优化掉；
- 哪些 initializer 非常量；
- 是否涉及 stack pointer / runtime global。

输出：

```text
split-shared-globals.json
```

例如：

```json
[
  {
    "name": "__stack_pointer",
    "type": "i32",
    "mutable": true,
    "initial": 33554432
  }
]
```

---

# 6.3 必须先做最小数量统计

如果跨模块 mutable Globals 只有少量：

```text
1 ~ 10 个
```

则 externalization 很值得做。

如果数量非常大：

```text
几十 / 上百
```

则需要评估改写成本，但仍不能直接放弃 P0.5，应先确认 Binaryen 新版是否可进一步减少 cross-split globals。

---

# 6.4 Binaryen 版本实验

当前 emsdk 为 5.0.3。

应保留现有工具链基线，并额外测试一个固定版本的新版 standalone Binaryen。

目的不是升级整个 emsdk，而是只测试：

```text
现有 occt.full.wasm
       ↓
新版 wasm-split
```

比较：

```text
cross globals 数量
primary raw/br
secondary raw/br
imports/exports
```

严禁直接让 CI 使用 latest。

必须固定：

```text
BINARYEN_VERSION=...
```

---

# 6.5 P0.5 完整 Go 条件

不能只以“两个 WASM 能实例化”作为 GO。

必须满足：

```text
1. Android 真机 STEP import PASS
2. iOS 真机 STEP import PASS
3. STEP Golden 与完整 Node OCCT 一致
4. BREP Golden 一致
5. primary 所在分包 < 1.85 MB
6. secondary 所在分包 < 1.85 MB
7. Worker restart PASS
8. 后台→前台 PASS
9. 连续打开多个 STEP PASS
10. 内存释放无明显持续增长
11. 完全断网后已缓存分包仍可打开 STEP
```

如果仅做到：

```text
能 instantiate
```

不得称为 P0.5 成功。

---

# 7. P1.5：独立 STEP → BREP Converter WASM

这是目前最值得单独测量的第二条路线。

---

# 7.1 与当前 STEP+BREP Viewer 的本质区别

当前构建中保留的不只是 STEP：

- STEP read
- BREP read
- tessellate
- topology query
- measurement
- curve query
- arena
- marshalling
- embind facade

因此：

```text
2.59 MiB
```

并不等价于：

> “STEP→BREP 本身一定需要 2.59 MiB”

新路线应该创建全新最小目标：

```text
STEP bytes
   ↓
STEPControl_Reader
   ↓
TransferRoots
   ↓
TopoDS_Shape
   ↓
BRepTools / BinTools write
   ↓
BREP bytes
```

然后释放整个 converter。

---

# 7.2 架构

```text
pkg-step/
    step-converter.wasm.br

STEP/STP bytes
        ↓
STEP converter
        ↓
BREP binary/text bytes
        ↓ JS / Worker
pkg-cad/
    brep-viewer.wasm.br   ← 现有 1.47 MiB
        ↓
measurement / topology / tessellation
```

两个 WASM 是完全独立运行时。

因此不依赖：

- shared mutable Global
- shared Table
- shared stack
- `TopoDS_Shape*` 跨实例
- `wasm-split`
- `dlopen`
- MAIN/SIDE

跨模块只传递：

```text
BREP byte buffer
```

这是可靠的进程 / 模块边界。

---

# 7.3 Converter 必须从零建立最小 facade

严禁直接复用当前 Viewer facade 后“关掉几个 API”。

应建立单独 target：

```text
occt-step-converter
```

仅导出：

```cpp
extern "C" {

int step_to_brep(
    const uint8_t* src,
    size_t srcLen,
    uint8_t** dst,
    size_t* dstLen);

void free_buffer(void* p);

const char* last_error();

}
```

建议避免 Embind。

优先使用简单 C ABI + HEAP view。

---

# 7.4 输入不要依赖 Emscripten FS

优先：

```text
JS ArrayBuffer
↓
malloc
↓
copy to HEAP
↓
C++ istream / memory stream
↓
STEPControl_Reader::ReadStream
```

这样可以尝试：

```text
-sFILESYSTEM=0
```

如果 OCCT 当前调用链内部仍需要 FS，再单独处理。

不要默认因为现有 Viewer 用过 FS，就认为 converter 也必须带完整 FS runtime。

---

# 7.5 输出优先测试两种 BREP 方式

分别测：

```text
A. BRepTools::Write
B. BinTools::Write
```

比较：

- converter code size
- 中间结果大小
- serialize time
- BREP-only reader 能否直接读
- 数值 Golden
- 是否损失产品需要的精确几何 / topology

如果现有 BREP-only 只支持一种格式，则可扩展一个最小 reader，再测净增量。

---

# 7.6 Converter 构建必须单独做 link map

输出：

```text
step-converter.map
```

统计：

```text
TKDESTEP
TKXSBase
TKBRep
TKGeomBase
TKGeomAlgo
TKTopAlgo
TKShHealing
ShapeFix
STEPControl
StepToTopoDS
StepToGeom
BRepTools/BinTools
RTTI
exceptions
```

目标是回答：

> 一个真正只做 STEP→BREP 的程序，到底需要多少 OCCT 代码？

而不是继续用 Viewer 体积推断。

---

# 7.7 Converter 第一阶段禁止 MiniSTEP

先构建“完整 STEP 支持的最小 converter”。

记录：

```text
raw wasm
brotli q11
subpackage final size
```

如果：

```text
< 1.85 MB
```

直接进入真机。

如果：

```text
1.85 ~ 2.10 MB
```

这条路线极有价值，应进入 converter-specific pruning。

如果：

```text
明显 > 2.2 ~ 2.3 MB
```

再评估是否值得继续。

---

# 7.8 Converter-specific MiniSTEP

如果 converter 已经靠近 2 MB，再把现有 MiniSTEP 脚本应用到 converter。

这一点与当前实验不同：

当前是：

```text
2.59 → 2.52
```

差距仍约 0.5 MiB。

如果 converter 是：

```text
2.05 → ?
```

则同样的几十 / 一两百 KB 优化就有可能决定成败。

因此 MiniSTEP 不能因为当前收益小就永久判死，而应该重新定位为：

> **接近包体限制时的最后优化工具**

而不是主解决方案。

---

# 7.9 Converter 必须做真实 STEP 真机验证

如果最终 converter < 2 MB：

必须在 Android / iOS 真机上真正运行：

```text
STEP bytes
↓
converter
↓
BREP bytes
↓
BREP-only wasm
↓
measure/tessellate
```

这样才能首次真正证明：

> **STEP 路径在 Android / iOS 真机可运行**

当前项目还没有任何 STEP 真机运行证据，因为完整 STEP 构建一直无法上传。

---

# 7.10 P1.5 Go 条件

必须同时满足：

```text
1. converter 分包 < 1.85 MB
2. brep viewer 分包维持当前约 1.62 MB
3. STEP 真机 Android PASS
4. STEP 真机 iOS PASS
5. STEP→BREP→Viewer Golden PASS
6. 不支持/损坏 STEP 能正确报错
7. 大文件无崩溃
8. converter worker 可销毁重建
9. 完全断网状态可运行
10. 重复打开文件内存不持续泄漏
```

如果 converter 只有：

```text
1.95 ~ 2.00 MB
```

只能算：

> 技术可行

不能直接作为生产 GO。

仍应留出至少约 10% 工程余量。

---

# 8. P2.5：改写 wasm-split Shared Global ABI

如果 P0.5 的 JS-created Global 不可行，仍然不能立刻把 split 路线永久关闭。

因为当前 Gate 0 已经证明：

- Memory 可共享
- Table 可共享
- Function import 可用

真正坏掉的只有：

```text
mutable Global export
```

因此可以把 Global 跨模块访问转换成其他 ABI。

---

# 8.1 路线 A：Global Getter / Setter

原始 secondary：

```wat
global.get $g
global.set $g
```

改成：

```wat
call $get_g
call $set_g
```

primary 保留内部 Global：

```wat
(global $g (mut i32) ...)
```

并导出：

```text
get_g()
set_g(v)
```

secondary import：

```text
get_g
set_g
```

这样 iOS 只需要 function import / export。

这类能力在 Gate 0 已证明可工作。

---

# 8.2 优先统计访问频率

必须先分析 secondary 中每个 shared Global：

```text
读取次数
写入次数
热点函数
```

如果只是：

```text
初始化 / runtime 少量访问
```

getter/setter 成本基本可以接受。

如果某些 Global 在 tight loop 中被高频读取：

```text
每个 edge / face / geometry operation 多次
```

则 function bridge 可能影响性能，需要转 Memory slot。

---

# 8.3 路线 B：Global → shared Memory

把共享 runtime state 放入 Memory：

```text
shared memory:
  offset +0  → global A
  offset +4  → global B
  offset +8  → ...
```

primary / secondary 都使用：

```text
i32.load
i32.store
```

代替：

```text
global.get
global.set
```

这种方式理论上性能更稳定。

但实现复杂度高于 getter/setter。

---

# 8.4 先做微型 post-link transformer

禁止直接修改 Emscripten / Binaryen 大量源码。

先用：

- Binaryen C++ API
- wasm-tools
- WABT / custom transformer

做一个只针对 1 个 mutable Global 的最小实验。

流程：

```text
primary + secondary
↓
找到 secondary import global
↓
rewrite
↓
getter/setter 或 memory slot
↓
iOS Worker
```

通过后再扩展到真实 wasm-split 产物。

---

# 8.5 P2.5 的停止条件

只有以下情况可以判 NO-GO：

```text
真实 OCCT split 中 shared globals 数量过大
且
getter/setter 性能不可接受
且
Global→Memory 改写复杂度 / 稳定性不可接受
且
无法保证工具链升级后的可维护性
```

仅仅“需要写 post-link tool”不能作为停止理由。

因为与 P3 的 STEP translator 重写相比，这仍然是明显更小的工程。

---

# 9. P3：轻量 STEP frontend → Neutral IR → BREP-only OCCT

P3 仍然应该保留。

但本文明确要求：

> **在 P0.5 / P1.5 / P2.5 完成彻底验证之前，不允许将 P3 升格为正式主线。**

原因：

P3 最难的不是 Part21 parser。

真正困难的是：

```text
STEP entity graph
↓
curve/surface
↓
BSpline / NURBS
↓
trim / pcurve
↓
orientation
↓
tolerance
↓
shell / solid
↓
TopoDS
```

如果自己完成这一层，实际上是在重新实现相当大一部分 STEP→BRep translator。

---

# 9.1 P3 可以做轻量 spike

P3 当前阶段只建议：

```text
解析一个受限实体集
↓
输出 Neutral IR
↓
由 BREP-only OCCT 构造简单 shape
```

例如仅覆盖：

```text
point
direction
line
circle
plane
cylinder
vertex
edge
loop
face
shell
solid
unit/context
```

验证架构可行。

不要求现在扩展到完整业务 STEP。

---

# 9.2 不得直接把实验性 STEP 库用于生产

如 `step-io` 等项目可以用于：

- parser 研究
- schema / entity model 研究
- WASM size 对比
- IR 设计

但在没有真实 Corpus / AP203 / AP214 / AP242 / NURBS / pcurve / tolerance / assembly 覆盖证据之前，不得替换 OCCT 生产 importer。

---

# 10. 统一测试基线

无论 P0.5 / P1.5 / P2.5 哪条路线，都必须共用一套 Golden。

---

# 10.1 Golden Reference

使用桌面 / Node 完整 OCCT：

```text
full OCCT STEPControl_Reader
```

输出：

```json
{
  "solids": 0,
  "shells": 0,
  "faces": 0,
  "wires": 0,
  "edges": 0,
  "vertices": 0,
  "volume": 0,
  "area": 0,
  "linearLength": 0,
  "bbox": [],
  "triangleCount": 0
}
```

---

# 10.2 增加 Topology Fingerprint

只比较体积 / 面积不够。

应增加排序无关的 topology fingerprint。

Face：

```text
surfaceType
area
bbox
orientation
```

Edge：

```text
curveType
length
endpoints
orientation
```

排序后：

```text
SHA-256
```

最终：

```text
geometryFingerprint
topologyFingerprint
```

---

# 10.3 STEP Corpus

必须建立真实业务 Corpus。

至少包括：

```text
SolidWorks
Inventor
CATIA
NX
Creo
Fusion 360
FreeCAD
Onshape
实际客户文件
```

同时覆盖：

```text
AP203
AP214
AP242

单零件
多 Body
装配
NURBS
trimmed surface
periodic surface
pcurve
孔
圆角
倒角
复杂 transformation
不同单位
不同 tolerance
坏文件
截断文件
未知实体
```

---

# 11. 真机测试要求

任何路线在没有完成 Android + iOS 真机 STEP 测试之前，都不能称为成功。

当前 BREP-only 真机通过不能替代 STEP 真机验证。

---

# 11.1 iOS 专项

重点检查：

```text
无 return_call
无 wasm-exceptions
无标准 WebAssembly 全局依赖
无未处理 BigInt/i64 JS 边界
无 TextDecoder 假设
```

---

# 11.2 Android 专项

即使 Android 当前兼容性较好，也必须完整跑：

```text
STEP
BREP
Worker
Cross-package
Offline
Repeated parse
Large file
```

避免项目最终变成：

> “只在模拟器和 iOS 修问题，Android 没做完整回归”

---

# 12. 离线能力定义

产品的“离线”应定义为：

> 用户已经安装小程序并至少完成一次 CAD / STEP 相关分包下载后，后续没有业务网络连接时仍能打开 STEP/STP。

必须实现：

```text
Offline CAD Ready = true / false
```

只有以下分包均已缓存：

```text
pkg-workers
pkg-cad
pkg-step
其他运行必需包
```

才标记 Ready。

不要向用户承诺：

> 从未启动过小程序的设备在完全无网络环境首次使用 CAD

这不是 CAD 技术能保证的。

---

# 13. 分包体积标准

微信硬限制：

```text
2048 KiB
```

但生产 Soft Limit 建议：

```text
≤ 1.80 ~ 1.85 MB
```

原因：

- glue 变化
- 微信 package accounting
- 工具链升级
- 后续 bug fix
- OCCT 升级
- feature creep

若：

```text
1.95 ~ 2.00 MB
```

只能判：

> 技术可行，产品不可接受

---

# 14. 构建要求

正式构建必须固化到脚本 / CI。

不得依赖 README 手工命令。

建议：

```text
build-full-step.sh
build-brep-only.sh
build-step-converter.sh
build-split.sh
analyze-size.sh
run-golden.sh
```

关键 flags 必须显式：

```text
-sDYNAMIC_EXECUTION=0
-sTEXTDECODER=1
无 -mtail-call
```

`-Os / -Oz` 继续使用实际产物 A/B 选择。

LTO 可继续测试，但不能把 LTO 当主要解决方案。

---

# 15. 必须保存的实验产物

每条路线必须保留：

```text
raw wasm
wasm.br
JS glue
link map
wasm-objdump imports/exports
Binaryen version
emsdk version
OCCT commit
compiler/link flags
subpackage analyzer result
Android log
iOS log
Golden result
memory/stability result
```

建议目录：

```text
mvp-next/
  p05-js-global/
  p15-step-converter/
  p25-global-rewrite/
  p3-step-frontend/
  logs/
  size/
  golden/
  corpus/
```

---

# 16. 推荐的严格执行顺序

## Step 1 — P0.5 Gate 0.5

只验证：

```text
JS-created mutable Global
↓
primary + secondary common import
↓
iOS Worker
```

预计成本非常低，但信息价值最高。

---

## Step 2 — P0.5 Real wasm-split

若 Gate 0.5 PASS：

```text
OCCT full STEP
↓
wasm-split
↓
shared Global externalize
↓
Android/iOS
↓
size
↓
Golden
```

必须做到真实 STEP。

---

## Step 3 — P1.5 Converter-only

不论 P0.5 最终成功与否，都建议实际构建一次 converter。

因为它会给出一个非常重要的新数据：

> **STEP→BRep 最小 OCCT 闭包到底多大。**

该数据对所有后续决策都有价值。

---

## Step 4 — P2.5 Global rewrite

如果 P0.5 失败：

```text
getter/setter
↓
若性能不好
↓
Global→Memory
```

先微型，再真实 OCCT。

---

## Step 5 — 再决定是否投入 P3

只有当：

```text
P0.5 NO-GO
P1.5 NO-GO
P2.5 NO-GO
```

且每个 NO-GO 都有完整证据链，才正式将 P3 升级为主线。

---

# 17. 各路线的 Exit Criteria

# P0.5

必须提交：

```text
Gate0.5 Android PASS/FAIL
Gate0.5 iOS PASS/FAIL
真实 OCCT split
真实 STEP 真机
两个分包最终 size
Golden
稳定性
离线
```

缺一不可。

---

# P1.5

必须提交：

```text
converter full STEP size
converter link map
Android STEP→BREP PASS/FAIL
iOS STEP→BREP PASS/FAIL
BREP viewer consume PASS/FAIL
Golden
稳定性
离线
```

不能只给：

```text
converter wasm 大小
```

---

# P2.5

必须提交：

```text
shared globals 数量
访问频率
getter/setter microbenchmark
真实 OCCT rewrite
Android
iOS
STEP Golden
size
维护成本评估
```

---

# 18. 明确禁止重复投入的路线

以下路线已经有足够证据，不建议继续：

## MAIN_MODULE / SIDE_MODULE

原因：

```text
DYNAMIC_EXECUTION=0
```

与 Emscripten runtime dynamic loader 需求冲突。

除非准备自己维护动态 linker / relocation loader，否则停止投入。

---

## 普通 wasm byte 分片

微信不支持：

```text
WXWebAssembly.instantiate(ArrayBuffer)
```

停止投入。

---

## 仅靠 Brotli / wasm-opt / 随机裁 facade

现有数据已经表明：

```text
2.59 MiB
```

不是靠几十 KB 的常规 size tweak 能稳定解决。

这类优化只能作为辅助。

---

## 继续大规模随机删 STEP entity

当前实验已经证明：

```text
裁掉 41% entity
↓
仅减少约 0.07 MiB Brotli
```

不能继续以此作为主路线。

但如果 P1.5 converter 已经接近 2 MB，则可作为最后优化重新使用。

---

# 19. 最终技术判断

目前还没有充分证据说明：

> “微信小程序离线完整 STEP 已经不可行。”

目前只能确认：

```text
标准 wasm-split ABI 不适配 iOS
当前 Viewer 目标上的 entity-level MiniSTEP 不够
```

但仍存在三条没有被充分验证的工程路径：

```text
P0.5  JS-created shared Global
P1.5  STEP→BREP Converter-only WASM
P2.5  wasm-split Global ABI rewrite
```

这三条都保留完整 OCCT STEP translator 的可能性。

从风险 / 成本 / 保真度综合排序：

```text
P0.5
  ↓
P1.5
  ↓
P2.5
  ↓
P3
```

当前团队最容易走偏的方式，是看到 Gate 0 和 MiniSTEP 两个失败后，立即进入“重新做 STEP frontend”。

这是不建议的。

应该先把现有 OCCT 体系中仍可能成立的三个拆分 / 边界方案彻底验证完。

---

# 20. 对实施团队的最终指令

请严格遵守：

> **除 P3 以外，不允许“做一个小 Demo 失败”就结束路线。**

P0.5 / P1.5 / P2.5 的最终结论必须建立在：

```text
机制验证
+
真实 OCCT
+
真实 STEP
+
Android
+
iOS
+
最终微信分包
+
Golden
+
离线
+
稳定性
```

这整条证据链之上。

只有完成以上闭环，才能写：

```text
GO
```

或：

```text
NO-GO
```

其中任何一项缺失，只能写：

```text
INCOMPLETE
```

不能写“不可行”。

---

# 21. 推荐交付格式

每条路线最终都必须形成：

```text
XX验证报告.md
```

统一模板：

```markdown
# 路线名称

## 1. 目标
## 2. 假设
## 3. 测试环境
## 4. 构建参数
## 5. 微型机制实验
## 6. 真实 OCCT 集成
## 7. WASM / Brotli / 分包体积
## 8. Android 真机
## 9. iOS 真机
## 10. STEP Golden
## 11. 内存 / 稳定性
## 12. 离线验证
## 13. 已知问题
## 14. GO / NO-GO / INCOMPLETE
## 15. 原始日志与产物位置
```

这样可以避免不同团队使用不同口径做判断。

---

# 22. 最终建议

下一步第一件事：

```text
Gate 0.5
```

即验证：

> **JS 创建 `WXWebAssembly.Global`，同一个 Global 同时 import 给两个 WASM，在 iOS Worker 中是否真正共享。**

这是成本最低、潜在收益最大的一步。

同时并行启动：

```text
STEP→BREP converter-only target
```

但只做最小构建和体积测量，不要先做大规模优化。

如果其中任何一条成功，都有机会继续使用成熟 OCCT STEP translator，而避免进入 P3 的高成本 STEP→BRep 重实现。

只有在：

```text
P0.5 / P1.5 / P2.5
```

全部经过本文要求的完整验证后均失败，才建议正式立项 P3。

