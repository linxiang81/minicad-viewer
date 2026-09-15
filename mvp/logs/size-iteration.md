# G1 构建迭代史（体积明细见每轮附表）

环境：WSL2 Ubuntu / emsdk 5.0.3 / Rust 1.95 / occt-wasm @ origin/main (6d0bb4b) / OCCT 子模块 055a9a8 (V8.0.1)

## 轮次 0 — 基线（原版管线验证）

- 命令：`cargo xtask build --release`（原版 flags：-fwasm-exceptions -msimd128 -mtail-call，INITIAL_MEMORY=128MB，EXPORT_ES6=1）
- 结果：**成功**（管线可用）
- 产物：dist/occt-wasm.js 125,679 B；dist/occt-wasm.wasm 22,226,686 B（wasm-opt -O4 后）
- 用途：gen-tests.mjs 生成测试件（exportStep/toBREP/makeFillet 需要写侧/建模原语）+ golden 保真对照

## 轮次 1 — 裁剪 -O3（第一版补丁）

- 补丁内容：见 occt-trim/patches/0001-poc-trim.patch（flags/内存/EXPORT_ES6/EVAL_CTORS/facade 50 方法/EXCLUDED_LIBS +18）
- 失败点：链接报错 `EXPORT_EXCEPTION_HANDLING_HELPERS requires either of -fexceptions or -fwasm-exceptions`
- **关键发现（ehcheck.sh 实测）**：emcc 5.0.3 默认注入 `-fignore-exceptions` —— C++ throw/catch 语义失效
  （throw 变成未处理拒绝，catch 永不进入）。保守构建去掉 `-fwasm-exceptions` 后必须显式 `-fexceptions`
  （Emscripten JS 异常模拟），否则 OCCT Standard_Failure 错误链路（v2.0 D1 要求的"解析失败可被捕获翻译"）全部失效。
- 修正：cmake C/CXX flags、facade 编译、链接三处 `-fwasm-exceptions` → `-fexceptions`；OCCT 需全量重编

## 轮次 2 — 裁剪 -O3（-fexceptions 修正版）

- 命令：`FRESH_OCCT=1 wsl-build-trim.sh speed`（OCCT `-fexceptions -O3`，全量重编约 10 分钟）
- 结果：**链接成功**（EXCLUDED_LIBS +18 无 undefined symbol，18 个库确实不被保留面引用）
- 体积：occt-wasm.wasm **13,622,625 B（12.99MB）**（基线 22.23MB，**−41%**）；glue 186,687 B（182KB，JS-EH 运行时比基线 126KB 大）
- brotli q11：**2,726,672 B（2.600MB）**，压缩率 20.02%
- **G1 判定：FAIL（2.600MB > 1.900MB，超 734KB）**
- section 剖析（tools/wasm-sections.mjs）：code 84.2%（11.47MB）/ data 15.3%（2.08MB）→ 代码占绝对主导，库级/函数级裁剪是正确方向

## 轮次 3 — 链接档 -Oz（OCCT 不重编，仅 facade/link 档位）

- 命令：`wsl-build-trim.sh size`（-Oz 链接；wasm-opt 仍 -O4）
- 体积：wasm 12,333,667 B（11.76MB，仅比 -O3 轮次 2 小 9.5%）→ wasm-opt -O4 全局优化主导，链接档位差异微弱
- 结论：wasm-opt -O4 是体积主控因素；OCCT/facade 编译 flags（-O3/-Os）对最终 wasm 几乎无影响

## 轮次 4 — OCCT -Os + 函数级死代码消除（-ffunction-sections -fdata-sections + --gc-sections）

- 变化：OCCT/facade 编译 flags 加 `-Os -ffunction-sections -fdata-sections`；链接加 `-Wl,--gc-sections`
- 结果：wasm 12,323,017 B（11.75MB）——与轮次 3 几乎无差。
  依据：gc-sections 在链接期做函数粒度 DCE，但 wasm-opt -O4 已经做等价全局 DCE → 二者重复，无增量收益。
- wasm-opt shrink-level 实验：`-O4 --shrink-level=2` = 12,318,742（无增量）；`-Oz` = 12,202,063（仅 −1%）；已触及优化器地板

## 轮次 5 — 再裁 facade（wireframe + containsPoint）

- 变化：KEEP 从 50 减到 48（wireframe/containsPoint 移除）
- 结果：wasm 12,318,748 B（11.75MB）——仅省 4300B。原因：GCPnts/BRepClass3d 的宿主 archive（TKTopAlgo/TKGeomAlgo）被 BRepGProp/BRepBndLib 等 KEEP 方法整体拉入，内部已含这些对象的同 .o 文件 → 不可再拆

## 最终 G1 体积判定

| 项 | 体积 | 判据 | 判定 |
|---|---|---|---|
| occt-wasm.wasm (wasm-opt 后) | 12,318,748 B (11.75MB) | — | — |
| occt.wasm.br (brotli q11, lgwin=24) | 2,717,109 B (2.59MB) | ≤ 1.90MB | **FAIL** |
| pkg-cad 分包总量 | 2,996 KB (2.93MB) | ≤ 2.00MB | **FAIL** |
| 主包（组合 A 最坏） | 421 KB | ≤ 2.00MB | PASS |

brotli 最佳（lgwin=24）：2,708,798 B (2.58MB, 19.88%) ——仍超 1.9MB 限 810KB / 超 2MB 硬限 580KB。

## 不可约减质量定位（section 剖析 + TKDESTEP census）

- wasm section：code 84.2%（11.47MB）/ data 15.3%（2.08MB）→ 代码占绝对主导
- TKDESTEP 静态库全量 27.9MB，含数百个 STEP 实体读器 .o（RWStepGeom ~70、RWStepShape ~80、RWStepRepr ~80、
  RWStepBasic ~120、RWStepVisual ~130、RWStepDimTol ~50、RWStepKinematics ~70、RWStepFEA ~50、RWStepElement ~15 等）；
  STEPControl_Reader::TransferRoots 的实体 dispatch 表使全部读器"可达"→ wasm-opt 无法 DCE → 不可约减
- 各已链接 .a 体积排序：TKDESTEP 27.9 > TKGeomAlgo 13.3 > TKGeomBase 11.6 > TKTopAlgo 9.6 > TKShHealing 8.6 >
  TKBRep 6.5 > TKXSBase 5.7 > TKG3d 3.8 > TKMath 3.7 > TKernel 3.2 > TKMesh 2.6 > TKG2d 1.2（MB）
- 逐库排除探测（probe-excluded-libs.sh）：TKGeomAlgo/TKTopAlgo/TKShHealing 均 link 失败
  —— 未定义符号来自 STEPControl_Reader::TransferRoots（ShapeAnalysis/ShapeFix/Geom2dAPI/BRepBndLib/BRepBuilderAPI_MakeFace/BRepClass3d）

## G1 结论：FAIL

单分包（2MB 限）无法容纳 OCCT V8.0.1 只读 wasm（裁剪后 11.75MB / brotli 2.59MB）。
不可约减质量 = STEP 实体读器 dispatch 表（TKDESTEP dispatch 全 ~400 实体类型读器）。
回退梯子（计划 §6.1）：MAIN/SIDE 拆分（需 R&D；计划 §9 排除构建，仅报告评估）；服务端转 glTF（客户端只留网格渲染，wasm 大幅缩小）；自定义最小 STEP 读器（仅原始实体）；或等平台放宽分包限。
