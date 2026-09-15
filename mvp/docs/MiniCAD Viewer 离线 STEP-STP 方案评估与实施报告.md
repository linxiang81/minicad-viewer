# MiniCAD Viewer 离线 STEP/STP 方案评估与实施报告

## 0. 执行结论

本项目现在应当把目标明确为：

> **微信小程序安装并完成必要代码分包下载后，在无网络条件下，能够直接打开本地 STEP/STP 文件，并在本地完成 STEP → OCCT B-Rep → 测量/拓扑查询/网格化全过程。**

服务端 STEP→BREP 不再属于产品方案，只能保留为开发期 Golden Reference、兼容性对照和测试工具。

基于当前 POC 和进一步研究，推荐路线调整为：

| 优先级 | 方案 | 建议 |
|---|---|---|
| **P0** | **完整 OCCT STEP 构建 + `wasm-split` 后链接拆分** | **第一优先实施** |
| **P1** | **P0 + STEP 实体 Dispatch 裁剪** | P0 体积余量不足时组合使用，最终生产方案很可能是这一形态 |
| **P2** | **纯 MiniSTEP：裁剪 OCCT STEP Protocol / ReadWriteModule** | 如果 wasm-split 在微信/iOS 上失败，则转为主线 |
| P3 | 独立轻量 STEP frontend → 中间 IR → BREP-only OCCT | 技术储备，不应首先实施 |
| P4 | Emscripten `MAIN_MODULE/SIDE_MODULE` | **不建议继续投入** |
| P5 | 服务端转换、web-view、在线下载 wasm | 与离线要求冲突，排除 |

最重要的新判断是：

> **当前 POC 中“拆成两个独立 WASM 不可行”这个结论仍然成立；但不能由此推导出 `wasm-split` 不可行。**
>
> 两者是完全不同的架构。

`wasm-split` 是对**已经完整链接好的同一个 OCCT 程序进行后链接拆分**。Primary 与 Secondary 通过 WebAssembly imports/exports 共享 Memory、Table、Globals 和函数，因此不需要在两个独立 OCCT 实例之间传递 `TopoDS_Shape`。Emscripten 官方明确把它作为区别于动态链接的模块拆分机制，并支持提前实例化 secondary。

---

# 1. 当前已经被 POC 证明的事实

以下结论不要在下一阶段重复争论，应直接作为设计输入。

### 1.1 OCCT 本身可以在微信小程序 WASM 环境运行

当前 POC 已经验证：

- BREP 解析；
- 精确几何测量；
- 拓扑遍历；
- Tessellation；
- Worker；
- Android 真机；
- iOS 真机。

裁剪版本与 Node Golden 的数值结果逐位一致。

因此现在的问题已经不是：

> “OCCT 能否运行？”

而是：

> “如何将完整 STEP 能力切成微信允许交付的代码包形态？”

---

## 1.2 当前真正的瓶颈已经定位到 STEP 读取链

实测：

| 构建 | Raw WASM | Brotli q11 | 实际 pkg-cad |
|---|---:|---:|---:|
| STEP + BREP | 11.75 MB | **2,717,109 B / 2.59 MB** | **2771 KB，上传失败** |
| BREP-only | 5.03 MB | **1,542,613 B / 1.47 MB** | **1662 KB，通过** |

删除 `importStep`、TKDESTEP 和 TKXSBase 后 Raw WASM 下降约 7.04 MB，即约 57%。

实际上传错误是：

`subpackage /pkg-cad/ source size 2771KB exceed max limit 2048KB`

微信目前仍实行单主包/单分包约 2 MB 限制；分包只改变加载单元，并没有取消单包限制。

---

## 1.3 继续普通 DCE 已经很难解决问题

报告已经做过：

- facade 从 205 方法裁到 48；
- XCAF 全部删除；
- 大量 TK* 库排除；
- `-Os`；
- `--gc-sections`；
- function/data sections；
- wasm-opt；
- Brotli q11。

仍停在 2.59 MB。

根因是 TKDESTEP 中大量 STEP 实体 reader 通过 Protocol/Dispatch 保持可达。

OCCT 自身的设计也验证了这一点：`RWStepAP214_ReadWriteModule` 通过 `CaseStep()` 将 STEP 类型映射成 case number，再由 `ReadStep()` 根据 case number 调用具体实体 reader。

这意味着：

> 只要巨大的 Dispatch/Protocol 仍引用这些 `RWStep*` 类，链接器就没有理由认为它们是 Dead Code。

这也是后面 MiniSTEP 裁剪方案真正应该切入的位置。

---

# 2. 离线条件对架构的影响

产品运行链路必须是：

```text
本地 STEP/STP
      ↓
微信小程序
      ↓
本地 WASM STEP Reader
      ↓
TopoDS_Shape
      ↓
测量 / 拓扑 / Tessellation
      ↓
渲染
```

运行时不得出现：

```text
上传 STEP
↓
服务器 OCCT
↓
下载 BREP
```

也不得依赖：

```text
CDN 下载 wasm
↓
ArrayBuffer
↓
动态 instantiate
```

因为当前 POC 已经实测：

`WXWebAssembly.instantiate()` 接受的是**包内 WASM 路径**，而不是任意 ArrayBuffer；运行时把若干 `.part` 拼成 WASM 字节后再实例化的方式不可行。

需要强调一点：

### “离线”在微信小程序上的现实定义

小程序自身和分包本来就需要微信完成分发。因此这里的离线能力实际应定义为：

> **MiniCAD 所需主包、CAD 分包和 STEP 分包已经被微信客户端下载并缓存以后，不再需要任何业务网络连接。**

如果要求：

> 一台从未打开过 MiniCAD、相关分包从未下载过的手机，在完全没有网络的情况下第一次使用；

那么不是 CAD 技术问题，而是微信小程序本身的分发模型就无法保证。

产品上建议增加一个：

**“离线 CAD 功能已就绪”**

状态。

第一次具备网络时预加载 CAD/STEP 分包；只有全部成功后才标记 Offline Ready。

---

# 3. P0 主方案：`wasm-split` 拆分完整 OCCT STEP 程序

## 3.1 这是当前最值得先验证的方案

当前完整 STEP+BREP：

```text
2.59 MB Brotli
```

BREP-only：

```text
1.47 MB Brotli
```

说明 STEP 引入的压缩增量大约：

```text
2.717 MB - 1.543 MB
≈ 1.17 MB
```

这实际上是一个非常适合“代码分裂”的尺寸分布。

理论上的理想状态大约是：

```text
pkg-cad
    primary wasm
    ≈ BREP 核心 + 公共代码

pkg-step
    secondary wasm
    ≈ STEP reader / transfer 路径
```

而不是继续强行把：

```text
2.59 MB
```

压进一个：

```text
2.00 MB
```

的文件中。

---

# 4. `wasm-split` 与报告已经否定方案的区别

报告否定的是这种结构：

```text
step.wasm
├── STEP Reader
├── OCCT Core A
├── Memory A
└── TopoDS_Shape A

brep.wasm
├── BREP / Tessellation
├── OCCT Core B
├── Memory B
└── Shape Arena B
```

这种情况下：

```text
TopoDS_Shape*
```

只是指向 Memory A 中 C++ 对象的地址。

把这个地址交给 B：

```text
0x123456
```

毫无意义。

报告因此判断：

> 独立 WASM 不能直接传递 `TopoDS_Shape`

这是完全正确的。

---

## 4.1 `wasm-split` 的模型不同

正确模型是：

```text
             完整 OCCT + STEP
                    │
                    │ 正常链接 / DCE / LTO
                    ▼
             occt.full.wasm
                    │
               wasm-split
             ┌──────┴───────┐
             ▼              ▼
       primary.wasm    deferred.wasm
             │              │
             └──────┬───────┘
                    │
        Shared logical program state
       Memory / Table / Globals / funcs
```

Primary 保留原程序入口。

Secondary 导入 Primary 提供的程序状态和函数。

Emscripten 官方明确说明，`wasm-split` 会让 primary 保持原模块的 imports/exports，并通过 placeholder 和 secondary 连接；拆出的模块需要共享 mutable globals。

因此：

```cpp
TopoDS_Shape shape;
```

仍然属于**同一逻辑程序状态**。

不存在：

```text
TopoDS_Shape → JS 序列化 → 第二套 OCCT
```

这个问题。

---

# 5. 为什么它特别适合微信环境

微信限制的是：

> 单个包中的单个 WASM 资源不能让所在分包超过 2 MB。

它没有要求：

> 整个小程序只能存在一个 WASM instance。

事实上现有 POC 已经证明：

- Worker 可以使用 WXWebAssembly；
- Worker 可以实例化其他分包中的 WASM；
- `pkg-workers` + `pkg-cad/xxx.wasm.br` 已经 Android/iOS 真机通过。

所以目标完全可以变成：

```text
pkg-workers/
    cad-worker.js

pkg-cad/
    occt.primary.wasm.br

pkg-step/
    occt.deferred.wasm.br
```

每个包：

```text
< 2 MB
```

即可。

---

# 6. 为什么不应该使用 MAIN_MODULE / SIDE_MODULE

这次建议把它正式从候选主线中删除。

当前 POC 已经证明微信环境必须使用：

```text
-sDYNAMIC_EXECUTION=0
```

因为小程序禁止 `eval()` / `new Function()`；否则 Embind 初始化都会失败。

而 Emscripten 当前官方文档明确说明：

当：

```text
DYNAMIC_EXECUTION=0
```

时：

```text
RELOCATABLE 不可用
loadDynamicLibrary 不可用
dlopen 不可用
```

原因之一正是 Dynamic Library loader 需要动态执行 JS。

而：

```text
MAIN_MODULE / SIDE_MODULE
```

属于 Emscripten 的 runtime dynamic linking 体系。

所以当前环境存在非常直接的冲突：

```text
微信
  ↓
禁止 eval/new Function
  ↓
DYNAMIC_EXECUTION=0
  ↓
Emscripten 标准 dynamic loader 不可用
```

除非团队准备自己实现一个 WASM relocation/dynamic loader，否则不值得继续投入。

而 `wasm-split` 不依赖这套 `dlopen` 机制。

---

# 7. P0 实施步骤

## Phase A：先做 100 行级别的微信能力验证

**不要第一步就修改 OCCT。**

先制作两个极小 WASM。

### module A

导出：

```text
Memory
Table
mutable Global
add()
writeMemory()
```

### module B

从 A 导入：

```text
Memory
Table
Global
add()
```

然后 B：

```text
修改 shared memory
修改 mutable global
调用 A.add()
```

包结构：

```text
pkg-cad/test-primary.wasm
pkg-step/test-secondary.wasm
pkg-workers/test-worker.js
```

Worker 中：

```text
instantiate A
↓
取得 A.exports
↓
以 imports 形式 instantiate B
↓
执行 B
↓
检查 A 中 Memory / Global 是否同步变化
```

必须测试：

```text
DevTools
Android
iOS
```

### Gate A

以下全部通过才能继续：

```text
✓ Memory import/export
✓ Table import/export
✓ mutable Global import/export
✓ WASM→WASM function import
✓ Worker 中运行
✓ 跨分包路径
✓ iOS 不崩溃
```

当前 POC 已分别验证了“mutable globals”和“跨包 WASM”，但**还没有验证两个 WASM 组合成同一状态空间**。

这是下一阶段最重要的第一个实验。

---

# 8. Phase B：制作最小 `wasm-split` Demo

不要上 OCCT。

创建一个普通 C/C++ WASM：

```cpp
int primaryFunction();

int deferredFunction()
{
    // 操作全局变量
    // 操作 heap
    // 调 primary function
}
```

使用：

```bash
-sSPLIT_MODULE
```

Emscripten 官方推荐流程是：

```bash
emcc app.cpp \
  -sSPLIT_MODULE \
  -sEXPORTED_FUNCTIONS=_malloc,_free,... \
  -o app.js
```

运行 instrumented build 收集 profile，然后：

```bash
wasm-split \
  --enable-mutable-globals \
  --export-prefix=% \
  app.wasm.orig \
  -o1 app.wasm \
  -o2 app.deferred.wasm \
  --profile=profile.data
```

这是 Emscripten 官方当前给出的标准流程。

首先在 Node/browser 验证。

随后把两个 WASM 放进两个微信分包。

---

# 9. 微信上不要使用默认 lazy loading

这是一个非常关键的实施要求。

Emscripten 默认设计倾向：

```text
调用 secondary function
↓
placeholder
↓
同步加载 secondary
↓
继续执行
```

但是微信：

```text
WXWebAssembly.instantiate(path,...)
```

是异步式接口。

Emscripten 官方也明确说明，在 Web 主线程上 secondary 同时做到“lazy + async”存在困难，并推荐 Worker 或提前加载。官方还明确给出了 **eager instantiation** 模式，secondary 的 imports 应来自：

```js
{
  primary: wasmExports
}
```



因此本项目不要实现：

```text
第一次调用 STEP
↓
此时才加载 STEP WASM
```

而应实现：

```text
用户进入 CAD 功能
↓
确认 pkg-cad 已加载
↓
确认 pkg-step 已加载
↓
启动 Worker
↓
instantiate primary
↓
instantiate secondary
↓
二者全部 READY
↓
才允许 importStep()
```

也就是说：

> **代码拆分，但运行时不 lazy。**

这样也更加符合“离线 CAD ready”的产品模型。

---

# 10. Phase C：对现有完整 OCCT 构建执行 split

不要从 BREP-only 构建开始。

应该从现在已经存在的：

```text
STEP + BREP 完整裁剪版
2.59 MB br
```

开始。

保持已经真机验证的关键编译条件：

```text
-sDYNAMIC_EXECUTION=0
-sTEXTDECODER=1
禁止 -mtail-call
不产生 return_call
```

报告已经实测：

- 微信真机没有可靠 `TextDecoder` 全局；
- `-sTEXTDECODER=1` 可以修复；
- iOS 遇到 `return_call` 会直接造成整个微信进程崩溃。

第一版不要同时升级 OCCT、emsdk、异常模型等。

原则是：

> **一次只引入一个变量：wasm-split。**

否则出现问题以后无法确定到底是 toolchain 变化还是 splitting 导致。

---

# 11. Profile 应如何生成

这是 P0 成败的关键。

`wasm-split` 默认根据运行 profile：

```text
运行过的 function
→ primary

没有运行的 function
→ secondary
```

因此我们应该故意制作一个“BREP 核心 workload”。

Profile 阶段执行：

```text
WASM 初始化
Embind 注册
BREP import
BBox
体积
面积
长度
TopExp 遍历
Curve 查询
Tessellation
Arena 分配/释放
Exception path
销毁 Shape
```

**不要执行 STEP import。**

结果理想情况下：

```text
Primary
≈ BREP 核心

Secondary
≈ STEP reader + STEP transfer
```

这正好与我们的业务模块边界一致。

由于当前 BREP-only 已经是约 1.47 MB Brotli，而完整 STEP 增量约 1.17 MB，因此从尺寸结构上看值得高度期待。

但是必须强调：

> **1.47 MB / 1.17 MB 只是帮助判断可行性的估算，不等于 wasm-split 最终结果。**

原因包括：

- Primary 仍需要 split plumbing；
- imports/exports 增加；
- RTTI/data/global 不一定按照库边界移动；
- 具体 Binaryen 版本的 data/global splitting 能力不同。

因此最终只看实际 `.wasm.br` 和微信 package analyzer。

---

# 12. Package 预算不要以 2.00 MB 为目标

建议 CI 设置两个阈值：

```text
Hard limit:
< 2048 KB

Engineering soft limit:
< 1800~1850 KB
```

不要接受：

```text
1992 KB
```

这种方案。

因为：

- glue 会变化；
- 微信统计口径与单纯文件字节数略有区别；
- OCCT 后续版本会增长；
- 以后功能还可能增加。

现有 BREP-only：

```text
wasm.br = 1.47 MB
subpackage = 1.62 MB
```

已经说明还有明显 packaging overhead。

所以真正 Gate 应该看：

```text
微信开发者工具最终分包大小
```

而不仅仅是：

```text
brotli file size
```

---

# 13. 推荐最终目录结构

```text
miniprogram/
│
├── app.js
├── app.json
│
├── pages/
│
├── pkg-cad/
│   ├── cad-page.js
│   ├── occt-primary.wasm.br
│   └── occt-glue.js
│
├── pkg-step/
│   └── occt-deferred.wasm.br
│
└── pkg-workers/
    └── cad-worker.js
```

不要：

```text
pkg-workers/
    xxx.wasm
```

沿用当前 POC 已经验证成功的：

```text
Worker JS
+
跨分包 WASM
```

结构即可。

---

# 14. Worker 初始化建议

逻辑结构：

```js
async function initCadRuntime() {
    // 1. primary
    const primaryResult =
        await WXWebAssembly.instantiate(
            'pkg-cad/occt-primary.wasm.br',
            primaryImports
        );

    const primary = primaryResult.instance;

    // 2. deferred
    const deferredResult =
        await WXWebAssembly.instantiate(
            'pkg-step/occt-deferred.wasm.br',
            {
                primary: primary.exports
            }
        );

    // 3. 完成 wasm-split 所需 wiring
    // 具体按照当前 emsdk/Binaryen 生成的 import/export namespace
    // 不允许硬编码猜测。

    return {
        primary,
        deferred: deferredResult.instance
    };
}
```

这段只能作为结构示意。

正式实现前必须执行：

```bash
wasm-objdump -x occt-primary.wasm
wasm-objdump -x occt-deferred.wasm
```

把：

```text
Imports
Exports
Memory
Table
Globals
```

全部落盘。

实施团队必须依据实际生成模块构建 import object，不能根据本文猜函数名。

---

# 15. 特别检查 Memory / Table / Global

split 后至少自动检查：

```text
Primary exports:
  memory?
  table?
  mutable globals?
  shared functions?

Secondary imports:
  memory?
  table?
  globals?
  functions?
```

生成：

```text
split-abi.json
```

例如：

```json
{
  "primaryExports": [],
  "secondaryImports": [],
  "memory": {},
  "table": {},
  "globals": []
}
```

并放进 CI。

每次升级 Emscripten/Binaryen 后比较 ABI diff。

这样可以避免：

> 工具链升级后 split ABI 悄悄变化，而微信 glue 没同步修改。

---

# 16. 如果两个模块仍然有一个超过 2 MB

不要立即放弃。

当前 Binaryen 已经提供 `wasm-split --multi-split`，并且最近版本还持续增强 multi-split、placeholder、symbol map 等能力。

理论上可以进一步变成：

```text
Primary
    ↓
STEP Parse
    ↓
STEP Transfer
```

或者：

```text
primary.wasm
step-a.wasm
step-b.wasm
```

但建议顺序必须是：

```text
2-module POC
    ↓
通过
    ↓
尺寸仍不足
    ↓
才考虑 multi-split
```

不要第一版直接做 3～4 个模块。

另外，项目目前 emsdk 是 **5.0.3**。

当前 Binaryen 最新版的 `multi-split` 能力不一定与 emsdk 5.0.3 自带版本完全一致。

因此：

1. 第一阶段优先使用当前 emsdk 所带 `wasm-split`；
2. 记录：
   ```bash
   wasm-split --version
   wasm-split --help
   ```
3. 如果需要新版 multi-split，再单独固定一个 Binaryen 版本；
4. 不要让 CI 永远自动追 latest。

---

# 17. P1：如果 P0 余量不够，加入“STEP Dispatch 裁剪”

这是我认为最终生产版本很可能采用的结构：

```text
MiniSTEP OCCT
       +
wasm-split
```

而不是在两条路线中二选一。

例如：

```text
完整 OCCT STEP
2.59 MB
↓
去掉业务永远不用的 STEP entity readers
2.x MB
↓
wasm-split
↓
Primary ~1.x MB
Secondary ~0.x MB
```

这样 package margin 会舒服很多。

---

# 18. MiniSTEP 不应该“重写 STEPControl_Reader”

这是很重要的工程方向。

不推荐团队从零实现：

```text
STEP parser
STEP graph
STEP transfer
STEP geometry conversion
STEP topology conversion
```

那几乎是在重新开发一套 STEP importer。

优先方案应该是：

> **仍然使用 OCCT STEPControl_Reader / STEPControl_ActorRead / StepToGeom / StepToTopoDS，只缩小它能够认识的实体集合。**

这样 STEP→TopoDS 的成熟逻辑继续使用 OCCT。

---

# 19. 真正应该裁哪里

核心切入点是：

```text
StepAP214_Protocol
RWStepAP214_ReadWriteModule
RWStepAP214_GeneralModule
```

OCCT 的 `RWStepAP214_ReadWriteModule` 本来就是：

```text
STEP entity name
↓
CaseStep()
↓
case number
↓
ReadStep()
↓
具体 RWStep... reader
```

官方 API 文档也明确描述了这个映射关系。

而整个 RWStepAP214 package 中确实存在大量独立实体 reader。

所以真正有效的裁剪不是：

```cpp
if (type == unused)
    return;
```

因为这样对应函数可能仍然被链接。

而应该做到：

```cpp
// 完全没有这个 case
// 完全没有对 RWUnusedEntity 的引用
```

从而让：

```text
RWUnusedEntity.o
StepUnusedEntity.o
相关 translator
```

真正进入 DCE。

---

# 20. 推荐实现“Entity Manifest Generator”

不要手工修改几百个 case。

建立：

```text
step-entities.yaml
```

例如：

```yaml
geometry:
  - CARTESIAN_POINT
  - DIRECTION
  - VECTOR
  - LINE
  - CIRCLE
  - ELLIPSE
  - B_SPLINE_CURVE_WITH_KNOTS
  - RATIONAL_B_SPLINE_CURVE
  - PLANE
  - CYLINDRICAL_SURFACE
  - CONICAL_SURFACE
  - SPHERICAL_SURFACE
  - TOROIDAL_SURFACE
  - B_SPLINE_SURFACE_WITH_KNOTS
  - RATIONAL_B_SPLINE_SURFACE

topology:
  - VERTEX_POINT
  - EDGE_CURVE
  - ORIENTED_EDGE
  - EDGE_LOOP
  - FACE_BOUND
  - FACE_OUTER_BOUND
  - ADVANCED_FACE
  - CLOSED_SHELL
  - OPEN_SHELL
  - MANIFOLD_SOLID_BREP
  - BREP_WITH_VOIDS

representation:
  ...

product:
  ...

assembly:
  ...
```

这里只是格式示例，不是最终白名单。

然后 generator 根据 Manifest 生成：

```text
MiniStepAP214_Protocol.cxx
MiniRWStepAP214_ReadWriteModule.cxx
MiniRWStepAP214_GeneralModule.cxx
```

使白名单成为唯一事实源。

不要长期维护：

```text
一个 400 case switch 的人工 fork
```

---

# 21. 白名单从哪里得到

不要凭经验列实体。

正确方法是“真实 STEP Corpus 驱动”。

在目前完整 OCCT Reader 中加入 instrumentation：

```text
每次 CaseStep()
↓
记录 Entity Type

每次 ReadStep()
↓
记录 Case Number

Transfer
↓
记录实际参与 STEP→TopoDS 的 entity
```

对所有历史及客户 STEP 文件执行。

输出：

```text
entity-frequency.csv
```

例如：

```text
ADVANCED_FACE           100%
CARTESIAN_POINT         100%
EDGE_CURVE               99.8%
...
某 PMI entity             2%
某 presentation entity    0%
```

再区分：

```text
A. Geometry 必需
B. Topology 必需
C. Assembly 必需
D. Unit/context 必需
E. 可忽略 metadata
F. 产品完全不支持
```

---

# 22. Corpus 必须覆盖不同 CAD 软件

测试文件不要只是：

```text
box
cylinder
filletbox
```

当前这些非常适合 POC 数值一致性，但不足以设计 STEP entity whitelist。

生产 Corpus 至少应该包含来自实际业务或典型导出的：

```text
SolidWorks
Inventor
CATIA
NX
Creo
Fusion 360
FreeCAD
Onshape
其他客户实际系统
```

并包含：

```text
AP203
AP214
AP242

单零件
多 Body
装配
NURBS
圆锥/圆柱/球面
带孔
倒角/圆角
周期曲面
trimmed curve
surface curve / pcurve
复杂 transformation
不同单位
不同 tolerance
```

不要通过“能打开几个规则几何体”来决定裁剪完成。

---

# 23. 不支持实体必须 Fail Loudly

MiniSTEP 最大的产品风险不是：

> 打不开文件。

而是：

> 打开了，但偷偷少了一部分几何。

这是不能接受的。

读取前/读取过程中要收集：

```text
unknown entities
unsupported entities
failed transfer roots
failed subshapes
```

出现影响几何的未知 entity 时：

```text
IMPORT_UNSUPPORTED_STEP_ENTITY
```

并返回：

```json
{
  "unsupportedEntities": [
    "XXXX",
    "YYYY"
  ]
}
```

不能：

```text
忽略
↓
继续生成 Shape
↓
向用户展示一个残缺模型
```

对于 CAD 软件，这属于严重数据正确性问题。

---

# 24. MiniSTEP 的体积目标

根据当前数据：

```text
BREP-only .br
≈ 1.543 MB

完整 STEP+BREP .br
≈ 2.717 MB

STEP incremental
≈ 1.174 MB
```

如果希望最终单 WASM 也能够安全达到：

```text
~1.80–1.85 MB
```

意味着 STEP 部分压缩后的增量最好控制到：

```text
~0.3 MB
```

左右。

也就是说，大概需要砍掉当前 STEP 增量的：

```text
约 60%～70%
```

这只是工程估算，不是保证值。

它解释了为什么：

> 删除十几个冷门 entity 很可能不够。

真正做 MiniSTEP，必须从几百个 RW reader 中移除相当大的部分。

---

# 25. 为什么 P1 最适合与 wasm-split 组合

如果目标只是：

```text
2.717 MB → 1.99 MB
```

纯裁剪会非常痛苦。

而如果目标变成：

```text
先 2.717 → 2.2 MB
再 split：
1.4 MB + 0.9 MB
```

难度会下降非常明显。

因此长期推荐架构是：

```text
          STEP Entity Manifest
                  ↓
           裁剪 OCCT STEP
                  ↓
            完整正常链接
                  ↓
              wasm-split
             ┌────┴─────┐
             ↓          ↓
        CAD Core     STEP Deferred
```

这是我认为最稳妥的生产方向。

---

# 26. P3：独立轻量 STEP Frontend

如果 P0/P1 均失败，可以考虑彻底替换 TKDESTEP。

近期有一个值得观察的项目 `step-io`：

- Rust；
- MIT / Apache-2.0；
- 主打统一 schema，而不是每个 schema 携带大量生成代码；
- 明确以 WASM/browser 为目标；
- README 声称其实体覆盖基于大量真实 STEP 文件做裁剪。

从理念上，它正好击中了本项目的问题：

```text
OCCT STEP:
几百个 schema/RW class
↓
大 binary

step-io:
统一实体模型
↓
针对现实文件保留实体
```

但是目前它仍明确标注：

> Experimental

而且公开项目成熟度很低。

因此绝对不能直接替换生产 OCCT importer。

---

# 27. 如果未来测试 step-io，正确边界是什么

不要试图跨 WASM 传递：

```cpp
TopoDS_Shape
```

而是：

```text
step-io.wasm
↓
Neutral STEP/BRep IR
↓
TypedArray / flat binary
↓
occt-kernel.wasm
↓
TopoDS_Shape
```

例如 IR 表达：

```text
Points[]
Directions[]
Curves[]
Surfaces[]
Vertices[]
Edges[]
Loops[]
Faces[]
Shells[]
Solids[]
Transforms[]
```

两个独立 WASM 之间通过 JS TypedArray 做数据复制。

注意：

> `WXWebAssembly` 不能从 ArrayBuffer 加载 WASM，

和：

> 两个已实例化 WASM 之间不能通过 TypedArray 交换业务数据，

是两件完全不同的事情。

后者完全可以做。

真正困难的是：

```text
STEP semantic
→
精确 OCCT BRep
```

需要正确处理：

- curve/surface；
- BSpline/NURBS；
- trim；
- pcurve；
- orientation；
- tolerance；
- periodic surface；
- assembly transformation。

这已经接近重新实现一套 translator。

所以这里只能排 P3。

---

# 28. STEPcode 不应作为第一选择

STEPcode 一类项目可以提供 STEP Part21 / EXPRESS parsing，但：

```text
能解析 STEP entity
≠
能生成精确 OCCT TopoDS_Shape
```

本项目真正难的不是识别：

```text
#123 = ADVANCED_FACE(...)
```

而是正确构造：

```text
Geom_Surface
TopoDS_Edge
TopoDS_Wire
TopoDS_Face
TopoDS_Shell
TopoDS_Solid
```

所以“换个 STEP parser”并不能自动解决问题。

除非它同时提供足够成熟的 STEP→BRep translator，否则收益有限。

---

# 29. 现有小程序机制哪些有用、哪些没用

| 机制 | 是否解决 STEP 问题 | 结论 |
|---|---|---|
| 普通分包 | **有用** | 用来放 primary/secondary |
| Worker 分包 | **有用** | 当前 POC 已验证，应继续使用 |
| preloadRule | **有用** | 用来提前建立 Offline Ready 状态 |
| 独立分包 | 基本无帮助 | 不会取消单包 2MB |
| WASM byte 分片 | **无效** | WXWebAssembly 不能 ArrayBuffer instantiate |
| downloadFile 下载 wasm | **无效** | 不能直接作为 WXWebAssembly 动态代码加载 |
| 插件 | 不建议 | 没有可靠证据证明可以绕开当前 package 约束 |
| web-view | 不符合要求 | 离线产品形态改变 |
| 服务端 STEP→BREP | 不符合要求 | 需要网络 |
| 等微信放宽限制 | 不可作为计划 | 不可控 |

微信分包的作用本质上仍然是将代码拆成多个加载单元，每个单包依然受到大小限制。

---

# 30. 编译设置建议

第一阶段保持现在真机验证成功的设置。

至少固定：

```text
-sDYNAMIC_EXECUTION=0
-sTEXTDECODER=1
无 -mtail-call
无 return_call
```

不要为了几 KB 又恢复：

```text
TEXTDECODER=2
```

也不要打开未经 iOS 验证的新 WASM feature。

报告已经证明“模拟器通过”不能代替真机测试。

---

# 31. `-Os` 与 `-Oz` 应重新做一次 A/B

当前报告存在一个值得实施团队顺手整理的问题：

编译 flags 表记录的是：

```text
-Os
```

但 TextDecoder 章节描述的是：

```text
-Oz 下 TEXTDECODER 默认值
```



下一阶段应把正式 release command 完整落入：

```text
build-release.sh
```

而不是依赖 README 中零散参数。

可以分别构建：

```text
A: -Os
B: -Oz
```

但两者都显式：

```text
-sTEXTDECODER=1
```

最终只根据：

```text
最终 package size
+
Android/iOS correctness
```

选择。

不要根据理论推测选择。

---

# 32. 建议同时测试 LTO，但不要把它当解决方案

如果当前整个 OCCT 构建链尚未统一启用：

```text
-flto
```

可以做一次 A/B。

必须从 OCCT translation unit 编译阶段一直到最终 link 都保持 LTO，最后单独开 `-flto` 没有意义。

但要明确定位：

> LTO 是额外收益，不是解决 STEP 2 MB 问题的核心路线。

真正的大收益来自：

```text
Module Split
```

或：

```text
Dispatch Pruning
```

---

# 33. 测试 Golden Reference

开发环境保留一个不受体积限制的：

```text
Desktop/Node full OCCT
```

作为 Golden。

每个 STEP 测试输出：

```json
{
  "shapeCount": ...,
  "solidCount": ...,
  "shellCount": ...,
  "faceCount": ...,
  "edgeCount": ...,
  "vertexCount": ...,
  "volume": ...,
  "area": ...,
  "linearLength": ...,
  "bbox": [...],
  "triangleCount": ...,
  "unsupportedEntities": [...]
}
```

小程序结果自动比较。

现有 POC 已经使用过这种 Golden 思路，而且裁剪版本取得 maxErr=0，应直接继承。

---

# 34. 对真实 STEP 还应增加拓扑签名

仅比较：

```text
volume
area
bbox
```

仍可能漏掉错误。

建议加入：

```text
solids
shells
faces
wires
edges
vertices
```

并对 Edge/Face 产生排序无关 hash。

例如：

```text
Face:
surfaceType
area
bbox

Edge:
curveType
length
endpoints
```

排序后 Hash：

```text
SHA-256
```

形成：

```text
Topology Fingerprint
```

这样 MiniSTEP 裁剪后可以检测：

> 几何体大致一样，但某些 face/edge 丢失。

---

# 35. 必须增加 Stability Test

STEP reader 往往比简单 BREP 更容易暴露：

- 内存峰值；
- Exception；
- malformed STEP；
- recursion；
- tolerance 异常。

建议自动执行：

```text
连续打开 STEP
释放
重新打开
...
```

并覆盖：

```text
小文件
大文件
大量 Face
大量 BSpline
装配
坏文件
截断文件
未知 entity
```

记录：

```text
parse time
peak WASM memory
memory after release
triangle count
worker crash/restart
```

---

# 36. Worker 应成为故障隔离边界

建议生产架构中所有 OCCT/STEP 都留在 Worker。

主线程只保存：

```text
model handle
metadata
mesh result
measurement result
```

如果遇到恶意或异常 STEP 导致：

```text
WASM exception
OOM
异常状态
```

直接：

```text
terminate worker
↓
重新创建 worker
```

不要让整个 AppService 状态受到污染。

当前 Worker 模式已经双端真机验证过，所以这是低风险演进。

---

# 37. 下一轮 POC 的严格顺序

实施团队应按这个顺序做，**不要并行大改 OCCT**：

### Gate 0 — Cross-WASM 状态共享

两个微型 WASM：

```text
Memory
Table
mutable Global
function
```

Android/iOS 全通过。

失败：

```text
→ 停止 wasm-split 路线
→ 直接转 MiniSTEP
```

---

### Gate 1 — 小型 Emscripten wasm-split

验证：

```text
-sSPLIT_MODULE
wasm-split
eager secondary instantiate
WXWebAssembly path loader
Worker
```

三环境通过。

---

### Gate 2 — 完整 OCCT Split

输入：

```text
当前 2.59 MB STEP+BREP 构建
```

获得：

```text
primary.wasm.br
deferred.wasm.br
```

记录：

```text
raw
brotli
最终 subpackage size
imports
exports
globals
memory
table
```

目标：

```text
每个分包最好 < 1.85 MB
```

---

### Gate 3 — 现有 8 个 POC Case

必须保持：

```text
STEP PASS
BREP PASS
Golden Error = 0 或现有 tolerance
```

---

### Gate 4 — Android / iOS 真机

尤其检查：

```text
初始化
STEP parse
Repeated parse
Worker restart
后台→前台
低内存
```

---

### Gate 5 — 真实 STEP Corpus

至少覆盖业务常见软件/版本。

只有 Gate 5 通过以后才叫：

```text
STEP capability
```

而不是：

```text
STEP demo
```

---

# 38. P0 的 Go / No-Go 标准

### GO

同时满足：

```text
1. Primary package < 1.85 MB
2. Secondary package < 1.85 MB
3. Android PASS
4. iOS PASS
5. 无 return_call
6. 无 eval/new Function
7. STEP Golden correctness PASS
8. Topology Fingerprint PASS
9. Offline restart PASS
10. Worker repeatedly create/destroy PASS
```

如果只是：

```text
1.98 MB + 1.95 MB
```

应该判：

```text
技术 PASS
产品 NO-GO
```

因为余量不足。

然后进入：

```text
P1 Dispatch Pruning
```

---

# 39. P1 的 Go / No-Go

目标不是追求：

```text
支持所有 ISO 10303 Entity
```

而是：

> 支持产品声明的 STEP 范围，并能够准确识别超出范围的文件。

要求：

```text
真实 Corpus 成功率达到产品要求
没有 silent geometry loss
Unsupported Entity 可诊断
尺寸具有 ≥15% 左右余量
Golden 一致
```

如果为了节省 200 KB 导致现实 STEP 文件大量打不开，则宁可保留更多实体，再通过 wasm-split 分担尺寸。

---

# 40. 各方案重新评分

5 分最好。

| 方案 | 技术可行性 | 开发改动 | 包体余量 | STEP 兼容性 | iOS/Android 风险 | 离线 | 长期维护 | 综合建议 |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| **wasm-split 完整 OCCT** | **4** | **4** | 4 | **5** | 3 | **5** | 4 | **第一优先** |
| **MiniSTEP + wasm-split** | **4.5** | 2.5 | **5** | 4 | 4 | **5** | 3 | **最可能的最终生产形态** |
| MiniSTEP 单 WASM | 4 | 2 | 3 | 3.5 | **5** | **5** | 2.5 | wasm-split 失败后的主线 |
| 独立 STEP frontend + IR | 2.5 | 1.5 | **5** | 2.5 | 4 | **5** | 2 | 技术储备 |
| MAIN/SIDE | 1 | 1 | 3 | 5 | 1 | 5 | 1 | **停止投入** |
| 服务端 STEP→BREP | 5 | 5 | 5 | 5 | 5 | **0** | 5 | 不符合产品要求 |

这里 `wasm-split` 没有给 5 分，是因为：

> **它尚未在你们当前 WXWebAssembly + iOS 环境中验证跨实例 Memory/Table/Globals。**

这一点不能用理论替代 POC。

但它值得放第一优先，因为它是：

```text
改动最少
+
最大程度保留完整 OCCT STEP 兼容性
+
直接解决代码包边界
```

三者的最佳交集。

---

# 41. 对实施团队的最终决策指令

## 第一阶段不要做

不要：

```text
重写 STEP Parser
重写 STEPControl_Reader
升级整套 OCCT
迁移新的 CAD Kernel
做 MAIN/SIDE
实现自己的 dynamic linker
继续花大量时间调 Brotli
为了几十 KB 删除随机功能
```

---

## 第一阶段只做一件事

证明：

```text
WXWebAssembly
+
Worker
+
两个包内 WASM
+
shared Memory/Table/Globals
+
Emscripten wasm-split
```

是否真正可以在：

```text
Android + iOS
```

运行。

这是当前整个项目价值最高、成本最低的未知项。

---

# 42. 如果 Gate 0 / Gate 1 成功

立即：

```text
完整 2.59 MB OCCT
↓
profile
↓
wasm-split
↓
量尺寸
```

暂时不要裁 STEP 实体。

如果直接得到例如：

```text
primary 1.6 MB package
secondary 1.3 MB package
```

并通过真机测试：

> **项目的 2 MB 核心技术障碍基本已经解决。**

此时应优先稳定这条路线，而不是继续追求极限体积。

---

# 43. 如果得到 1.9x MB 的边缘结果

不要换架构。

进入：

```text
STEP Entity Instrumentation
↓
Corpus
↓
生成 whitelist
↓
删除明显无用 reader
↓
重新 split
```

只需要削掉一部分 STEP Reader，就可能把：

```text
1.9x MB
```

降到：

```text
1.5x~1.7x MB
```

获得合理余量。

---

# 44. 如果 wasm-split 在 iOS 根本无法工作

才正式启动：

```text
MiniSTEP 单 WASM
```

路线。

此时工作核心不是 `STEPControl_Reader` 本身，而是：

```text
Protocol
+
ReadWriteModule
+
GeneralModule
+
实体 reader reachability
```

目标是把当前约 400 类 reader 压缩成实际业务需要的实体闭包。

OCCT 本身的 Protocol/CaseStep/ReadStep 架构使这种做法具有结构上的可行性。

---

# 45. 最终建议

基于现在掌握的信息，我不会建议团队因为 2.59 MB 就放弃“小程序离线 STEP”。

目前差距并没有大到需要重新换 CAD Kernel：

```text
完整功能：
2.59 MB br

限制：
2.00 MB / package
```

而微信允许存在多个分包、多个 WASM；你们又已经真机证明 Worker 可以跨分包实例化 WASM。

因此现在最合理的工程判断是：

> **问题更像是“如何正确切模块”，而不是“OCCT 太大所以做不了”。**

第一目标应当是：

```text
完整 OCCT STEP
       │
       ▼
   wasm-split
       │
 ┌─────┴─────┐
 │           │
CAD Core   STEP Code
<2 MB      <2 MB
 │           │
 └─────┬─────┘
       │
 Shared program state
       │
       ▼
   TopoDS_Shape
       │
       ▼
测量 / 拓扑 / Tessellation
```

如果这条路线成功，它有一个巨大优势：

> **STEP 兼容性仍然由完整 OCCT 提供。**

这比一开始就砍掉几百种实体安全得多。

因此正式实施顺序定为：

```text
P0  微型 Cross-WASM POC
 ↓
P0  Emscripten wasm-split POC
 ↓
P0  完整 OCCT wasm-split
 ↓
尺寸足够？
 ├─ YES → 真机 + Corpus → 产品化
 └─ NO
      ↓
     P1 STEP Dispatch / Entity 裁剪
      ↓
     再 wasm-split
      ↓
     产品化

仅当 wasm-split 平台兼容性失败
      ↓
P2 MiniSTEP 单 WASM

仅当 OCCT MiniSTEP 也证明不可接受
      ↓
P3 独立轻量 STEP frontend + Neutral IR
```

这是我建议实施团队采用的正式技术路线。