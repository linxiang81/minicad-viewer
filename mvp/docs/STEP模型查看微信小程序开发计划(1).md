# 微信小程序 STEP / STL 模型查看器开发计划

> **项目代号**：MiniCAD Viewer
> **目标**：在微信小程序内直接打开聊天中收到的 .step / .stp / .stl 文件，渲染 3D 模型并支持交互测量
> **核心约束**：纯客户端运行，不依赖任何服务器进行解析或渲染
> **文档版本**：v1.0（2025）
> **目标用户**：机械工程师、工业设计师、产品经理等需要快速预览 CAD 模型的专业人群

---

## 0. 核心结论

| 维度 | 结论 |
|---|---|
| **可行性** | ✅ **完全可行**，但工程复杂度高 |
| **核心技术栈** | occt-wasm（3D STEP/STL/BREP/glTF 解析）+ `dxf` 库（2D DXF 解析）+ three.js / three-platformize（3D 渲染）+ WXWebAssembly |
| **支持的文件格式** | ✅ 3D：STEP / STP / STL / BREP / glTF；✅ 2D：DXF；❌ DWG / IGES 暂不支持 |
| **最大技术风险** | OCCT WASM 体积极限精简（需做到 2MB 以内才能塞进单包）|
| **预计总工作量** | 资深 1 人 / 8-10 周（不含苹果审核） |
| **关键路径** | 阶段 0 技术验证（POC）→ 阶段 1 MVP（3D + 2D）→ 阶段 2 测量功能 → 阶段 3 显示模式 → 阶段 4 性能打磨 |

---

## 1. 需求规格说明

> 本章节为项目的**单一需求来源（Single Source of Truth）**，所有设计、开发和验收均以本章节为基准。
> 需求变更必须经过正式评审后更新本章节。

### 1.1 项目背景

在工业制造、机械设计、建筑 BIM 等领域，工程师频繁通过微信等即时通讯工具接收、分享、讨论 CAD 模型文件（.step / .stp / .stl）。当前痛点：

1. **现有工具链断裂**：用户收到文件后，必须切换到 PC 端，打开专业 CAD 软件（SolidWorks、CATIA、AutoCAD 等）才能查看
2. **移动端方案缺失**：AutoCAD Mobile 等海外 App 在国内访问困难，且需要付费订阅
3. **隐私顾虑**：将含商业机密的几何文件上传到云端解析，存在合规与泄密风险
4. **沟通效率低**：客户、供应商之间讨论模型时无法快速预览具体细节

**本项目目标**：打造一款纯客户端（无服务器依赖）的微信小程序，让用户在手机上即可直接打开聊天中收到的 CAD 模型文件，完成基础查看与几何测量。

### 1.2 用户画像

| 角色 | 占比（预估） | 核心诉求 | 使用场景 |
|---|---|---|---|
| **机械工程师** | 40% | 快速查看零件几何、关键尺寸 | 客户发来图档后初步评审 |
| **工业设计师** | 20% | 查看外观造型、模型比例 | 移动端展示设计稿给同事/客户 |
| **采购 / 业务** | 25% | 验证供应商发来的零件是否符合预期 | 收单后核对几何形状 |
| **学生 / 个人爱好者** | 10% | 学习 3D 建模、查看开源模型 | 课堂或兴趣场景 |
| **销售 / 售前** | 5% | 现场展示产品三维结构 | 拜访客户时讲解方案 |

### 1.3 用户故事（User Stories）

```
US-1 (P0)  作为机械工程师
           当我收到客户发来的 .stp 文件
           我希望在微信内直接打开查看
           以便快速评估零件是否可用

US-2 (P0)  作为采购人员
           当我打开供应商发来的模型
           我希望能旋转、缩放查看各个角度
           以便确认关键面和孔位

US-3 (P1)  作为设计师
           当我向客户展示模型时
           我希望能切换到线框模式
           以便展示几何拓扑结构

US-4 (P1)  作为工程师
           当我看到一根边缘
           我希望能点击该边并显示长度
           以便快速核对该尺寸是否正确

US-5 (P2)  作为质量检查员
           当我需要核对零件规格
           我希望能测量面与面之间的距离
           以便验证公差

US-6 (P2)  作为所有用户
           在无网络环境下（如地铁、工厂车间）
           我希望仍能使用查看功能
           以便不依赖网络工作
```

### 1.4 功能需求

#### 1.4.1 文件输入（F1-F3）

**支持的文件格式矩阵**（基于 occt-wasm v5 + dxf 库）：

| 格式 | 后缀 | 类型 | 优先级 | 验收标准 |
|---|---|---|---|---|
| **.stp** | .stp | 3D CAD | **P0** | 用户在聊天中长按 → 用 XXX 打开 → 直接进入 3D 查看器 |
| **.step** | .step | 3D CAD | **P0** | 通过应用内"从聊天选择"入口打开（iOS MimeType 限制）|
| **.stl** | .stl | 3D 网格 | **P0** | 同 .stp，从聊天或应用内打开均可 |
| **.dxf** | .dxf | 2D 平面 | **P1** | 用户从聊天或应用内打开 → 2D 平面图查看（线段、圆、弧、多段线、文本）|
| **.brep** | .brep | 3D CAD | P2 | OCCT 原生格式，仅支持应用内选择（不在 supportedMaterials 列表）|
| **.gltf / .glb** | .gltf / .glb | 3D 通用 | P2 | 通过 three-platformize 直接加载 glTF |
| **.dwg** | .dwg | 2D/3D CAD | ❌ **不支持** | welcome 页提示"暂不支持 DWG，请用 AutoCAD 另存为 DXF 后打开" |
| **.iges / .igs** | .iges / .igs | 3D CAD | ❌ **不支持** | occt-wasm 明确排除 TKDEIGES 模块 |

**功能需求条目**：

| 编号 | 需求 | 优先级 | 验收标准 |
|---|---|---|---|
| **F1.1** | 支持从微信聊天打开 .stp 文件 | P0 | 用户在聊天中长按 → 用 XXX 打开 → 直接进入 3D 查看器 |
| **F1.2** | 支持从微信聊天打开 .step 文件 | P0 | 通过应用内"从聊天选择"入口打开（iOS 限制）|
| **F1.3** | 支持从微信聊天打开 .stl 文件 | P0 | 同 F1.1/F1.2 |
| **F1.4** | 支持应用内选择本地文件 | P0 | 通过"打开文件"按钮调用 `wx.chooseMessageFile` / `wx.chooseMediaFile` |
| **F1.5** | 支持打开 DXF 2D 平面图 | P1 | 进入 2D 查看器（独立页面），支持缩放 / 平移 / 选线显示长度 |
| **F1.6** | 自动识别文件类型并路由到对应查看器 | P0 | .step/.stp/.stl/.brep → 3D 查看器；.dxf → 2D 查看器；不支持的格式 → 友好提示 |
| **F1.7** | 显示文件元信息（文件名、大小、格式类型、来源）| P1 | 顶部信息栏展示 |
| **F1.8** | 支持最近打开文件列表（仅本地记录）| P2 | 最多保留 10 条记录 |
| **F1.9** | 支持拖入 PC 端文件（基础库 ≥ 3.7.6）| P3 | PC 微信端支持拖入触发 reLaunch |
| **F1.10** | 不支持的格式（DWG/IGES/...）友好提示 | P1 | 显示"DWG 暂不支持，建议转 DXF / 建议转 STEP"等引导 |

#### 1.4.2 模型渲染（F4-F6）

| 编号 | 需求 | 优先级 | 验收标准 |
|---|---|---|---|
| **F2.1** | 3D 网格化渲染（默认）| P0 | 显示实体表面，支持材质 / 光照 |
| **F2.2** | 旋转（OrbitControls 拖拽）| P0 | 单指 / 鼠标左键拖动 |
| **F2.3** | 缩放（OrbitControls 滚轮 / 双指）| P0 | 双指捏合 / 鼠标滚轮 |
| **F2.4** | 平移（OrbitControls 右键 / 双指拖）| P0 | 鼠标右键 / 双指拖动 |
| **F2.5** | 自动框选适配（Fit to View）| P0 | 打开模型时自动调整视野 |
| **F2.6** | 标准视图切换：正视 / 俯视 / 侧视 / 等轴 | P1 | 工具栏 4 个按钮 |
| **F2.7** | 网格地面（Grid）| P2 | 可开关的辅助参考面 |

#### 1.4.3 显示模式（F7-F9）

| 编号 | 需求 | 优先级 | 验收标准 |
|---|---|---|---|
| **F3.1** | 着色模式（Shaded）| P0 | 默认显示模式 |
| **F3.2** | 线框模式（Wireframe / Skeleton）| P1 | 仅显示所有边，无填充 |
| **F3.3** | 着色 + 线框混合模式 | P1 | 实体填充 + 边线 |
| **F3.4** | 隐藏面 / 透明模式 | P2 | 可指定透明度 |
| **F3.5** | 显示模式快捷键 | P2 | W / S 切换等 |

#### 1.4.4 几何测量（F10-F13）

| 编号 | 需求 | 优先级 | 验收标准 |
|---|---|---|---|
| **F4.1** | 选中单条边 → 显示该边长度 | P1 | 点击边 ≤ 200ms 显示数值 |
| **F4.2** | 选中边后高亮该边（变色 / 加粗）| P1 | 高亮颜色与未选中边对比明显 |
| **F4.3** | 选中边后显示：长度 + 类型（直线 / 圆弧 / B 样条）+ 端点坐标 | P1 | 信息面板三行展示 |
| **F4.4** | 选中后撤销选边（点击空白处）| P1 | 单击空白处恢复 |
| **F4.5** | 测量精度符合 OCCT 计算结果 | P1 | 与 SolidWorks 测量结果误差 < 0.1% |
| **F4.6** | 选中面 → 显示该面面积 | P2 | 信息面板显示 |
| **F4.7** | 选中实体 → 显示总体积 | P2 | 信息面板显示 |
| **F4.8** | 测量两点距离（手动选起点和终点）| P2 | 工具栏触发 |
| **F4.9** | 测量结果支持单位切换（mm / cm / inch）| P2 | 设置项可切换 |
| **F4.10** | 测量结果可复制 / 分享给微信好友 | P2 | 弹起微信分享面板 |

#### 1.4.5 用户体验（F14-F16）

| 编号 | 需求 | 优先级 | 验收标准 |
|---|---|---|---|
| **F5.1** | 解析进度条（带阶段提示）| P0 | "读取中 10% / 解析中 50% / 网格化 80% / 完成 100%" |
| **F5.2** | 错误友好提示 | P0 | OCCT 内部异常 → 翻译为中文用户可读信息 |
| **F5.3** | 暗色 / 亮色主题 | P2 | 跟随系统设置，可手动覆盖 |
| **F5.4** | 多语言（简中 / 英文）| P3 | 至少支持简中 |
| **F5.5** | 首次使用引导 | P2 | 3 步引导页说明基本操作 |

### 1.5 非功能需求

#### 1.5.1 性能需求（NFR-P）

| 编号 | 指标 | 目标值 | 测量方法 |
|---|---|---|---|
| NFR-P1 | 冷启动到首页可见 | ≤ 2 秒 | 微信开发者工具 Performance |
| NFR-P2 | 打开 .stp → 首屏渲染（5MB 文件）| ≤ 8 秒 | 用户感知测试 |
| NFR-P3 | 打开 .stp → 首屏渲染（30MB 文件）| ≤ 60 秒 | 用户感知测试 |
| NFR-P4 | 旋转 / 缩放帧率 | ≥ 30 FPS | 帧率监测 |
| NFR-P5 | 打开后内存占用峰值 | ≤ 500 MB | iOS Xcode Instruments / Android Profiler |
| NFR-P6 | 主包下载大小（首屏）| ≤ 2 MB | 微信开发者工具 |
| NFR-P7 | 总包下载大小（含 OCCT）| ≤ 30 MB | 微信开发者工具 |

#### 1.5.2 兼容性需求（NFR-C）

| 编号 | 平台 | 最低版本 |
|---|---|---|
| NFR-C1 | iOS 微信 | 8.0.0+（早期版本无法处理 .stp 文件）|
| NFR-C2 | Android 微信 | 7.0.22+（supportedMaterials 起始版本）|
| NFR-C3 | 基础库版本 | 2.14.3+（supportedMaterials API）|
| NFR-C4 | iOS 系统 | iOS 14+ |
| NFR-C5 | Android 系统 | Android 8.0+ |
| NFR-C6 | 设备性能 | 内存 ≥ 3GB（避免小内存设备 OOM）|

**文件格式兼容矩阵**：

| 格式 | 解析 | 渲染 | 测量 | 来源 |
|---|---|---|---|---|
| .step / .stp | ✅ occt-wasm | ✅ three.js | ✅ 边长 / 面积 / 体积 | 1.0 MVP |
| .stl | ✅ occt-wasm | ✅ three.js | ⚠️ 仅体积（无拓扑边）| 1.0 MVP |
| .brep | ✅ occt-wasm | ✅ three.js | ✅ 边长 / 面积 / 体积 | V1.1 |
| .dxf | ✅ dxf 库 | ✅ SVG | ⚠️ 仅线段长度 / 面积 | V1.1 |
| .gltf / .glb | ✅ three.js 原生 | ✅ three.js | ❌ 无 CAD 拓扑 | V1.2 |
| **.dwg** | ❌ | ❌ | ❌ | 不在路线图（引导转 DXF）|
| **.iges** | ❌ | ❌ | ❌ | 不在路线图（occt-wasm 不支持）|

#### 1.5.3 安全与隐私需求（NFR-S）

| 编号 | 需求 |
|---|---|
| NFR-S1 | **模型文件不离开用户设备**（硬性需求，核心约束）|
| NFR-S2 | 不收集用户上传的模型内容 |
| NFR-S3 | 不上传任何分析数据（崩溃日志可匿名上报）|
| NFR-S4 | 不获取用户敏感权限（位置、通讯录、麦克风等）|
| NFR-S5 | 解析过程在 Worker 线程，失败时不污染主线程 |
| NFR-S6 | 关闭页面时立即释放 WASM 实例，避免内存泄漏 |

#### 1.5.4 可靠性需求（NFR-R）

| 编号 | 指标 | 目标值 |
|---|---|---|
| NFR-R1 | 解析失败容错 | 显示友好错误，不崩溃主程序 |
| NFR-R2 | 打开超大文件（> 50MB）| 提示用户并拒绝（保护设备） |
| NFR-R3 | 解析过程可取消 | 用户可中断解析 |
| NFR-R4 | 多次开关不内存泄漏 | 连续开关 20 次后内存 < 初始 1.5 倍 |

#### 1.5.5 可维护性需求（NFR-M）

| 编号 | 需求 |
|---|---|
| NFR-M1 | OCCT 编译配置通过 yaml 管理，便于升级 OCCT 版本 |
| NFR-M2 | 业务层与渲染层解耦（Core / Render 目录分离）|
| NFR-M3 | 关键模块有单元测试（解析、边长计算、测量）|
| NFR-M4 | 错误信息统一通过 logger 输出，便于排查 |

### 1.6 数据需求

#### 1.6.1 输入数据

| 数据 | 格式 | 大小限制 | 来源 |
|---|---|---|---|
| STEP 文件 | 文本格式，遵循 ISO 10303-21 | ≤ 30 MB | 微信聊天 / 本地 |
| STP 文件 | 同上 | ≤ 30 MB | 微信聊天 / 本地 |
| STL 文件 | ASCII 或二进制 | ≤ 30 MB | 微信聊天 / 本地 |

#### 1.6.2 输出数据

| 数据 | 格式 | 用途 |
|---|---|---|
| 3D 网格 | Float32Array（顶点+法向量）+ Uint32Array（索引）| 渲染 |
| 边元数据 | EdgeInfo[]（id / length / type / endpoints / meshRange）| 测量 |
| 面元数据 | FaceInfo[] | 测量 / 后续扩展 |
| 包围盒 | { min, max: [x, y, z] } | 视野适配 |
| 测量结果 | { type, value, unit, sourceEdgeId } | 显示 / 分享 |

#### 1.6.3 持久化数据

| 数据 | 存储位置 | 用途 |
|---|---|---|
| 用户偏好（主题 / 单位）| wx.storage | 跨会话记忆 |
| 最近打开文件列表（仅元信息，不含文件内容）| wx.storage | 快速访问 |

### 1.7 业务规则

| 编号 | 规则 |
|---|---|
| BR-1 | 用户上传的模型文件**不会**被上传到任何服务器 |
| BR-2 | 解析失败的模型，错误信息**不暴露** OCCT 内部异常细节 |
| BR-3 | 超过 30MB 的文件**不解析**，仅提示"文件过大" |
| BR-4 | 微信聊天打开仅识别 `.stp` 后缀（iOS 限制），`.step` 走应用内入口 |
| BR-5 | 解析过程必须在 Worker 线程，不阻塞 UI 响应 |
| BR-6 | 关闭页面或切换文件时，必须释放旧 WASM 实例 |

### 1.8 接口需求

#### 1.8.1 微信小程序系统能力

| API | 用途 | 必需 / 可选 |
|---|---|---|
| `wx.chooseMessageFile` | 用户主动选择聊天文件 | 必需 |
| `wx.getFileSystemManager` | 读取聊天文件 | 必需 |
| `wx.preDownloadSubpackage` | 预下载 OCCT 分包 | 必需 |
| `Worker` | 解析线程 | 必需 |
| `WXWebAssembly` | 加载 OCCT WASM | 必需 |
| `wx.canvas` (type="webgl") | 3D 渲染 | 必需 |
| `wx.getStorage` / `setStorage` | 偏好持久化 | 可选 |
| `wx.preloadSkylineView` | 性能优化 | 可选 |

#### 1.8.2 内部接口

```typescript
// 文件接收接口
interface FileReceiver {
  receiveFromChat(query: ChatOpenQuery): Promise<ArrayBuffer | null>
  pickFromLocal(): Promise<ArrayBuffer | null>
}

// 模型解析接口（Worker 暴露给主线程）
interface ModelParser {
  parseSTEP(buffer: ArrayBuffer): Promise<ParsedModel>
  parseSTL(buffer: ArrayBuffer): Promise<ParsedModel>
  getEdgeInfo(edgeId: number): Promise<EdgeInfo>
  getFaceInfo(faceId: number): Promise<FaceInfo>
  dispose(): void
}

// 选择管理接口
interface SelectionManager {
  selectEdge(edgeId: number): void
  clearSelection(): void
  onSelectionChange(callback: (selected: Selection | null) => void): void
}
```

### 1.9 验收标准

#### 1.9.1 阶段验收（每个阶段结束需通过）

| 阶段 | 验收项 | 验证方式 |
|---|---|---|
| 阶段 0 | OCCT WASM ≤ 2MB；WXWebAssembly 可加载 | 真机测试 |
| 阶段 1 | 5MB .stp 8 秒内首屏；30MB 不崩溃 | 真机测试 |
| 阶段 2 | 边长测量精度误差 < 0.1% | 与 SolidWorks 对比 |
| 阶段 3 | 4 种显示模式均可用 | 真机测试 |
| 阶段 4 | 微信审核通过 + 灰度正常 | 上线后监控 |

#### 1.9.2 关键质量指标（KPI）

- **功能完整性**：上述 P0 需求 100% 覆盖
- **代码覆盖率**：核心模块（解析、测量）≥ 70%
- **崩溃率**：< 0.1%（DAU）
- **用户满意度**：试用后 7 日留存 ≥ 30%

### 1.10 需求优先级矩阵

| 优先级 | 含义 | 必须交付 |
|---|---|---|
| P0 | MVP 必须有，否则产品不可用 | 阶段 1 |
| P1 | 重要功能，影响产品竞争力 | 阶段 2-3 |
| P2 | 增值功能，有则更好 | 阶段 3-4 |
| P3 | 锦上添花，看时间预算 | 视情况 |

### 1.11 假设与约束

#### 1.11.1 业务假设

- A1：用户收到的 .stp 文件通常是工业标准格式（AP203 / AP214）
- A2：用户主要关注**查看和测量**，不要求编辑
- A3：用户对精度的要求以"参考"为主，非"出图级"精度
- A4：30MB 以内能覆盖 80%+ 的中小型零件模型

#### 1.11.2 技术约束

- C1：**不允许使用任何服务器**进行解析和渲染（用户硬性要求）
- C2：必须遵守微信小程序包大小限制（主包 2MB / 总包 30MB）
- C3：必须使用微信支持的标准 API（不支持私有接口）
- C4：OCCT 是 LGPL-2.1 许可，WASM 形式分发需保留开源并提供用户替换能力
- C5：依赖 OCCT BRep 拓扑结构，无法绕过（边长测量本质需求）

#### 1.11.3 范围边界

**包含**：
- ✅ **3D 格式**：STEP / STP / STL（V1.0）、BREP（V1.1）
- ✅ **2D 格式**：DXF（V1.1，独立 2D 查看器）
- ✅ **通用格式**：glTF / glb（V1.2，直接 three.js 加载）
- ✅ 3D 渲染与基本交互
- ✅ 边 / 面 / 体的基础测量
- ✅ Skeleton / 线框显示模式
- ✅ 离线工作

**不包含**（明确排除）：
- ❌ 模型编辑（修改几何、添加特征）
- ❌ 装配体多部件联动 / 爆炸图
- ❌ 格式转换导出（如 STEP → STL / IGES）
- ❌ 云端协作 / 评论 / 标注
- ❌ 支付 / 会员 / 商业化（暂不涉及）
- ❌ 模型搜索 / 库管理 / 历史版本
- ❌ 离线数据同步 / 跨设备同步
- ❌ VR / AR 显示
- ❌ **DWG 格式**（Autodesk 私有二进制，客户端不现实；建议用户转 DXF）
- ❌ **IGES 格式**（occt-wasm 主动排除 TKDEIGES 模块）
- ❌ **OBJ / FBX / 3MF**（V2.x 视情况支持）
- ❌ 参数化建模 / 历史回放
- ❌ 模型批注 / 标注

### 1.12 术语表

| 术语 | 含义 |
|---|---|
| OCCT | Open CASCADE Technology，开源 CAD 内核 |
| occt-wasm | andymai 维护的 OCCT v8 → WebAssembly 编译产物（~4.5MB brotli）|
| OpenCascade.js | donalffons 维护的另一个 OCCT → WASM 项目（~9MB brotli 完整版）|
| dxf | 库名（bjnortier/dxf），用于解析 DXF 2D 平面图 |
| DXF | Drawing Exchange Format，AutoCAD 2D 矢量图文件 |
| DWG | AutoCAD 原生 2D/3D 二进制格式（私有，本项目不支持）|
| IGES | Initial Graphics Exchange Specification，老式 3D CAD 交换格式 |
| BRep | Boundary Representation，几何边界表示法 |
| TopoDS | OCCT 拓扑数据结构（Shape / Edge / Face 等）|
| Tessellation | 把曲面 / 实体三角化，用于 3D 渲染 |
| Skeleton | 模型的线框表示（只显示边）|
| WXWebAssembly | 微信小程序的 WebAssembly 运行时 |
| Brotli | 压缩算法，微信服务器常用 |
| RPK | Rapid Application Package，快应用包格式（参考对比项）|
| supportedMaterials | 微信小程序支持打开聊天文件的能力声明 |

### 1.13 需求变更控制

- 所有需求变更必须填写《需求变更单》，明确：变更原因、影响范围、工作量评估
- 重大变更（影响架构 / 阶段计划）需要评审通过
- 变更后必须更新本文档对应章节
- 需求基线：
  - **v1.0**（2025 启动版本）：3D MVP（STEP/STP/STL + 测量）
  - **v1.1**（2025 Q4）：2D DXF 支持 + BREP/glTF 格式
  - **v2.0**（未来）：见 1.14 路线图

**v1.0 → v1.1 变更记录**：

| 变更项 | v1.0 | v1.1 | 原因 |
|---|---|---|---|
| DXF 2D 平面图 | 不包含（明确排除）| P1 引入 | 用户反馈：2D 工程图也是常见需求 |
| 1.4.1 章节 | F1.1-F1.7（仅 3D）| F1.1-F1.10（含 DXF）| 扩展格式支持 |
| 分包结构 | 3 个分包 | 4 个分包（增加 pkg-dxf）| 模块化 |
| 工作量 | 8-10 周 | 10-12 周 | 增加 2D 查看器开发 |

### 1.14 扩展格式路线图

#### 1.14.1 短期（V1.1，3 个月内）

| 格式 | 技术方案 | 工作量 | 状态 |
|---|---|---|---|
| **DXF** | `dxf` 库（bjnortier/dxf，~50-100KB）+ SVG 渲染 | 2 周 | 规划中 |
| **BREP** | occt-wasm 原生支持 | 0.5 天 | 规划中 |
| **glTF / glb** | three-platformize 原生支持 | 1 天 | 规划中 |

#### 1.14.2 中期（V2.0，6-12 个月）

| 格式 | 技术方案 | 工作量 | 备注 |
|---|---|---|---|
| **OBJ** | three-platformize 原生支持 | 1 周 | 通用 3D 格式 |
| **FBX** | three-platformize 原生支持 | 1 周 | Autodesk 通用 3D |
| **3MF** | three-platformize + 第三方解析器 | 2 周 | 3D 打印行业标准 |

#### 1.14.3 长期（V3.0+，12 个月以上）

| 格式 | 技术方案 | 工作量 | 备注 |
|---|---|---|---|
| **DWG** | LibreDWG（C 库，GPL 协议）| 4-6 周 | ⚠️ 协议风险高，体积大，需评估 |
| **DWG（商业）**| ODA DWG Direct | 4-6 周 | ⚠️ 商业授权费用高 |
| **IGES** | 切换到 OpenCascade.js（含 TKDEIGES）| 1-2 周 | OCCT 完整支持 |
| **CATIA V5/V6** | 通过 STEP 中转（已支持）| 0 | 已有能力 |
| **NX / Creo / SolidWorks 原生** | 通过 STEP 中转（已支持）| 0 | 已有能力 |

#### 1.14.4 不在路线图的格式

| 格式 | 不支持的原因 |
|---|---|
| **3D PDF** | 需要 PDF + U3D 解析链，体积庞大 |
| **JT（Siemens）** | 商业格式，需要授权 |
| **Parasolid（XT/X_T）** | Siemens 商业格式，需要授权 |
| **ACIS（SAT/SAB）** | 商业格式，需要授权 |

---

## 2. 关键技术风险（必须先确认）

| 风险 | 等级 | 验证方式 |
|---|---|---|
| **R1**：OCCT WASM 能否精简到 ≤ 2MB | 🔴 极高 | 阶段 0 跑通 OpenCascade.js 自定义构建 |
| **R2**：WXWebAssembly 能否正确加载 OCCT 这种大型 WASM | 🔴 极高 | 阶段 0 写最小 demo 实测 |
| **R3**：iOS 微信对 .step 后缀的 supportedMaterials 识别 | 🟡 高 | 真机测试 |
| **R4**：3MB WASM 初始化后内存峰值（iOS 微信 30MB 模型加载 30 次崩溃的同类问题）| 🟡 高 | 阶段 0 真机压测 |
| **R5**：大 STEP 文件解析时主线程阻塞 | 🟡 高 | 阶段 1 用 Worker 解决 |
| **R6**：选边时 raycaster 与 OCCT 边索引的映射 | 🟡 中 | 阶段 2 |
| **R7**：分包 + 首次按需加载 OCCT 时的等待体验 | 🟢 中 | 阶段 4 优化 |

---

## 3. 技术架构

### 3.1 总体架构图

```
┌─────────────────────────────────────────────────────────────┐
│ 微信聊天 ──→ supportedMaterials / chooseMessageFile        │
└──────────────────────────┬──────────────────────────────────┘
                           ↓
┌──────────────────────────────────────────────────────────────┐
│  微信小程序主包 (≤ 2MB)                                      │
│  ┌────────────────────────────────────────────────────────┐  │
│  │  UI 层                                                  │  │
│  │  - viewer 页面（3D 画布、工具栏、信息面板）              │  │
│  │  - welcome 页面（介绍 + 选文件入口）                     │  │
│  └────────────────────────────────────────────────────────┘  │
│  ┌────────────────────────────────────────────────────────┐  │
│  │  业务层                                                │  │
│  │  - model-store（Pinia-like 简易状态管理）                │  │
│  │  - selection-manager（选边高亮 + 信息）                  │  │
│  │  - tool-bar（显示模式切换、测量工具）                    │  │
│  │  - file-receiver（处理聊天打开 + 本地选择）              │  │
│  └────────────────────────────────────────────────────────┘  │
│  ┌────────────────────────────────────────────────────────┐  │
│  │  渲染层（three-platformize）                            │  │
│  │  - Scene / Camera / OrbitControls                        │  │
│  │  - EdgeMesh（mesh + edge overlay）                      │  │
│  │  - SkeletonLine（线框模式）                              │  │
│  │  - Raycaster（命中边）                                   │  │
│  └────────────────────────────────────────────────────────┘  │
└──────────────────────────────────────────────────────────────┘
                           ↓ 懒加载（分包）
┌──────────────────────────────────────────────────────────────┐
│  分包 pkg-occt-step (≤ 2MB)                                   │
│  - occt-step.wasm (brotli 压缩后约 1.5-2MB)                   │
│  - occt-step.js (Emscripten glue, ~50KB)                       │
│  - step-parser.ts (业务封装：readStep(buf) → ShapeTopology)  │
└──────────────────────────────────────────────────────────────┘
┌──────────────────────────────────────────────────────────────┐
│  分包 pkg-occt-stl (≤ 2MB)                                    │
│  - 轻量 STL 解析器（~30KB 纯 JS，不需要 OCCT）                  │
│  - STL 是纯三角网格，不需要 CAD 内核                          │
└──────────────────────────────────────────────────────────────┘
┌──────────────────────────────────────────────────────────────┐
│  分包 pkg-dxf (V1.1, ≤ 1MB)                                   │
│  - dxf 库 (bjnortier/dxf) ~50-100KB                            │
│  - DXF → SVG / Polylines 转换                                 │
│  - 2D 平面图渲染支持                                           │
└──────────────────────────────────────────────────────────────┘
┌──────────────────────────────────────────────────────────────┐
│  分包 pkg-three-renderer (≤ 2MB)                              │
│  - three-platformize (WebGL 适配)                              │
│  - OrbitControls / Raycaster / Line2                           │
└──────────────────────────────────────────────────────────────┘
```

### 3.2 关键依赖选型

| 组件 | 选型 | 理由 | 体积 |
|---|---|---|---|
| **3D CAD 解析** | **occt-wasm** (andymai) | OCCT v8 编译，~4.5MB brotli；TypeScript API 完善；3MB 砍 IGES 后满足需求 | brotli ~4.5MB |
| **2D DXF 解析** | **dxf** (bjnortier/dxf) | 纯 JS，DXF → SVG / Polylines；社区成熟 | ~50-100KB |
| **3D 渲染** | three-platformize | 微信小程序社区事实标准；799+ Star | ~500KB |
| **OCCT TypeScript 绑定** | occt-wasm 自带 | 已有完整 facade，无需自写 | - |
| **状态管理** | 自写简易 store（~50 行）| 避免引入额外库 | <5KB |
| **UI 组件** | 原生 WXML + 自写组件 | 避免引入 TDesign / Vant 等会爆体积的库 | - |
| **构建工具** | 微信开发者工具官方 | 标准选择 | - |

### 3.3 OCCT WASM 暴露的 API 清单（自定义构建 bindings）

> 下面的清单是**必须的**——少于这个无法满足需求；多于这个体积会膨胀

```yaml
# bindings.yaml
bindings:
  # === STEP 读取 ===
  - STEPCAFControl_Reader          # 读 STEP 文件
  - IFSelect_ReturnStatus           # 状态返回
  - TDocStd_Document                # 文档容器
  - Handle_TDocStd_Document         # 句柄包装
  - XCAFDoc_ShapeTool               # 提取形状
  - TDF_Label                       # 标签
  - TDF_LabelSequence               # 标签序列
  
  # === 拓扑查询 ===
  - TopoDS_Shape                    # 形状基类
  - TopoDS_Edge                     # 边
  - TopoDS_Face                     # 面
  - TopoDS_Vertex                   # 顶点
  - TopoDS_Wire                     # 线框
  - TopExp_Explorer                 # 拓扑遍历
  - TopAbs_ShapeEnum                # 类型枚举
  - TopLoc_Location                 # 位置变换
  
  # === 几何测量（核心）===
  - BRep_Tool                       # 边 / 面几何访问
  - GCPnts_UniformAbscissa          # 边长计算（曲线积分）
  - GProp_GProps                    # 几何属性
  - BRepGProp                       # 拓扑属性
  
  # === 网格化（用于渲染）===
  - BRepMesh_IncrementalMesh        # 三角化
  - TopLoc_DLoc3d                   # 局部坐标系
  
  # === STL 读取（可选）===
  - StlAPI_Reader                   # STL 读取
  - TopoDS_Compound
  
emccFlags:
  - -O3
  - -flto
  - -sDISABLE_EXCEPTION_CATCHING=1  # 关键：可省 ~45%
  - -sNO_EXCEPTIONS=1
  - -sNO_RTTI=1
  - -sINITIAL_MEMORY=64MB
  - -sALLOW_MEMORY_GROWTH=1
```

预期产物：
- `occt-step.wasm` 原始 ~8-15MB
- `wasm-opt -O4 --strip-debug` 后 ~3-5MB
- 微信服务器 brotli 压缩后 **~1.5-2MB** ✅

---

## 4. 数据流

### 4.1 打开 STEP 文件的完整流程

```
1. 用户从聊天点击 .stp 文件
   ↓
2. 微信拉起小程序（场景值 1173，forwardMaterials 含文件 path）
   ↓
3. onLoad(query) 获取 forwardMaterials
   ↓
4. wx.getFileSystemManager().readFileSync(path) 读取到 ArrayBuffer
   ↓
5. 显示"解析中"Loading 页面
   ↓
6. wx.preDownloadSubpackage({pkg: 'pkg-occt-step'}) 预下载分包
   ↓
7. Worker 线程:
   ┌─────────────────────────────────────────┐
   │ import('pkg-occt-step/step-parser')     │
   │ const parser = await initOcct()         │
   │ const shape = parser.readStep(buffer)  │
   │ const mesh = parser.tessellate(shape)   │
   │ const edges = parser.extractEdges(shape)│
   │ postMessage({mesh, edges, bbox})       │
   └─────────────────────────────────────────┘
   ↓ (30秒-2分钟，UI 实时显示进度)
8. 主线程收到 mesh + edges
   ↓
9. three.js 渲染：mesh 显示 + edge overlay（高亮可点击）
   ↓
10. 关闭 Loading，进入查看模式
```

### 4.2 选边交互流程

```
1. 用户点击 3D 画布
   ↓
2. Raycaster 拾取，命中 Edge mesh 中某条边
   ↓
3. 从命中结果读取 edgeId
   ↓
4. postMessage 给 Worker 线程：
   ┌─────────────────────────────────────┐
   │ parser.getEdgeInfo(edgeId)          │
   │   → { length, type, vertices }      │
   │ postMessage({edgeInfo})             │
   └─────────────────────────────────────┘
   ↓ (异步，<100ms)
5. 主线程显示信息面板
   - 边长：123.45 mm
   - 类型：直线 / 圆弧 / B样条
   - 端点：P1(10, 0, 0) → P2(20, 5, 0)
   ↓
6. 高亮被选中的边（黄色 / 红色）
```

### 4.3 Skeleton 模式切换

```
1. 用户点击工具栏"线框"按钮
   ↓
2. 隐藏 meshLayer，添加 skeletonLine
   - 每个 edge → Line2 / LineSegments
   - 可选：每个 face 显示网格边框
   ↓
3. 重新计算边长数据（worker 中执行）
```

---

## 5. 核心数据结构

```typescript
// 解析后的模型数据
interface ParsedModel {
  metadata: {
    sourceFile: string          // 'part.step'
    fileSize: number
    parseDuration: number      // ms
    format: 'STEP' | 'STL'
  }
  
  mesh: {
    positions: Float32Array     // 顶点坐标
    normals: Float32Array       // 法向量
    indices: Uint32Array        // 三角面索引
  }
  
  topology: {
    bbox: { min: Vec3, max: Vec3 }
    edges: EdgeInfo[]           // 边的元数据
    faces: FaceInfo[]           // 面的元数据
  }
  
  // 边 id → 边 mesh 索引的映射
  edgeIdToMeshRange: Map<number, [start: number, count: number]>
}

// 边信息
interface EdgeInfo {
  id: number
  type: 'line' | 'arc' | 'bspline' | 'other'
  length: number              // mm
  vertices: [Vec3, Vec3]      // 端点（直线）/ 起点终点（曲线）
  meshRange: [start: number, count: number]  // 在 mesh.indices 中的范围
}
```

---

## 6. 分阶段开发计划

### 阶段 0：技术验证（POC）⏱️ 1 周

> **目标**：验证关键技术风险 R1、R2、R4

| 任务 | 工作量 | 交付物 |
|---|---|---|
| 0.1 跑通 **occt-wasm**（推荐）/ OpenCascade.js 解析 STEP | 1 天 | 一个 vite + three.js 的本地 demo |
| 0.2 验证 occt-wasm brotli 后 ~4.5MB（不满足 2MB 单包限制，但 30MB 总包限制内）| 0.5 天 | 体积报告 |
| 0.3 **备选方案**：跑通"OpenCascade.js 自定义构建 + -O3 -flto -DISABLE_EXCEPTION_CATCHING" yaml | 1 天 | 一个压缩到 2-3MB 的 WASM（仅在 0.2 不达标时）|
| 0.4 wasm-opt -O4 --strip-debug 后处理（如使用 0.3 方案）| 0.5 天 | 进一步压缩 |
| 0.5 写最小微信小程序 demo，验证 WXWebAssembly 加载 | 1 天 | 能跑通的 hello world wasm demo |
| 0.6 真机压测：iOS + Android 微信分别加载 5/10/20 次 | 1 天 | 崩溃/性能报告 |
| 0.7 实测 supportedMaterials + .stp / .dxf 文件触发 | 0.5 天 | 确认 iOS 能否识别 .stp；.dxf 走应用内入口 |

**阶段 0 决策点**：
- ✅ 优先使用 occt-wasm（~4.5MB brotli，塞进 30MB 总包限制内）
- ✅ 阶段 1 直接进入 MVP，暂不追求单包 2MB
- ⚠️ 如果 R1 体积超 30MB 总包 → 回退到 OpenCascade.js 自定义构建方案
- ❌ 如果 R2 WXWebAssembly 不能跑 → **技术方案失败，需重新评估**

### 阶段 1：MVP - 基础查看器 ⏱️ 2 周

> **目标**：能打开 .stp 文件，看到 3D 模型，能旋转缩放

| 任务 | 工作量 | 依赖 |
|---|---|---|
| 1.1 项目脚手架：分包结构、构建配置、目录约定 | 0.5 天 | - |
| 1.2 集成 OpenCascade.js 定制构建产物 | 1 天 | 阶段 0 |
| 1.3 集成 three-platformize 渲染层 | 1 天 | - |
| 1.4 实现 file-receiver（chat + chooseMessageFile 双入口）| 1.5 天 | - |
| 1.5 Worker 线程：STEP 解析 + 网格化 | 2 天 | 1.2 |
| 1.6 viewer 页面：3D 画布 + 进度条 + 错误处理 | 1.5 天 | 1.3, 1.5 |
| 1.7 STL 文件支持（纯 JS 解析器，不走 OCCT）| 1 天 | - |
| 1.8 真机调试 + 修复 iOS 兼容性问题 | 1.5 天 | 全部 |

**阶段 1 验收**：
- ✅ 用户从聊天打开 .stp 文件 ≤ 10 秒看到模型
- ✅ 旋转 / 缩放 / 平移流畅
- ✅ 30MB 文件不崩溃
- ✅ 错误时友好提示（不是 OCCT 内部英文异常）

### 阶段 2：拓扑选边 + 长度测量 ⏱️ 2 周

> **目标**：用户能选中边，看到长度

| 任务 | 工作量 | 依赖 |
|---|---|---|
| 2.1 扩展 OCCT 绑定：暴露 edges 列表 + getEdgeInfo | 1.5 天 | 阶段 1 |
| 2.2 实现边 mesh overlay（在三角化基础上叠一层 edge 描边）| 1.5 天 | 阶段 1 |
| 2.3 Raycaster 命中边（ID 匹配算法）| 2 天 | 2.2 |
| 2.4 选边高亮效果（颜色 + 加粗）| 0.5 天 | 2.3 |
| 2.5 信息面板 UI（显示长度、类型、端点坐标）| 1.5 天 | 2.1, 2.4 |
| 2.6 测量功能扩展：面积、体积、点对点距离 | 2 天 | 2.1 |
| 2.7 测量结果复制 / 分享给微信好友 | 1 天 | 2.5 |

**阶段 2 验收**：
- ✅ 点击边 ≤ 200ms 显示长度
- ✅ 精度与 SolidWorks / Fusion 360 一致（误差 < 0.1%）
- ✅ 边长信息可分享

### 阶段 3：显示模式与 UX 增强 ⏱️ 1.5 周

> **目标**：完整的查看器体验

| 任务 | 工作量 |
|---|---|
| 3.1 Skeleton / 线框模式实现 | 1.5 天 |
| 3.2 着色模式（shaded）+ 线框混合 | 1 天 |
| 3.3 隐藏面 / 剖面视图（半透明化）| 2 天 |
| 3.4 多视图：正视图 / 俯视图 / 侧视图 / 等轴 | 1 天 |
| 3.5 主题切换（暗 / 亮）| 0.5 天 |
| 3.6 性能优化：>10MB 文件的渐进网格化（LOD）| 2 天 |
| 3.7 撤销 / 重做（选边历史）| 1 天 |

**阶段 3 验收**：
- ✅ 4 种显示模式可切换
- ✅ 多视图快捷键
- ✅ 10MB+ 文件不卡顿

### 阶段 4：审核与发布（V1.0）⏱️ 1.5 周

| 任务 | 工作量 |
|---|---|
| 4.1 性能调优（启动时间 < 3 秒，内存峰值控制）| 2 天 |
| 4.2 兼容测试：iOS 14+ / Android 8+ / 微信 8.0+ | 2 天 |
| 4.3 隐私政策 + 用户协议 | 0.5 天 |
| 4.4 微信小程序备案（个人 / 企业主体）| 1 天 |
| 4.5 提交审核 + 修复审核反馈 | 2 天 |
| 4.6 灰度发布 + 监控 | 1 天 |

**阶段 4 验收**：
- ✅ V1.0 上线
- ✅ 灰度数据正常
- ✅ 监控告警阈值设置完毕

### 阶段 5：V1.1 - 2D DXF + 格式扩展 ⏱️ 2 周

> **目标**：支持 2D 平面图（DXF），丰富可处理文件类型

| 任务 | 工作量 | 依赖 |
|---|---|---|
| 5.1 新建 pkg-dxf 分包，集成 `dxf` 库 | 0.5 天 | 阶段 4 |
| 5.2 实现 DXF 解析 → SVG 转换 | 1 天 | 5.1 |
| 5.3 新建 2D viewer 页面（独立路由 pages/viewer-2d）| 1.5 天 | 5.2 |
| 5.4 实现 SVG 显示 + 缩放 / 平移交互 | 1 天 | 5.3 |
| 5.5 实现 2D 选线 → 显示线段长度 | 1.5 天 | 5.4 |
| 5.6 file-receiver 路由：.dxf → 2D viewer | 0.5 天 | 5.5 |
| 5.7 welcome 页添加格式支持说明（含 DWG 引导文案）| 0.5 天 | 全部 |
| 5.8 BREP / glTF 格式支持（occt-wasm 原生）| 0.5 天 | 阶段 4 |
| 5.9 真机测试 + 修复 | 1 天 | 全部 |
| 5.10 V1.1 上线 | 1 天 | 全部 |

**阶段 5 验收**：
- ✅ 用户从聊天打开 .dxf 文件看到 2D 平面图
- ✅ 选线显示长度，与 AutoCAD 误差 < 1%
- ✅ welcome 页有清晰的格式支持说明

### 阶段 6+：V2.0+（路线图，详见 1.14）

| 版本 | 时间 | 内容 |
|---|---|---|
| V2.0 | 6-12 个月 | OBJ / FBX / 3MF 支持 |
| V3.0 | 12+ 个月 | DWG（需评估协议风险）/ IGES（换 OCCT 方案）|

---

## 7. 关键代码骨架

### 7.1 项目结构

```
minicad-viewer/
├── miniprogram/                    # 主包
│   ├── app.json                    # supportedMaterials 配置
│   ├── app.ts
│   ├── pages/
│   │   ├── welcome/                # 入口页
│   │   └── viewer/                 # 主查看页
│   ├── components/
│   │   ├── model-canvas/           # 3D 画布组件
│   │   ├── info-panel/             # 右侧信息面板
│   │   └── tool-bar/               # 顶部工具栏
│   ├── core/
│   │   ├── model-store.ts          # 状态管理
│   │   ├── file-receiver.ts        # 文件接收
│   │   ├── selection-manager.ts    # 选边
│   │   └── worker-bridge.ts        # Worker 通信
│   ├── render/
│   │   ├── scene.ts                # three.js 场景
│   │   ├── edge-overlay.ts         # 边 overlay
│   │   ├── skeleton.ts             # 线框模式
│   │   └── raycaster.ts            # 拾取
│   └── utils/
│       ├── format.ts               # 长度 / 面积格式化
│       └── logger.ts
│
├── pkg-occt/                       # 分包 1：occt-wasm (3D)
│   ├── step-parser.ts              # STEP 业务封装
│   ├── stl-parser.ts               # STL 业务封装
│   ├── occt-wasm.js                # Emscripten glue
│   └── occt-wasm.wasm              # ~4.5MB brotli
│
├── pkg-dxf/                        # 分包 2：2D DXF (V1.1)
│   ├── dxf-parser.ts               # DXF 业务封装
│   └── lib/dxf.js                  # bjnortier/dxf 库
│
├── pkg-three-renderer/             # 分包 3：three.js
│   ├── three-platformize
│   └── index.ts
│
├── pages/
│   ├── welcome/                    # 入口页（介绍 + 选文件）
│   ├── viewer/                     # 3D 查看器
│   └── viewer-2d/                  # 2D DXF 查看器（V1.1）
│
├── worker/                         # Worker 线程
│   └── parse.worker.ts             # OCCT 解析 worker
│
├── docker/                         # OCCT 构建环境（备用，自定义构建时用）
│   ├── Dockerfile
│   └── build-occt.sh
│
├── package.json
├── project.config.json
└── README.md
```

### 7.2 app.json 关键配置

```json
{
  "pages": [
    "pages/welcome/index",
    "pages/viewer/index",
    "pages/viewer-2d/index"
  ],
  "subpackages": [
    {
      "root": "pkg-occt",
      "name": "occt",
      "resource": "pkg-occt"
    },
    {
      "root": "pkg-dxf",
      "name": "dxf",
      "resource": "pkg-dxf"
    },
    {
      "root": "pkg-three-renderer",
      "name": "three",
      "resource": "pkg-three-renderer"
    }
  ],
  "workers": "worker/parse.worker",
  "supportedMaterials": [
    {
      "materialType": "application/step",
      "name": "用${nickname}查看3D",
      "desc": "查看3D模型并测量",
      "path": "pages/viewer/index"
    },
    {
      "materialType": "application/dxf",
      "name": "用${nickname}查看2D",
      "desc": "查看2D工程图",
      "path": "pages/viewer-2d/index"
    }
  ]
}
```

> **注意**：
> - .step / .stl 走应用内 `wx.chooseMessageFile` 入口
> - .stp 后缀走 `application/step` 触发
> - .dxf 后缀走 `application/dxf` 触发
> - .dwg / .iges 暂不支持，welcome 页显示提示

### 7.3 核心文件：step-parser.ts 骨架

```typescript
// pkg-occt-step/step-parser.ts
import initOCCT, { OcctKernel } from './occt-step.js'

let kernel: OcctKernel | null = null

export async function initParser() {
  if (!kernel) {
    await initOCCT({
      locateFile: (p: string) => `./${p}`
    })
    kernel = await OcctKernel.init({
      wasm: './occt-step.wasm'  // WXWebAssembly 只支持包内
    })
  }
  return kernel
}

export interface ParsedStep {
  mesh: { positions: Float32Array; indices: Uint32Array; normals: Float32Array }
  edges: EdgeInfo[]
  bbox: { min: [number, number, number]; max: [number, number, number] }
}

export async function readStepFile(buffer: ArrayBuffer): Promise<ParsedStep> {
  const k = await initParser()
  const shape = k.importStep(new Uint8Array(buffer))
  const mesh = k.tessellate(shape, 0.1, 1.0)
  const edges = extractEdges(k, shape)
  const bbox = k.getBoundingBox(shape)
  // ... 组装返回
  return { mesh, edges, bbox }
}
```

### 7.4 Worker 解析流程

```typescript
// worker/parse.worker.ts
import { readStepFile } from '../pkg-occt-step/step-parser'

worker.onMessage(async (msg) => {
  if (msg.type === 'parse-step') {
    try {
      worker.postMessage({ type: 'progress', stage: 'init', percent: 10 })
      const buffer = msg.buffer
      
      worker.postMessage({ type: 'progress', stage: 'parse', percent: 30 })
      const result = await readStepFile(buffer)
      
      worker.postMessage({ type: 'progress', stage: 'mesh', percent: 70 })
      // 网格化已包含在 readStepFile 中
      
      worker.postMessage({ type: 'progress', stage: 'edge-extract', percent: 90 })
      // 边提取已包含
      
      worker.postMessage({ type: 'result', data: result })
    } catch (err) {
      worker.postMessage({ type: 'error', message: err.message })
    }
  }
})
```

---

## 8. 性能与稳定性策略

### 8.1 内存管理

- 打开新文件前**先释放旧 kernel 实例**：`kernel.dispose()`
- Worker 解析完即销毁主线程引用
- 边数 > 10万时**退化**：改为按需查询（不一次性加载所有边元数据）

### 8.2 大文件策略

| 文件大小 | 策略 |
|---|---|
| < 5MB | 正常解析 |
| 5-20MB | Worker 解析 + 进度条 |
| 20-50MB | LOD 渐进网格化 + 警告提示 |
| > 50MB | 拒绝并提示用户 |

### 8.3 iOS 内存压力

- 参考 [cite:5edf8432-2] 实测：iPhone 7 加载 3MB 模型 30 次崩溃
- 应对：每次关闭 viewer 立即释放 kernel，监听 `onUnload` / `onHide` 触发 GC

### 8.4 首次加载体验

- welcome 页显示 + 预下载 OCCT 分包（`wx.preDownloadSubpackage`）
- 用户点"打开文件"时 OCCT 已在本地

---

## 9. 微信小程序合规要点

| 事项 | 措施 |
|---|---|
| 用户隐私协议 | 写明"模型文件不离开设备" |
| 备案 | 个人主体可上线；建议企业主体（涉及工业领域） |
| supportedMaterials 审核 | 微信要求"打开小程序后处理素材的方式不能过于简单"——必须真有 CAD 处理能力 |
| 行业资质 | 普通工具类无需特殊资质 |
| 名称 | "STEP 查看器" / "CAD 速看" 等 |

---

## 10. 风险与应对

| 风险 | 概率 | 影响 | 应对 |
|---|---|---|---|
| R1：OCCT WASM 体积超 30MB 总包 | 低 | 致命 | 优先使用 occt-wasm（~4.5MB brotli，总包充裕）；如需压缩用 OpenCascade.js 自定义构建 + DISABLE_EXCEPTION_CATCHING |
| R2：WXWebAssembly 不支持 OCCT | 低 | 致命 | 备选：不用 WASM，用纯 JS STEP 解析器（性能差，文件 >5MB 不可用） |
| R3：iOS 不识别 .step 后缀 | 中 | 中 | .stp 后缀走 supportedMaterials；.step 后缀走用户主动选择 + 应用内提示 |
| R4：iOS 内存崩溃 | 中 | 高 | 严格 dispose，监听生命周期 |
| R5：解析时间长 | 高 | 中 | Worker + 进度条 + Loading 动画 |
| R6：射线与边索引映射错位 | 中 | 中 | 用边 mesh 独立 layer，不复用主 mesh |
| R7：用户上传 DWG 格式 | 高 | 中 | welcome 页友好提示"暂不支持 DWG，请用 AutoCAD 另存为 DXF 后打开"；V3.0 评估 |
| R8：DXF 库不支持的实体（MTEXT/HATCH/STYLE）| 高 | 低 | 降级：仅显示 LINE/CIRCLE/ARC/POLYLINE，其他实体显示为占位符 |
| R9：DXF 2D 选线精度 | 中 | 中 | 1% 容差，与 AutoCAD 误差对比验证；文档明确"参考精度" |
| 微信审核拒绝 | 中 | 中 | 强调"真实 CAD 处理能力"，有专门工具栏 |

---

## 11. 时间表（甘特图式）

```
Week 1        | ████ 阶段 0 POC           |
Week 2-3      |      ████ 阶段 1 MVP    |
Week 4-5      |            ████ 阶段 2 测量 |
Week 6-7      |                ████ 阶段 3 模式 |
Week 8-9      |                    ████ 阶段 4 审核 → V1.0 发布 |
Week 10-11    |                          ████ 阶段 5 V1.1 (2D DXF) |
Week 12       |                              ██ 缓冲  |
```

**版本里程碑**：
- W9 末：**V1.0 发布**（3D：STEP/STP/STL + 测量）
- W11 末：**V1.1 发布**（2D：DXF + BREP/glTF）
- W6+ 月：**V2.0 路线图**（OBJ/FBX/3MF）

**关键里程碑**：
- W1 末：POC 决策点（继续 or 调整方案）
- W3 末：MVP 可用 demo
- W5 末：核心测量功能完成
- W7 末：全功能版本（内测）
- W9 末：发布上线

---

## 12. 第一周具体行动（启动 checklist）

- [ ] 跑通 occt-wasm 的 docker 镜像，验证能解析 STEP
- [ ] 写 OpenCascade.js 自定义构建 yaml，跑出第一个 WASM
- [ ] 用 wasm-opt -O4 看能否压到 2MB
- [ ] 创建微信小程序项目，配置分包结构
- [ ] 写 WXWebAssembly hello world demo
- [ ] 真机测试：iOS / Android 各一台

如果阶段 0 不通过，需要立即调整方案。

---

## 13. 文档与协作

- 每日 standup
- 每个阶段结束输出 demo + 文档
- 关键技术决策用 ADR（架构决策记录）记录
- 微信审核反馈及时同步

---

## 附录 A：参考资料

- 微信 supportedMaterials：https://developers.weixin.qq.com/miniprogram/dev/framework/material/support_material.html
- OpenCascade.js 自定义构建：https://ocjs.org/docs/app-dev-workflow/custom-builds
- occt-wasm：https://github.com/andymai/occt-wasm
- three-platformize：https://github.com/deepkolos/three-platformize
- WXWebAssembly：https://developers.weixin.qq.com/miniprogram/dev/framework/performance/wasm.html

## 附录 B：术语表

| 术语 | 含义 |
|---|---|
| OCCT | Open CASCADE Technology，开源 CAD 内核 |
| BRep | Boundary Representation，几何边界表示法 |
| Tessellation | 把曲面 / 实体三角化，用于 3D 渲染 |
| Skeleton | 模型的线框表示（只显示边） |
| WXWebAssembly | 微信小程序的 WebAssembly 运行时 |
| Brotli | 压缩算法，微信服务器常用 |
