# 源码级守护的写法与自证

> **何时需要读本文**：**仅当要改动 `tools/unit-test.cjs` 里的源码级断言**（新增/修改 regex 断言、给守卫组加条目）时。
> 日常改业务代码**不需要**读本文——只跑 `node tools\unit-test.cjs` 即可。
> 本文讲两件事：**怎么写才不会写出「假绿」的断言**，以及**怎么证明断言真的有牙**。

---

## 1. 三种失明方式

`tools/unit-test.cjs` 里有大量**源码级 regex 断言**（钉「这段代码不许被改坏」）。它们有三种失明方式，都会让守护在代码已经坏掉时**依然绿着**：

1. **注释喂饱** —— 注释里出现同样的词就算匹配。实证：`core/bridge-factory.js` 的 JSDoc 写着「① ensurePkgCad（…）」，真调用在更靠后处，于是「ensurePkgCad 出现在 ensureReady 之前」这条断言在**真调用被删后仍然绿**。
2. **名字是超集** —— `/__pickAmbiguityAudit/` 也匹配 `__pickAmbiguityAuditX`。
3. **函数被注释掉** —— `function __x(` 的字样还在，但函数已经没了。

**覆盖的假象比没覆盖更贵**：一条恒真的断言会让人以为「这块有守护」，实际上一坏就没人拦。

---

## 2. 写断言的三条硬要求

1. **比对前先剥注释**（用 `stripComments`）—— 否则注释里的字样会喂饱匹配。
2. **钉函数声明/调用形态，而不是裸名字** —— 用 `/function __x\(/`、`/__x\(/`，别用裸名字（会被超集名匹配）。
3. **能用运行时断言就别用正则** —— `R-DIAGW` 直接 `require` 两个诊断 module，要求基线里每个诊断名都还在**且是函数**。运行时断言天然不受「注释喂饱」「函数被注释掉」影响。

---

## 3. 自证：让守护自己叫（`tools/mutation-test.cjs`）

改任何源码级断言后跑：

```bash
node tools\mutation-test.cjs
```

它把 `miniprogram/` 复制到 `.tmp/` 沙箱，逐个施加 15 种**真实世界会发生的退化**（容差改值、1/w 插值退化成朴素 lerp、裁决变非单调、投影行列约定写错、工厂删掉 ensurePkgCad、诊断方法改名/注释掉/从导出表摘掉、页面把诊断方法抄回一份…），断言对应守护确实变红。

**守护失声 ⇒ 断言本身有盲区，必须先修断言。**

> 补一条低成本自检：**为某条退化写断言前，先算一遍「在这个参数下退化真的会发生吗」**。触达不到 ⇒ 断言恒真。最省事的验证就是 mutation-test：一条从不变红的断言，多半是场景没搭对，而不是代码没坏。

---

## 4. 现有守卫组一览

`tools/unit-test.cjs` 的分组（改动对应功能时，先确认该组断言覆盖了什么）：

| 组 | 钉住的东西 |
|---|---|
| `R-PKG` | 分包兜底顺序（`loadSubpackage` → 导航预热）、每级失败重建 Worker |
| `R-CAD` | 冷启动/非首页入口必须先 `ensurePkgCad` 再实例化；`ensurePkgCad` 前置检查体内不得含 `navigateTo` |
| `R-READ` | STEP/BREP 读取走 `readStepText`（字节 + 宽松解码），不得走 `readFileText`；GBK 中文名解码 |
| `R-FWD` | 聊天素材（scene=1173）不得因重复消费进入参数而无限 `redirectTo` |
| `R-VER` | 运行版本水印（体验版可辨、正式版不留痕） |
| `R-ICP` | 首页备案信息常驻 |
| `R-DIAG` / `R-DIAGW` | 诊断批次编排；基线里每个诊断方法都搬进了 module 且可调用 |
| `R-PICK` / `R-VIEW` / `R-DEPTH` / `R-PROJ` | 拾取、7 视图切换与 up 覆盖、深度重建、透视/平行投影切换 |
| `R-PROBE` | 探选的三根主干方法（`onTouchMove` / `onTouchEnd` / `_commitProbePick`）+ 「就绪瞬间立刻探选」一路 |
| `R-AREA` / `R-KNIFE` / `R-BENCH` | 面积/长度口径、bench 探针 |
| `R-EXPWORKER` | iOS 实验 Worker 门控 |
| `R-RECOVERY` / `R-BIGFILE` / `R-FORENSIC` / `R-PROFILE` / `R-PROGRESS` | 超时恢复、长预算 import、崩溃取证、内存剖面、轮询记账 |

> ⚠️ `R-PKG` 与 `R-CAD` 的**兜底分支在模拟器上是零覆盖**（分包文件在本地磁盘上，第一级必然成功）——它们的回归守卫靠**让第一级失败的替身**才走到兜底分支。见 `doc/troubleshooting.md`。

> ⚠️ **删断言前先看 `tools/mutation-test.cjs` 里有没有引用它**。2026-10-25 精简 `R-PROBE` 时，
> 把「就绪瞬间立刻探选」那一路的断言当成旁支删掉了，结果 `M41/M42/M43` 三个变异当场失声
> （退化后果：用户按住不动就绪后什么都不发生，必须先挪一下手才选得中 —— 真机事故）。
> **断言是否被 mutation-test 引用，是「该不该删」的第一道判据**，比「读起来像不像旁支」可靠。
