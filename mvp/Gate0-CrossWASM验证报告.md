# Gate 0 · Cross-WASM 状态共享验证（wasm-split 路线前置判决点）

> 目的：验证微信运行时能否让**两个 WASM 实例共享同一逻辑程序状态**（Memory / Table / 可变全局 / 函数）——
> 这是 `wasm-split`（报告 P0）能否成立的前提。
> 与"两个独立 WASM 互传 TopoDS_Shape"（已证伪）是完全不同的架构。

## 被测对象

| 模块 | 位置 | 导出/导入 |
|---|---|---|
| **primary** | `pkg-cad/split-primary.wasm`（140B） | 导出 `memory` / `table` / `sharedGlobal`（**mut** i32=7）/ `add` / `getGlobal` / `target` |
| **secondary** | `pkg-step/split-secondary.wasm`（309B） | **导入** primary 的 `memory` / `table` / `sharedGlobal` / `add` / `getGlobal`；导出共享读写探针 |

源码：`mvp/probes/split/*.wat`；构建与 ABI 校验：`mvp/probes/split/build-split.sh`；
ABI 落盘：`mvp/probes/split/abi/*.wat`（报告 §15 要求）

**ABI 特性清单（决定 iOS 风险）**：
- memory import / table import（funcref）/ function import / call_indirect → **均为 WASM MVP**
- mutable global import → **mutable-globals 提案**（V0 `mutableglobals` 探针已双端真机 PASS）
- **无 SIMD / 无 wasm-exceptions / 无 return_call**（tail-call 是 iOS 崩溃源，已排除）

## 运行方式

Worker（组合 A/B 均可）中：
1. `WXWebAssembly.instantiate('pkg-cad/split-primary.wasm', {})`
2. `WXWebAssembly.instantiate('pkg-step/split-secondary.wasm', { primary: primary.exports })`
3. 交叉验证共享状态

入口：小程序首页 →「Gate 0 · Cross-WASM 状态共享」按钮（组合 A / B 各一）
自动化：`node mvp/tools/automator-full.cjs`（含 Gate 0 段）

## 结果

### DevTools 模拟器：**PASS（10/10）**

```
✓ 实例化 primary：8ms, exports=[memory,table,sharedGlobal,add,getGlobal,target]
✓ primary add(20,22)=42：got 42
✓ primary sharedGlobal 初值=7：got 7
✓ primary 导出 memory：byteLength=65536
✓ primary 导出 table：ok
✓ 实例化 secondary（imports=primary.exports）：5ms, exports=[writeSharedMemory,readSharedMemory,bumpGlobal,readGlobal,callAdd,callViaTable,secondaryReady]
✓ 共享内存（B 写 4096 → A 读）：A=12345 B=12345
✓ 共享可变全局（B 自增 → A 可见）：before=7 afterB=8 afterA=8
✓ WASM→WASM 函数导入（B 调 A.add）：got 42
✓ 共享 table 间接调用（B call_indirect → A.target）：got 4242
```

**关键结论（模拟器）**：四个共享维度**全部成立** —— 线性内存、可变全局、函数、函数表。
其中「B 写内存 / B 自增全局 → **A 侧可见**」证明二者处于**同一逻辑程序状态**，而非各自独立实例。

### iOS 真机：**FAIL（决定性）**

环境：iOS 26.6.2 / 微信 8.0.76 / SDKVersion 3.17.2 / iPhone 13 mini（组合 A）

```
✓ 实例化 primary：2ms, exports=[add,getGlobal,target,memory,table]
✓ primary add(20,22)=42
✓ primary sharedGlobal 初值=7
✓ primary 导出 memory：byteLength=65536
✓ primary 导出 table：ok
✗ 实例化 secondary：Error: missing import global @@[native code]
```

**判读**：前 5 步（实例化 / 函数调用 / 内存导出 / 表导出）**全部通过**；
失败**精确落在第 6 步「实例化 secondary」**，原因是 `missing import global`。

对比 `exports` 列表即可看清根因：

| 环境 | primary exports |
|---|---|
| 模拟器 / Android | `[memory, table, **sharedGlobal**, add, getGlobal, target]` |
| **iOS** | `[add, getGlobal, target, memory, table]` ← **`sharedGlobal` 完全缺失** |

即 iOS 运行时**不把导出的可变全局计入 `instance.exports`**（V0 探针亦证实 `typeof exports.g === 'undefined'`），
因此 JS 侧无法把 primary 的可变全局以 `Global` 对象身份放进 secondary 的 imports → `missing import global`。

> **结论：`wasm-split` 在 iOS 不成立。**
> 其 ABI 要求 primary ↔ secondary 共享 mutable globals（Emscripten 官方文档明确要求），
> 而微信 iOS 运行时在该环节能力缺失（且小程序环境连标准 `WebAssembly` 全局都没有，`hasWebAssembly:false`）。
>
> 附：失败形态为**优雅报错**（非崩溃），说明该路径可被安全探测与降级。

**按报告 §44 → 转 P2：MiniSTEP 单 WASM**（裁剪 STEP 实体闭包，使单包达标）。

### Android 真机：**PASS**（用户复跑：全部测试通过）

环境：微信 8.0.25+ / Android

### iOS 真机：**待有效复跑**（上一次为无效数据）

环境：iOS 26.6.2 / 微信 8.0.76 / SDKVersion 3.17.2 / iPhone 13 mini

> **上一次回传的 Gate 0 日志无效**：其中 `combo: comboB`，而当时 `app.json` 是**组合 A** →
> worker 路径不匹配 → 0 项回传 → 35s 超时。
> 已修复：`tools/switch-combo.mjs` 现在同步生成 `core/workers-mode.js`，
> 首页**只允许点击与 app.json 匹配的组合按钮**（不可能再点错）。

**iOS 能力事实**（V0 探针真机两轮一致，`mvp/logs/probes-ios.json`）：

| 能力 | iOS 实测 | 对 wasm-split 的影响 |
|---|---|---|
| SIMD / bulk-memory / 跨包实例化 | ✅ 支持 | 有利 |
| **可变全局** | ⚠️ **wasm 内部语义正常（get/set 正确），但 `exports.g === undefined` —— 引擎不把导出可变全局暴露为 JS `Global` 对象** | **致命**：secondary 的 imports 必须以 `Global` 对象身份透传 primary 的全局 |
| i64 / BigInt | ❌ i64 导出降级为 Number | 潜在风险（现构建带 `-sWASM_BIGINT`） |
| wasm-exceptions | ❌ `CompileError: invalid wasm file` | 印证裁剪构建去掉 `-fwasm-exceptions` 的必要性 |
| 字节流实例化 | ❌ 仅接受 `.wasm`/`.wasm.br` 路径 | 分片方案不可行（已结论） |

**预判**：iOS 上 Gate 0 极可能在第 7 步「共享可变全局」失败（前 6 步应通过）。
若确认，则 **wasm-split 在 iOS 不成立** → 按报告 §44 转 **P2 MiniSTEP 单 WASM**。

**已做的可观测性改进**（本轮）：
- Gate 0 结果**逐项落盘**（`minicad_gate0_result`）：worker 原生崩溃/卡死也能看到已完成项与失败项
- 超时 90s → 35s；**0 项回传时明确提示"worker 路径与 app.json 不一致"**
- `core/workers-mode.js` 标记 + 按钮禁用：杜绝组合错配（本次无效数据的根因）
- 首页 `onLoad` 恢复上次 Gate 0 结果
- 移除首页启动期的"创建 worker 试探配置"（真机风险动作）

### 判读规则（报告 §37 Gate 0）

| 结果 | 后续动作 |
|---|---|
| Android + iOS 均 PASS | → 进入 Gate 1（小型 Emscripten `wasm-split` Demo） |
| iOS FAIL | → **停止 wasm-split 路线**，转 P2（MiniSTEP 单 WASM） |

## 备注：若真机出现超时而非报错

首页 Gate 0 按钮在**组合 B** 下需要 `pkg-workers/parse.js` 作为 worker 路径 ——
这要求 `app.json` 的 `workers` 处于**对象形式**（`tools/switch-combo.mjs comboB`）。
组合 A 下请用「Gate 0 · 组合 A」按钮（对应主包 `workers/parse.js`）。
若 worker 创建失败会表现为 90s 超时，请先确认 app.json 形态与按钮一致。
