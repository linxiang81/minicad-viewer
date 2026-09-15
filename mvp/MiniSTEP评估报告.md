# MiniSTEP 评估报告（P2 路线实测）

> 背景：`Gate 0` 判定 **`wasm-split` 在 iOS 不成立**（见 `mvp/Gate0-CrossWASM验证报告.md`），
> 按方案报告 §44 转入 **P2：MiniSTEP 单 WASM**（裁剪 STEP 实体闭包使单包达标）。
> 本文用实测数据评估该路线。

---

## 1. 目标与判据

| 项 | 目标 |
|---|---|
| pkg-cad 分包 | ≤ 2.00MB（硬限）；工程软限 ≤ 1.85MB |
| 参考基线 | STEP+BREP 全量 = wasm 12.32MB / **brotli 2.717MB** → 分包 2771KB **上传被拒** |
| 参照下限 | BREP-only = wasm 5.28MB / **brotli 1.543MB** → 分包 1662KB **通过** |
| 需要削减 | STEP 增量需从 **约 1.17MB br 降到约 0.3MB br**（报告 §24：砍掉 60-70%） |

---

## 2. 关键测量一：TKDESTEP 的实际链接占用

用 **wasm-ld link map**（`ministep-linkmap.sh` + `analyze-link-map.py`）精确统计：

```
TKDESTEP.a 总量: 23.96 MB / 1735 成员
被拉入 wasm  : 20.22 MB / 1674 成员（占档案 84.4%）
```

**结论**：dispatch 表让**几乎整个 TKDESTEP 被拉入链接**（84.4%）——
这解释了为什么普通 DCE 无效：链接器认为它们都被引用。

| 分组 | 被拉入 | 占拉入 |
|---|---|---|
| RWStep\* 实体读/写器 | 11.42 MB | 56.5% |
| Step\* 实体数据类 | 5.26 MB | 26.0% |
| STEPControl\* / StepTo\* | 1.62 MB | 8.1% |
| 其他 | 1.92 MB | 9.5% |

---

## 3. 关键测量二：dispatch 是「表 + switch」，可脚本化裁剪

OCCT V8 的实际结构（三份文件）：

```
RWStepAP214_ReadWriteModule.cxx  (16254 行)
  ├─ initializeTypenums(theTypenums)   ← 实体名 → case 号（数据表 Bind）
  ├─ initializeTypeshor(theTypeshor)   ← 短名 → case 号
  ├─ ReadStep(CN)   switch(CN)，1397 个 case 块（700 唯一实体号）
  └─ WriteStep(CN)  同号 switch
RWStepAP214_GeneralModule.cxx    (8563 行)
  └─ NewEntity(CN)  switch(CN)，630 个 case 块
StepAP214_Protocol.cxx           ← 不直接引用读器（改表 + switch 即可令读器 DCE）
```

case 块形态（读器族名可从类名解析）：

```cpp
case N: {
  DeclareAndCast(StepVisual_AnnotationCurveOccurrence, anent, ent);
  RWStepVisual_RWAnnotationCurveOccurrence tool;   // ← 族 = Visual
  tool.ReadStep(data, num, ach, anent);
}
break;
```

→ **裁剪 = 删表项 + 删对应 case 块 → 读器类失去引用 → gc-sections/wasm-opt 剔除**。
已实现为 codemod：`ministep-prune.py`（支持 `--drop 族列表`、`--dry-run`、`--report`）。

---

## 4. 实验：裁剪 5 个「与几何无关」族

裁剪族：`Visual, Kinematics, FEA, DimTol, Element`（视觉/运动学/有限元/尺寸公差/单元）

| 文件 | 原有 | 删除 |
|---|---|---|
| ReadStep/WriteStep case 块 | 1392 | 578（290 个唯一实体号） |
| 实体表 Bind 条目 | — | 369 |
| NewEntity case 块 | 616 | 273 |

### 结果

**（a）`-O3` 链接档（与裁剪前同档比较）**

| 版本 | raw wasm | 变化 |
|---|---|---|
| 裁剪前 | 13,594,947 B | — |
| 裁剪后 | 12,629,788 B | −965,159 B（−7.1%） |
| 裁剪后 brotli q11 | 2,663,028 B（2.54MB） | 约省 0.2MB |

**（b）`-Oz` 链接档（最佳组合）**

| 版本 | raw wasm | brotli q11 |
|---|---|---|
| 裁剪前 `-Oz` | 12,318,748 B | 2,717,109 B（2.59MB） |
| **裁剪后 `-Oz`** | **11,589,390 B** | **2,645,785 B（2.52MB）** |
| 差值 | −729,358 B（−5.9%） | **−71,324 B（仅 −0.07MB）** |

> 与分包限对比：2.52MB br + glue 0.15MB ≈ **2.67MB 分包**，仍**超 2MB 硬限约 0.6MB**。

### 重要旁证

同一实验暴露出：**`-O3` → `-Oz` 的链接档位差异（1.28MB raw / 0.14MB br）比实体裁剪更有效** ——
体积主控因素是 **wasm-opt/binaryen 的全局优化**，而非源级实体数量。

---

## 5. 结论与判读

**MiniSTEP 实体裁剪的边际收益远低于预期**：

- 砍掉 **41% 的实体**（31% 的已拉入字节）→ 只减 **5.9% 的 wasm**、**仅 0.07MB 的 br（`-Oz` 档）**
- 需要削减的是 **约 0.9MB br**（从 2.72 → 1.8），实测只拿到 **0.07MB**（差 13 倍）
- 外推：即便把读器裁到极限（只留几何/拓扑闭包），按同一边际率估计也只能再拿 ~0.1-0.3MB
  → **单 WASM 仍会停在 ~2.2-2.4MB，超 2MB 硬限**

**根本原因**：STEP 的 7.04MB raw 增量并不主要来自「可裁剪的实体读器」，
而是来自 **传输引擎（StepToTopoDS/StepToGeom）+ 实体类型体系（Step\* 类的 RTTI/类型注册）
+ ShapeFix 治愈链** —— 这些是 STEP→TopoDS 的必需路径，删实体不会让它们消失。

---

## 6. 后续可选路线（供决策）

| 路线 | 说明 | 评估 |
|---|---|---|
| P0 `wasm-split` | 后链接拆分 | ❌ **iOS 实测不成立**（mutable global 不暴露） |
| P2 MiniSTEP 单 WASM | 裁实体闭包 | ⚠️ **实测收益不足**（本报告） |
| P3 独立轻量 STEP frontend → 中性 IR → BREP-only OCCT | 彻底替换 TKDESTEP | 改动最大；但**理论上是唯一能把 STEP 侧压到 0 依赖的路** |
| 服务端 STEP→BREP | 需网络 | ❌ 与离线要求冲突 |
| 产品折中 | 例：按平台/按文件类型限定能力 | 需产品决策 |

**建议**：若要保住「离线 + 完整 STEP」，应立项评估 **P3**（先做可行性 spike：
用最小 frontend 只解析盒/圆柱/旋转体等原始实体，验证 IR → OCCT BRep 的构造路径）；
若可接受产品折中，则明确「STEP 相关能力」的边界（例如仅 BREP 离线、STEP 走其他形态）。

---

## 7. 复现

```bash
# 1) 体积构成测量（link map）
wsl -d Ubuntu -- bash -l mvp/occt-trim/scripts/ministep-linkmap.sh

# 2) 裁剪 + 增量重编 + 重链接 + 体积
wsl -d Ubuntu -- bash -l mvp/occt-trim/scripts/ministep-experiment.sh
#    可选：--drop Basic,Geom,... 自定义裁剪族

# 3) 回滚 OCCT 子模块改动
wsl -d Ubuntu -- bash -l mvp/occt-trim/scripts/ministep-experiment.sh --revert
```
