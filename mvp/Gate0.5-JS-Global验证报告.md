# Gate 0.5 · JS 创建共享 Global 验证报告

> 依据：`doc/验证计划_离线STEP_2026_09_15.md` §3（对应该指引 §5）
> 目的：验证 wasm-split 的**另一种 ABI** ——
> 「**JS 创建 `WXWebAssembly.Global` → primary 与 secondary 共同 import**」
> （Gate 0 否定的是「WASM 定义并导出 global → JS 透传 → secondary import」，二者是不同的 ABI）
> 状态：**三环境全部 PASS（模拟器 / Android / iOS 均 12/12）→ 判定 GO**

---

## 0. 结论（先行）

**Gate 0.5 判定：`GO`** —— wasm-split 的「JS 创建共享 Global」ABI 在 **iOS 真机可用**。

| ABI | DevTools 模拟器 | Android 真机 | **iOS 真机** |
|---|---|---|---|
| Gate 0：WASM 定义并导出 global → JS 透传 | PASS 10/10 | PASS | ❌ `missing import global` |
| **Gate 0.5：JS 创建 Global → 两侧共同 import** | **PASS 12/12** | **PASS 12/12** | **PASS 12/12** ✅ |

→ iOS 具备 `WXWebAssembly.Global` 构造器、可跨实例共享同一 Global、且**双向修改互相可见**。
**此前"wasm-split 在 iOS 不成立"的结论不适用于本 ABI** → 进入 **P0.5**（真实 `wasm-split` + Shared Global externalize）。

---

## 1. 被测对象

| 模块 | 位置 | 特征 |
|---|---|---|
| **primary** | `pkg-cad/g-primary.wasm`（85 B）+ `.wasm.br`（73 B） | **只 import** `shared.g`（mut i32）；**不定义、不导出** global；导出 `inc()` / `get()` / `ready()` |
| **secondary** | `pkg-step/g-secondary.wasm`（87 B）+ `.wasm.br`（79 B） | **只 import** `shared.g`（mut i32）；导出 `add10()` / `get()` / `ready()` |

源码：`mvp/probes/gate05/*.wat`；构建与 ABI 校验：`mvp/probes/gate05/build-gate05.sh`
ABI 落盘：`mvp/probes/gate05/abi/*.wat`

**ABI 特性**：仅 MVP + mutable-globals（无 SIMD / EH / tail-call）。
**关键差异**：global 由 **JS 创建**并作为同一个对象传给两个实例，而非由 primary 导出。

## 2. 运行方式

Worker（组合 A/B 均可）内：

```js
const g = new WXWebAssembly.Global({ value: 'i32', mutable: true }, 7);
const imports = { shared: { g } };
const p = await WXWebAssembly.instantiate('pkg-cad/g-primary.wasm', imports);
const s = await WXWebAssembly.instantiate('pkg-step/g-secondary.wasm', imports);
p.instance.exports.inc();     // 7 + 1
s.instance.exports.add10();   // 8 + 10
p.instance.exports.get();     // 期望 18
```

入口：小程序首页 →「**Gate 0.5 · JS 创建共享 Global**」按钮（组合 A / B 各一）
自动化：`node mvp/tools/automator-full.cjs --suite gate05`

## 3. 结果

### DevTools 模拟器：**PASS（12/12）**

```
能力探测: {"hasWXWebAssembly":true,"hasGlobalCtor":true,"globalCtorType":"function","hasWebAssembly":true}
✓ 创建 mutable Global（初值 7）：typeof=object，value=7
✓ [raw .wasm] 实例化 primary（import shared.g）：19ms, exports=[inc,get,ready]
✓ [raw .wasm] 实例化 secondary（同一 Global 对象）：8ms, exports=[add10,get,ready]
✓ [raw .wasm] primary 写 → secondary 可见：secondary.get()=8（期望 8）
✓ [raw .wasm] secondary 写 → primary 可见：primary.get()=18（期望 18）
✓ [raw .wasm] JS 侧同一 Global 同步：g.value=18（期望 18）
✓ [.wasm.br] 实例化 primary：16ms
✓ [.wasm.br] 实例化 secondary：7ms
✓ [.wasm.br] primary 写 → secondary 可见：8
✓ [.wasm.br] secondary 写 → primary 可见：18
✓ [.wasm.br] JS 侧同一 Global 同步：18
```

**关键**：`.wasm.br` 形态与 raw 形态行为一致；同一 `Global` 对象被两个实例共同 import 且**修改互相可见**
（primary 写 → secondary 读、secondary 写 → primary 读、JS 侧同步）→ 该 ABI 在模拟器成立。

### 验证矩阵（**三环境已完成，均有原始日志**）

| 环境 | create Global | 双实例 import | 修改互相可见 | Worker | 跨分包 | `.wasm.br` |
|---|---|---|---|---|---|---|
| DevTools 模拟器 | ✅ | ✅ | ✅ | ✅（组合 A） | ✅（pkg-cad ↔ pkg-step） | ✅ |
| Android 真机 | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| **iOS 真机（决定性）** | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |

### 真机证据（原始日志）

**Android**（`mvp/logs/gate05-android.json`）
环境：Android 16 / 微信 8.0.78 / SDKVersion 3.17.3 / V2458A / benchmarkLevel 41

```
能力: {"hasWXWebAssembly":true,"hasGlobalCtor":true,"globalCtorType":"function","hasWebAssembly":false}
✓ 创建 mutable Global（初值 7）：typeof=object，value=7
✓ [raw .wasm] primary 2ms / secondary 5ms；primary 写→secondary 见=8；secondary 写→primary 见=18；JS 侧=18
✓ [.wasm.br]  primary 6ms / secondary 1ms；8 / 18 / 18 全通过
→ pass = true（12/12）
```

**iOS**（`mvp/logs/gate05-ios.json`）★决定性
环境：iOS 26.6.2 / 微信 8.0.76 / SDKVersion 3.17.2 / iPhone 13 mini

```
能力: {"hasWXWebAssembly":true,"hasGlobalCtor":true,"globalCtorType":"function","hasWebAssembly":false}
✓ 创建 mutable Global（初值 7）：typeof=object，value=7
✓ [raw .wasm] primary 0ms / secondary 1ms；primary 写→secondary 见=8；secondary 写→primary 见=18；JS 侧=18
✓ [.wasm.br]  primary 0ms / secondary 0ms；8 / 18 / 18 全通过
→ pass = true（12/12）
```

> **iOS 的 `hasGlobalCtor: true` 是本次结论反转的直接证据**：
> 平台具备 `WXWebAssembly.Global` 构造器；Gate 0 失败的原因是**导出方向**（WASM→JS），而非 Global 能力本身。

### 与 Gate 0 的对照（同一平台两种 ABI 的差异）

| ABI | 模拟器 | Android | iOS |
|---|---|---|---|
| Gate 0：WASM 定义并导出 global → JS 透传 | PASS 10/10 | PASS | **FAIL**（`missing import global`；iOS 的 `instance.exports` 不含导出的可变全局） |
| **Gate 0.5：JS 创建 Global → 两侧 import** | **PASS 12/12** | ⏳ | **⏳（决定性）** |

## 4. 判定（指引 §5.5）：**GO**

| 判据 | 结果 |
|---|---|
| iOS 可创建 mutable `WXWebAssembly.Global` | ✅（`hasGlobalCtor: true`，12/12 通过） |
| 同一 Global 被两实例共同 import | ✅ |
| 修改互相可见（8 / 18 双向 + JS 侧同步） | ✅ |
| Worker 可用 | ✅（组合 A） |
| 跨分包可用（pkg-cad ↔ pkg-step） | ✅ |
| `.wasm.br` 形态 | ✅ |

→ **进入 P0.5：真实 OCCT `wasm-split` + Shared Global externalize**（验证计划 §4）。

## 5. 下一步（P0.5 立即项）

1. 对真实 `occt.full.wasm` 执行 `wasm-split`，产出 `primary.wasm` / `secondary.wasm`；
2. `wasm-objdump -x` 统计 **cross-module mutable globals 数量**（决策门：1–10 值得做 / 几十上百需评估）；
3. 比较 emsdk 5.0.3 自带 `wasm-split` 与固定版本 standalone Binaryen（禁止 latest）；
4. 写最小 post-link transformer 把 secondary 的 global import 改为从 JS `shared` 命名空间取得；
5. 在 Gate 0.5 已验证的机制上跑真实 STEP：Android / iOS 真机 + Golden + 分包体积（§4.4 的 11 项闭环）。

## 6. 复现

```bash
# 1) 构建微型模块（WSL）
wsl -d Ubuntu -- bash -l mvp/probes/gate05/build-gate05.sh
# 2) 生成 .wasm.br（Windows）
node mvp/tools/brotli.mjs --wasm mvp/miniprogram/pkg-cad/g-primary.wasm --out mvp/miniprogram/pkg-cad/g-primary.wasm.br
node mvp/tools/brotli.mjs --wasm mvp/miniprogram/pkg-step/g-secondary.wasm --out mvp/miniprogram/pkg-step/g-secondary.wasm.br
# 3) 模拟器自动化
node mvp/tools/automator-full.cjs --suite gate05
```
