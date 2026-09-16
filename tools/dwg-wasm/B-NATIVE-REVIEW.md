# B-native 难度复核（直接用 LibreDWG 文档模型提取几何）

> 回答提问：**「直接使用 LibreDWG 做提取和适配，难度有多高？到底要不要做，还是接受仅几何线框？」**
> 结论在前，证据在后。所有 API/结构体结论均在 `~/libredwg-src` 实测，不是推测。

## 1. 结论

| 问题 | 结论 |
|---|---|
| 技术可行性 | **可行且核心遍历已跑通**：本目录的 `blockstats` 探针只用**公开 API** 就遍历了 141 个 DWG 的模型空间 + 全部块，0 失败 |
| 代码量 | 约 **900–1,200 行 C**（在现有 harness 里做，不是重写集成） |
| 工期 | 约 **1–2 周**（含单测与真实图纸调优），比原方案 B 多 |
| 收益 | **决定性**：块/标注/填充轮廓可见；不再丢 DXF writer 的 ~10%；去掉 3.3x 文本膨胀与「目标版本降级写空 ENTITIES」的坑 |
| 代价/风险 | OCS/嵌套变换、HATCH 边界子类型、SPLINE 退化、版本差异（需 ownerhandle 回退） |
| **无解的部分** | **TEXT/MTEXT 字形**（LibreDWG 不含字体）与 **3DSOLID/ACIS 3D**（LibreDWG 不三角化）——见 §5 |

**推荐：分层落地。** 先按方案 B 打通全链路（同一 pkg-dwg / worker / bridge，1–2 天），
再用 B-native **只替换 harness 的 C 提取层**（把「写 DXF 文件」换成「直接输出线段桶」），
集成层、错误处理、超时保护、日志埋点全部不动。这样能用真实图纸先验证观感，再决定投入，
而不是先花 1–2 周盲做。

## 2. 为什么 B-native 不是「重写」

方案 B 与 B-native 的**集成层完全相同**，差异只在 `tools/dwg-wasm/dwg2dxf-wasm.c` 这个 C 文件内部：

```
B        : DWG bytes → [C: dwg_read_file → dwg_write_dxf → 读回文本] → DXF 文本 → parseDXF → 线段
B-native : DWG bytes → [C: dwg_read_file → 遍历模型空间+块 → 线段/点桶] → 线段 →（跳过 parseDXF）
```

因此：`pkg-dwg` 分包、`dwg-worker.js`、`core/dwg-bridge.js`、`viewer` 的 dwg 分支、错误翻译、
超时/体积保护、`load.ok` 埋点——**B 与 B-native 共用**。回滚方式也不变。
B-native 的真正增量只有「C 里多遍历几类实体」+「JS 侧少一步 parseDXF」。

## 3. API 就绪度（实测）

**公开结构体（`include/dwg.h`，字段可直接读）**：
`Dwg_Entity_LINE`(2531)、`Dwg_Entity_INSERT`(2343)、`Dwg_Entity_SPLINE`(2909, 含
`degree`/`knots`/`ctrl_pts`/`fit_pts`/`rational`)、`Dwg_Entity_HATCH`(3992, 含 `num_paths`/`paths`)、
`Dwg_Entity_LWPOLYLINE`(5284)、`Dwg_Entity_DIMENSION_*`(2597+, 经 `DIMENSION_COMMON` 含 `block`)。

**公开遍历 API**：
- `dwg_model_space_object(Dwg_Data*)` / `dwg_model_space_ref(Dwg_Data*)`
- `get_first_owned_entity(const Dwg_Object*)` / `get_next_owned_entity(...)`（`dwg.h:11614-11615`，**public**）
- `dwg_getall_<TYPE>(Dwg_Object_Ref *blockHdr)`（`dwg_api.h` 的 `DWG_GETALL_ENTITY` 宏，返回 NULL 结尾数组）
- `dwg_ent_insert_get_block_header/ins_pt/scale/rotation/extrusion`、`dwg_ent_text_get_*`、`dwg_ent_spline_get_degree` 等

**可直接复用的几何工具（`src/geom.h`，已 `EXPORT`）**：
- `transform_OCS` / `transform_OCS_2d` —— **任意轴算法**（extrusion→OCS），B-native 里最容易写错的一块
- `arc_split`

**需要自己写的**：NURBS/de Boor 求值（LibreDWG 只有 NURBSURFACE 对象，没有样条求值器）、
3x3/4x4 变换合成、HATCH 边界子类型解析。

**核心遍历已验证**：`blockstats.c`（本目录）用上述公开 API 完成了「模型空间 + 每个 INSERT 的块 + 每个 DIMENSION 的匿名块 + 全文件块定义」的完整遍历，141 个 DWG 全部成功。

## 4. 块内几何的量化（141 个上游 DWG）

| 指标 | 值 |
|---|---|
| 模型空间实体（= 今天 parseDXF 能看到的） | **1,389** |
| 模型空间 INSERT 的块内实体（1 层展开） | **33,237** |
| 模型空间 DIMENSION 的块内实体（1 层展开） | 1,387 |
| 全部块定义实体 | 56,634 |
| 1 层展开后 | 36,013（**+2,493%**） |

**但必须看分布，不能只看总量**（总量被 `2018/Dynblocks.dwg` 一个文件主导）：

- 141 个文件里只有 **24 个**含 INSERT/DIMENSION；**117 个是无块的单实体夹具** → B-native 对它们零增益；
- 13 个文件的块内几何超过模型空间；11 个文件比值 > 2；
- 中位数比值 = 0（因为大多数文件无块）。

**所以本语料无法给出「真实图纸能多渲染多少」的数字**（`RESULTS.md` 已记录该限制）。
方向性结论是确定的：`Dwgblocks` 类图纸里 47,057 个实体在块内、模型空间只有 117 个 —— 真实工程图
（图框/标题栏/标准件/符号全是块）会呈现「**B 几乎空白，B-native 能看出图**」的差别。
若要看真实数字，需要先解决计划 §7.4 的**真实 DWG 语料**问题。

## 5. 明确无法通过 B-native 解决的部分

| 项 | 情况 |
|---|---|
| **TEXT / MTEXT / ATTRIB / DIMENSION 的文字** | LibreDWG **不含任何字形**：`programs/dwg2SVG.c` 是把 `<text font-family="Arial">` 交给 SVG 渲染器的（`dwg2SVG.c:249-278`）。要显示文字必须自己提供字形，三条路：(a) ASCII 单线字体（Hershey/simplex，约 30–60 KB）→ 英文/数字可读，中文不行；(b) 主线程 canvas2D 生成文字纹理图集 → 中文可行但要改渲染层，且 CJK 字体文件 3–10 MB 与分包预算冲突；(c) 只画占位框。**国内图纸大量靠中文标注传意，(a) 基本不够** |
| **3DSOLID / ACIS / BODY / REGION** | LibreDWG 不做 ACIS 三角化 → B-native 同样只能给线框或什么都没有 |
| **IMAGE / PDFUNDERLAY / WIPEOUT** | 需要位图解码头，与几何提取无关，不在任何一条路线内 |
| **文字以外的标注几何** | DIMENSION 的箭头/尺寸线/延伸线在匿名块里，**B-native 可以拿到**（已实测 `DIMENSION_COMMON.block` 可解析，130–170 个 DIMENSION 指向 1,387 个实体） |

## 6. 工作量分解（B-native）

| 模块 | 行数 | 风险 |
|---|---|---|
| LINE/ARC/CIRCLE/ELLIPSE/LWPOLYLINE/POLYLINE/POINT/SOLID/3DFACE 直出 | ~150 | 低 |
| bulge → 圆弧细分（可移植 `dxf-parser.js` 现有算法） | ~60 | 低 |
| INSERT：变换合成（ins_pt/scale/rotation/extrusion，复用 `transform_OCS`）+ 递归嵌套 + MINSERT 阵列 | ~230 | **中**（OCS 与嵌套方向） |
| SPLINE：de Boor 求值（degree/knots/ctrl_pts/rational） | ~100 | 中（退化/闭合/周期） |
| HATCH：边界路径（line/arc/ellipse/spline 子类型）→ 闭合轮廓（只画线不填充） | ~90 | 中 |
| DIMENSION：解析匿名块 + 复用 INSERT 变换 | ~70 | 中 |
| MLINE / LEADER / XLINE / RAY / 3DLINE | ~130 | 低 |
| 输出协议（线段桶 + 图层/实体元数据 + bbox + 计数） | ~80 | 低 |
| 保护与诊断（深度上限、实体上限、超时、错误码） | ~80 | 低 |
| 纯 Node 单测 + golden（复用现有 `tools/unit-test.cjs` 与黄金样例） | ~150 | 低 |
| **合计** | **~1,140** | — |
| TEXT 真字形 | 另计 | **高**（见 §5） |

## 7. 与方案 C 的关系（为什么 C 不该做）

方案 C 是「在 `parseDXF` 上补 INSERT/TEXT/HATCH」。它**上限更低**：仍然要吃 LibreDWG DXF writer
的输出（~10% 损失、3.3x 文本膨胀、目标版本写空 ENTITIES 的坑），而且要自己实现 DXF 的
INSERT/块表/变换。走 B-native 等于**把同样的工作量搬到更干净的输入上**，并且顺带修掉上面三个坑。
所以：**方案 C 不做，要做就做 B-native。**

## 8. 待确认

1. 路径：`B → 增量 B-native` / `直接 B-native` / `只要 B（接受仅几何线框）`。
2. 文字是否纳入范围：`不做` / `只做 ASCII 单线字体` / `做中文（主线程纹理，需改渲染层 + 字体体积评估）`。
3. 是否需要先补**真实 DWG 语料**（计划 §7.4）再定观感目标 —— 目前语料无法代表真实图纸。
