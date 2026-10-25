# 数模快读 产品需求文档（PRD）

> **产品名称**：数模快读
> **版本**：v1.0-product（2026-09-15）
> **状态**：可行性已验证（P0.5 双端真机 PASS），进入产品化阶段
> **定位**：本文件是产品开发的**唯一需求来源**。POC 阶段的可行性分析文档已归档至 `mvp/docs/`，不作为开发依据。
> **产品代码位置**：项目根目录（`minicad-viewer/` 下的 `miniprogram/`、`src/` 等），**不写入 `mvp/` 目录**（`mvp/` 是 POC 归档，可读取/依赖但不再追加）。

---

## 0. 执行结论

| 维度 | 结论 | 依据 |
|---|---|---|
| **可行性** | ✅ 已验证 | P0.5 真机 Android + iOS 均 8/8 PASS（含 STEP，误差 0） |
| **技术路线** | wasm-split（BREP 核心 + STEP 闭包双分包） | primary 1,801 KB br / secondary 896 KB br，各 < 2MB |
| **iOS 兼容** | ✅ 已解决 | Gate 0.5：JS 创建 `WXWebAssembly.Global`（三环境 12/12 PASS） |
| **核心技术栈** | occt-wasm（裁剪分支）+ three-platformize + WXWebAssembly + Worker | 详见 §3 |
| **最大风险（已解除）** | 体积 / iOS 兼容 / WASM 运行时 | 均已通过 POC 验证 |
| **预计工作量** | 资深 1 人 / 6-8 周（含审核） | 可行性已无需验证，直接进入产品开发 |

---

## 1. 产品概述

### 1.1 目标

在微信小程序内直接打开聊天中收到的 STEP/STP/STL/BREP 文件，完成 3D 渲染与几何测量——**纯客户端运行，不依赖任何服务器**。

### 1.2 用户画像

| 角色 | 占比 | 核心诉求 |
|---|---|---|
| 机械工程师 | 40% | 快速查看零件几何、关键尺寸 |
| 采购/业务 | 25% | 验证供应商发来的零件 |
| 工业设计师 | 20% | 查看外观造型 |
| 学生/爱好者 | 10% | 学习建模 |
| 销售/售前 | 5% | 现场展示 |

### 1.3 范围

**包含**：STEP/STP/STL/BREP 3D 查看 + 边/面/体测量 + 线框模式 + 文件历史记录 + 离线工作
**不包含**：DWG/IGES 格式 / 模型编辑 / 装配爆炸图 / 格式转换导出 / 云协作 / VR-AR

---

## 2. 已验证的技术基础（POC 成果）

### 2.1 验证矩阵

| 门槛 | 判定 | 关键数据 |
|---|---|---|
| V0 WXWebAssembly 特性 | PASS | SIMD/bulk-mem/mutable-globals/BigInt 双端可用；`return_call` iOS 崩溃（已规避）；wasm-exceptions iOS 不支持（已规避） |
| G1 体积 | PASS | primary 1,801 KB br / secondary 896 KB br（各 < 2MB 硬限） |
| G2 数值一致性 | PASS | 双端 8/8（4 STEP + 4 BREP），与 Node Golden **误差 0** |
| G3 Worker 组合 | PASS | 组合 A/B 均通过 |
| Gate 0（WASM 导出全局 ABI） | iOS FAIL | iOS 不暴露 `instance.exports` 中的可变全局 |
| **Gate 0.5（JS 创建全局 ABI）** | **PASS** | 三环境 12/12：`WXWebAssembly.Global` 可创建、跨实例共享、修改双向可见 |
| **P0.5（wasm-split 真机）** | **PASS** | Android 160ms 实例化 / iOS 114ms；STEP+BREP 8/8 误差 0 |

### 2.2 POC 产物清单（位于 `mvp/` 目录，可读取/依赖）

| 类别 | 路径 | 说明 |
|---|---|---|
| **裁剪补丁集** | `mvp/occt-trim/patches/0001-poc-trim.patch` | 8 文件，+1169/−13331 行 |
| **构建脚本** | `mvp/occt-trim/scripts/` | `apply-trim.py` / `wsl-build-trim.sh` / `wsl-export-trim.sh` / `p05-*.sh` |
| **拆分工具链** | `mvp/tools/p05-*.mjs` | `p05-escape-funcs.mjs`（binaryen 转义）/ `p05-node-test.mjs`（联调）/ `p05-profile.mjs` |
| **体积工具** | `mvp/tools/{brotli,size-guard,wasm-sections,wasm-globals,wasm-func-names}.mjs` | 各模块体积分析 |
| **Golden 工具** | `mvp/tools/{gen-tests,golden}.mjs` | 生成 STEP/BREP 测试件 + Node Golden 基准 |
| **小程序工程** | `mvp/miniprogram/` | 含 V0 探针/G2 测试页/G3 Worker/Gate 0/0.5/P0.5 拆分模式（**可直接作为产品骨架参考**） |
| **自动化** | `mvp/tools/automator-full.cjs` | DevTools 自动化（含 CLI 服务端口 junction 修复） |
| **报告与日志** | `mvp/logs/` + `mvp/*.md` | 全量过程记录与真机数据 |

### 2.3 WSL 侧仓库（构建依赖）

| 仓库 | 路径 | 分支 | 用途 |
|---|---|---|---|
| occt-wasm fork | `~/mvp-occt-build/occt-wasm` | `poc-trim`（生产裁剪）/ `poc-trim-brep`（BREP-only）/ `poc-trim-names`（保留 name 段的拆分构建） | OCCT → WASM 构建 |
| p05-split 产物 | `~/p05-split` | master | 拆分流水线中间产物（函数名清单、profile） |

---

## 3. 系统架构

### 3.1 总体架构

```
┌──────────────────────────────────────────────────────────────┐
│ 微信聊天 ──→ supportedMaterials / chooseMessageFile         │
└──────────────────────────┬───────────────────────────────────┘
                           ↓
┌──────────────────────────────────────────────────────────────┐
│  主包（≤ 2 MB）                                              │
│  ┌────────────────────────────────────────────────────────┐  │
│  │  pages/welcome — 首页：文件历史 + 选文件入口             │  │
│  │  pages/viewer — 3D 查看器（canvas + 工具栏 + 信息面板）  │  │
│  │  core/ — 状态管理 / 文件接收 / 选边 / Worker 通信        │  │
│  │  render/ — three-platformize 场景 / 射线 / 线框         │  │
│  └────────────────────────────────────────────────────────┘  │
│  ┌────────────────────────────────────────────────────────┐  │
│  │  workers/ — Worker（OCCT 全在此线程内）                  │  │
│  │    parse-worker.js — 解析 + 网格化 + 测量                 │  │
│  │    lib/glue.js — Emscripten glue（已打补丁，~150KB 压缩） │  │
│  └────────────────────────────────────────────────────────┘  │
└──────────────────────────────────────────────────────────────┘
                           ↓ 跨分包路径实例化
┌──────────────────────────┐  ┌───────────────────────────────┐
│  pkg-cad（≤ 2 MB）        │  │  pkg-step（≤ 2 MB）           │
│  occt-primary.wasm.br    │  │  occt-secondary.wasm.br       │
│  (BREP 核心 + 运行时)     │  │  (STEP 读链闭包)              │
│  1,801 KB br             │  │  896 KB br                    │
│  + pages/viewer/test     │  │  + pages/loading（占位页）      │
└──────────────────────────┘  └───────────────────────────────┘

           JS 创建 shared globals
                    ↓
    primary 实例化（env 导入 + shared + placeholder 转发）
                    ↓ （glue ctors 之前）
    secondary 实例化（primary.exports + shared）
                    ↓
    secondary elem 段填充共享 table → glue 继续 → embind 就绪
```

### 3.2 wasm-split 加载序列（关键！必须严格按此顺序）

```js
// 1) JS 创建 shared globals（初值取自 OCCT 全局定义，硬编码）
const g0 = new WXWebAssembly.Global({ value: 'i32', mutable: true }, 10934640); // 堆栈指针
const g1 = new WXWebAssembly.Global({ value: 'i32', mutable: true }, 0);        // runtime 全局
const shared = { '%yn': g0, '%zn': g1 };

// 2) placeholder 命名空间（预填充普通对象，不能用 Proxy — iOS 不接受）
const phNS = {};
for (let i = 0; i <= 21095; i++) {
  phNS[String(i)] = (function (idx) {
    return function () { return primaryTable.get(idx).apply(null, arguments); };
  })(i);
}

// 3) 实例化 primary（emscripten glue 的 instantiateWasm 钩子）
const hook = (imports, successCallback) => {
  imports.shared = shared;
  imports['placeholder.deferred'] = phNS;
  WXWebAssembly.instantiate('pkg-cad/occt-primary.wasm.br', imports).then(async (res) => {
    primaryInstance = res.instance;
    primaryTable = primaryInstance.exports.__indirect_function_table;
    // 4) 【必须在 glue 运行 __wasm_call_ctors 之前】实例化 secondary
    const secRes = await WXWebAssembly.instantiate('pkg-step/occt-secondary.wasm.br', {
      primary: primaryInstance.exports,
      shared: shared,
    });
    // secondary 的 elem 段把真实函数写入共享 table（placeholder 转发零调用）
    successCallback(primaryInstance, null);
  });
  return {};
};
const Module = await createOcctWasm({ instantiateWasm: hook });
// 5) glue 继续：embind 注册 → kernel 就绪
const kernel = new Module.OcctKernel();
```

### 3.3 依赖选型

| 组件 | 选型 | 版本/来源 | 体积 |
|---|---|---|---|
| 3D CAD 解析 | occt-wasm（裁剪 + wasm-split） | andymai/occt-wasm fork，分支 `poc-trim` | primary 1.80MB + secondary 0.90MB (br) |
| 3D 渲染 | three-platformize | GitHub deepkolos | ~500KB |
| STL 解析 | 纯 JS 解析器（不走 OCCT） | 自写或社区库 | ~30KB |
| 状态管理 | 自写简易 store | - | <5KB |
| UI | 原生 WXML + 自写组件 | 不引入 TDesign/Vant | - |
| 构建 | 微信开发者工具 + 脚本 | - | - |

### 3.4 OCCT API 清单（48 方法，已验证）

```
io:        importStep, fromBREP
tessellate: tessellate, tessellateRelative, meshShape, meshBatch, hasTriangulation
topology:  getShapeType, getSubShapes, subShapeCount, subShapeHashes, distanceBetween,
           isSame, isEqual, isNull, hashCode, shapeOrientation, iterShapes, edgeToFaceMap,
           downcast, adjacentFaces, sharedEdges
query:     getBoundingBox, getVolume, getSurfaceArea, getLength, getCenterOfMass,
           getInertia, getLinearCenterOfMass, getSurfaceCenterOfMass, vertexPosition, surfaceType
curve:     curveType, curvePointAtParam, curveParameters, curveIsClosed, curveLength
arena:     release, releaseAll, checkpoint, releaseSince, getShapeCount, makeNullShape
marshal:   allocBytes, freeBytes, vectorF64FromHeap, vectorU32FromHeap, vectorI32FromHeap
```

---

## 4. 平台约束（10 项，开发时必须遵守）

> 以下全部经 POC 实测确认，违反任何一条都可能导致真机崩溃或功能不可用。

| # | 约束 | 影响 | 处置 |
|---|---|---|---|
| 1 | `eval`/`new Function` 被禁用 | embind 初始化崩溃 | 构建加 `-sDYNAMIC_EXECUTION=0` |
| 2 | `-Oz` 下 `TEXTDECODER` 默认=2（假定 TextDecoder 存在） | 真机 `TextDecoder is not defined`（模拟器正常） | 显式 `-sTEXTDECODER=1` |
| 3 | FileSystemManager 不能读分包内文件 | `permission denied` | 数据件放主包；或走 `require()` 内嵌 |
| 4 | FileSystemManager 只支持 `.json`/`.wasm` | 其他后缀拒绝 | 测试件改 `.json` 后缀 |
| 5 | 真机 `readFile` 可能既不回调 success 也不 fail | 页面永久卡住 | 加超时 + 内嵌数据兜底 |
| 6 | Worker 内无 `self.location` | `Cannot read properties of undefined` | glue 加守卫 `typeof self !== 'undefined' && self.location` |
| 7 | iOS `return_call` 致微信进程崩溃 | 非优雅报错，无法 catch | 构建禁用 `-mtail-call` |
| 8 | iOS 不暴露导出可变全局对象 | `missing import global`（Gate 0 失败原因） | wasm-split externalize 到 JS `shared` 命名空间 |
| 9 | 同一 `preloadRule` 的所有分包总和 ≤ 2MB | 错误码 80058 | 只预下载一个包，另一个按需导航触发 |
| 10 | iOS 不接受 `Proxy` 作为 imports 对象 | `missing import function` | placeholder 用预填充普通对象 |

---

## 5. 功能需求

### 5.1 文件输入（F1）

| 编号 | 需求 | 优先级 | 验收标准 |
|---|---|---|---|
| F1.1 | 从微信聊天打开 .stp/.step | P0 | 长按 → 用 XXX 打开 → 直接进入 3D 查看器 |
| F1.2 | 从微信聊天打开 .stl | P0 | 同上 |
| F1.3 | 应用内选择本地文件 | P0 | `wx.chooseMessageFile` 按钮 |
| F1.4 | 自动识别文件类型并路由 | P0 | .step/.stp/.stl → 3D 查看器；不支持 → 友好提示 |
| F1.5 | 文件元信息（名/大小/格式/来源） | P1 | 顶部信息栏 |
| F1.6 | 不支持格式友好提示（DWG/IGES） | P1 | "建议转 DXF/STEP" 引导 |
| F1.7 | BREP 格式支持 | P2 | 应用内选择 |

### 5.2 文件历史记录（F2）★ 新增

| 编号 | 需求 | 优先级 | 验收标准 |
|---|---|---|---|
| F2.1 | 从主页浏览最近 16 个文件 | P0 | 按最近打开时间倒序显示文件名、格式、大小、时间（越近越靠前） |
| F2.2 | 点击历史文件直接加载 | P0 | 复制文件到 `wx.env.USER_DATA_PATH` 持久化；点击时从该路径读取 |
| F2.3 | 历史仅存元信息+文件路径 | P0 | `wx.setStorageSync` 存 `{name, format, size, ts, savedPath}`；文件内容存 `USER_DATA_PATH` |
| F2.4 | 保留 16 条，同名去重 + 淘汰最久未打开 | P0 | 文件名相同（按 `name` 判断）只保留最新一条，旧记录与旧本地备份删除；超过 16 条移除最久没打开过的一条及其本地备份 |
| F2.5 | 支持从历史中删除单条 | P1 | 长按删除 |
| F2.6 | 历史文件可离线打开 | P0 | 文件已复制到本地，断网可加载 |

### 5.3 模型渲染（F3）

| 编号 | 需求 | 优先级 | 验收标准 |
|---|---|---|---|
| F3.1 | 3D 着色渲染 | P0 | 实体表面 + 材质/光照 |
| F3.2 | 旋转（OrbitControls 拖拽） | P0 | 单指/鼠标左键 |
| F3.3 | 缩放 | P0 | 双指捏合/滚轮 |
| F3.4 | 平移 | P0 | 鼠标右键/双指拖 |
| F3.5 | 自动框选适配 | P0 | 打开时自动调整视野 |
| F3.6 | 标准视图切换 | P1 | 等轴/前视/左视/后视/右视/上视/下视（按钮单击循环切换，文案统一两字）；上/下视图视线与世界 up 平行，须给专属 up（否则 lookAt 退化、朝向不可预期），且该 up 须随视线平行移动（拖到正面/背面机位时不会 180° 翻转） |
| F3.7 | 网格地面 | P2 | 可开关 |
| F3.8 | 投影方式切换（透视 / 平行） | P1 | 工具栏第一行「网格」按钮**前面**放一个按钮，点击在透视（默认）与平行（正交）之间切换，按钮文案两字（透视/平行）；DXF（2D）不显示。两种投影的取景口径必须一致（切换时模型不忽大忽小），缩放系数跨投影保持；正交下遮挡剔除的深度必须用**沿视线的轴向距离**（欧氏距离会被横向偏移主导 ⇒ 可见的边被误判为被挡） |

### 5.4 显示模式（F4）

| 编号 | 需求 | 优先级 |
|---|---|---|
| F4.1 | 着色模式（默认） | P0 |
| F4.2 | 线框模式 | P1 |
| F4.3 | 着色+线框混合 | P1 |
| F4.4 | 透明模式 | P2 |

### 5.5 几何测量（F5）

| 编号 | 需求 | 优先级 | 验收标准 |
|---|---|---|---|
| F5.1 | 选边显示长度 | P1 | ≤200ms 显示 |
| F5.2 | 选边高亮 | P1 | 变色/加粗 |
| F5.3 | 选边信息：长度+类型+端点 | P1 | 三行面板 |
| F5.4 | 撤销选边 | P1 | 点空白恢复 |
| F5.5 | 精度与 SolidWorks 误差 < 0.1% | P1 | 真机验证 |
| F5.6 | 选面显示面积 | P2 | 信息面板 |
| F5.7 | 选体显示体积 | P2 | 信息面板 |
| F5.8 | 两点距离 | P2 | 工具栏触发 |
| F5.9 | 单位切换 mm/cm/inch | P2 | 设置项 |
| F5.10 | 测量结果复制/分享 | P2 | 微信分享面板 |

### 5.6 用户体验（F6）

| 编号 | 需求 | 优先级 |
|---|---|---|
| F6.1 | 解析进度条 | P0 |
| F6.2 | 错误友好提示 | P0 |
| F6.3 | 首次使用引导 | P2 |
| F6.4 | 暗色/亮色主题 | P2 |

---

## 6. 非功能需求

### 6.1 性能（基于 POC 实测）

| 指标 | 目标 | POC 实测 |
|---|---|---|
| 冷启动到首页 | ≤ 2s | ~1s（主包 < 1MB） |
| 打开 .stp 5MB → 首屏 | ≤ 8s | Android ~0.5s 实例化 + 0.5s 解析；iOS ~1s + 7s（旧设备） |
| 旋转/缩放帧率 | ≥ 30 FPS | 取决于 three-platformize 优化 |
| 内存峰值 | ≤ 500MB | 需产品阶段压测 |
| primary 分包 | ≤ 1.85MB | 1,801 KB br ✓ |
| secondary 分包 | ≤ 1.85MB | 896 KB br ✓ |
| 主包 | ≤ 2MB | ~800-900KB（含 glue + workers + pages） |

### 6.2 兼容性

| 平台 | 最低版本 | 依据 |
|---|---|---|
| iOS 微信 | 8.0.0+ | supportedMaterials |
| Android 微信 | 7.0.22+ | supportedMaterials |
| 基础库 | 2.27.3+ | workers 分包（`isSubpackage:true`） |
| iOS 系统 | iOS 14+ | JSC 特性要求 |
| Android 系统 | 8.0+ | - |

### 6.3 安全与隐私

- **模型文件不离开用户设备**（硬性需求）
- 不收集模型内容
- 不上传分析数据（崩溃日志可匿名）
- 解析在 Worker 线程，失败不污染主线程
- 关闭页面时立即释放 WASM 实例

---

## 7. 分包结构与加载策略

### 7.1 分包

| 分包 | 内容 | brotli 体积 |
|---|---|---|
| **主包** | pages/welcome（文件历史+选文件）/ pages/viewer（3D 查看器）/ core/ / render/ / workers/parse-worker.js / workers/lib/glue.js | ~900KB |
| **pkg-cad** | occt-primary.wasm.br + pages/viewer（3D 画布页在分包内） | 1,807.8 KB |
| **pkg-step** | occt-secondary.wasm.br + pages/loading（占位页） | 897.4 KB |

### 7.2 预加载策略（受约束 #9）

- `preloadRule` 只预下载 **pkg-cad**（合计 < 2MB ✓）
- **pkg-step 按需下载**：用户打开文件时先导航到 pkg-step/pages/loading 触发下载（`onLoad` 即就绪），再 `navigateBack`，然后启动 Worker 解析
- "离线就绪"定义：用户至少打开过一次 CAD 文件（两个分包都已缓存）后，无网可离线查看

### 7.3 app.json 关键配置

```json
{
  "pages": ["pages/welcome/index", "pages/viewer/index"],
  "subpackages": [
    {"root": "pkg-cad", "pages": ["pages/viewer/index"]},
    {"root": "pkg-step", "pages": ["pages/loading/index"]}
  ],
  "preloadRule": {
    "pages/welcome/index": {"network": "all", "packages": ["pkg-cad"]}
  },
  "workers": "workers",
  "supportedMaterials": [
    {"materialType": "application/step", "name": "用${nickname}查看3D", "desc": "查看3D模型并测量", "path": "pages/viewer/index"}
  ],
  "setting": {"ignoreDevUnusedFiles": false, "ignoreUploadUnusedFiles": false}
}
```

---

## 8. Worker 架构（OCCT 全在 Worker）

### 8.1 通信协议

主线程 → Worker：
- `{type:'init'}` → 启动两阶段实例化（shared globals + primary + secondary）
- `{type:'parse', fileName, method, data}` → 解析+网格化+测量
- `{type:'getEdgeInfo', edgeId}` → 查询边信息
- `{type:'dispose'}` → 释放

Worker → 主线程：
- `{type:'progress', stage, percent}` → 进度
- `{type:'result', mesh, edges, bbox, measures}` → 结果
- `{type:'edgeInfo', ...}` → 边信息
- `{type:'error', message}` → 错误

### 8.2 Worker 内解析流程

```
init:  JS 创建 shared globals → 实例化 primary（hook 注入 shared + placeholder）
       → 【glue ctors 前】实例化 secondary（elem 填充共享 table）→ 放行 glue → kernel 就绪

parse: importStep/fromBREP(data) → tessellate → getSubShapes('edge') → curveLength 各边
       → getBoundingBox → releaseAll → postMessage 结果

dispose: releaseAll → terminate worker（主线程创建新 worker）
```

---

## 9. 数据结构

```typescript
interface ParsedModel {
  metadata: { sourceFile: string; fileSize: number; parseDuration: number; format: 'STEP'|'BREP'|'STL' }
  mesh: { positions: Float32Array; normals: Float32Array; indices: Uint32Array }
  topology: { bbox: {min: Vec3, max: Vec3}; edges: EdgeInfo[] }
}

interface EdgeInfo {
  id: number; type: 'line'|'arc'|'bspline'|'other'; length: number;
  vertices: [Vec3, Vec3]; meshRange: [start: number, count: number]
}

interface FileHistoryEntry {
  name: string; format: string; size: number; ts: number; savedPath: string;
}
```

---

## 10. 构建配置

### 10.1 OCCT 编译参数（已验证）

```
-fexceptions -Os -ffunction-sections -fdata-sections          # OCCT/facade 编译
-Oz 链接 + -Wl,--gc-sections                                  # 链接档位
-sDYNAMIC_EXECUTION=0     # eval/new Function 被禁用（约束 1）
-sTEXTDECODER=1           # 真机无 TextDecoder 全局（约束 2）
-sEXPORT_ES6=0            # CommonJS require 兼容
-sMODULARIZE=1 -sEXPORT_NAME=createOcctWasm
无 -mtail-call / 无 -msimd128 / 无 -fwasm-exceptions           # iOS 兼容
-sINITIAL_MEMORY=32MB -sALLOW_MEMORY_GROWTH -sMAXIMUM_MEMORY=4GB
EXCLUDED_LIBS: 37/49 库排除（TKDESTEP→secondary / TKBool/TKPrim/... 排除）
facade: 205→48 方法（保留 STEP/BREP 读+tessellate+测量+拓扑查询）
```

### 10.2 wasm-split 流水线

```
1. poc-trim-names 分支构建（保留 name 段：对象/链接/wasm-opt 三处 -g）
2. BREP-only 构建（poc-trim-brep）提取 9,861 个闭包函数 → brep-funcs-escaped.txt
3. wasm-split --keep-funcs=@brep-funcs-escaped.txt（binaryen 转义形式）
4. externalize: 2 个 mutable global → shared 命名空间（JS 创建）
5. strip + brotli q11 → occt-primary.wasm.br + occt-secondary.wasm.br
```

### 10.3 Glue 补丁

- WXWebAssembly 路径式实例化（`WebAssembly.instantiate` → `WXWebAssembly.instantiate`）
- Worker `self.location` 守卫
- `TextDecoder` 守卫（`-sTEXTDECODER=1` 已在编译期解决）
- **拆分模式**：上述补丁不需要（走 `instantiateWasm` 钩子）；仅需 `self.location` 守卫

---

## 11. 开发计划

### 阶段 1：产品骨架（1.5 周）
- 项目脚手架（pages/welcome + pages/viewer + workers + pkg-cad/pkg-step）
- 集成 POC 验证的 wasm-split 产物（primary/secondary/glue）
- 文件接收（chat + chooseMessageFile）
- 文件历史记录（USER_DATA_PATH 持久化 + 列表 UI）
- Worker 两阶段加载 + STEP/BREP 解析
- 3D 渲染（three-platformize 集成）
- 真机验证：Android + iOS 打开 .stp 文件

### 阶段 2：测量 + 交互（2 周）
- 边 mesh overlay
- Raycaster 选边
- 选边高亮 + 信息面板
- 面积/体积测量
- 测量结果复制/分享

### 阶段 3：显示模式 + UX（1.5 周）
- 线框/着色/混合模式
- 多视图
- 主题
- 性能优化（LOD）

### 阶段 4：审核发布（1.5 周）
- 兼容测试
- 隐私政策
- 提交审核
- 灰度发布

### 阶段 5：格式扩展（2 周）
- BREP 支持
- DXF 2D 查看器
- glTF 支持

---

## 12. 验收标准

| 里程碑 | 验收项 |
|---|---|
| 阶段 1 | 从聊天打开 .stp ≤ 8s 首屏；文件历史可用；旋转/缩放流畅 |
| 阶段 2 | 选边 ≤ 200ms；精度误差 < 0.1%；测量可分享 |
| 阶段 3 | 4 种显示模式可切换；多视图可用 |
| 阶段 4 | V1.0 上线；灰度正常 |
| 阶段 5 | DXF/BREP/glTF 支持 |

---

## 13. 关键参考路径

| 内容 | 路径 |
|---|---|
| **本 PRD** | `doc/minicad-viewer-pr.md` |
| POC 技术报告 | `mvp/可行性验证技术报告.md` |
| P0.5 全过程 | `mvp/logs/p05-progress.md` |
| 真机结果 | `mvp/logs/p05-device-results.md` |
| Gate 0.5 验证 | `mvp/Gate0.5-JS-Global验证报告.md` |
| 平台约束详述 | `mvp/可行性验证技术报告.md` §7 |
| 拆分工具链 | `mvp/occt-trim/scripts/p05-*.sh` |
| 小程序参考工程 | `mvp/miniprogram/`（含 split-run.js 可直接参考） |
| occt-wasm fork | `~/mvp-occt-build/occt-wasm`（分支 poc-trim / poc-trim-names） |
| 拆分产物 | `~/p05-split`（函数名清单 + profile） |
| 原始开发计划 | `mvp/docs/STEP模型查看微信小程序开发计划(1).md` |
| 可行性分析文档 | `mvp/docs/`（已归档，仅供参考） |

---

## 14. 术语表

| 术语 | 含义 |
|---|---|
| wasm-split | Binaryen 工具，把一个 wasm 拆成 primary + secondary |
| shared globals | JS 创建的 `WXWebAssembly.Global`，两个 wasm 实例共同导入 |
| placeholder | primary 中被拆出函数的占位符，通过共享 table 间接调用 |
| externalize | 把 wasm 内部的 mutable global 改为从 JS 创建导入 |
| Gate 0.5 | 验证 JS-created Global ABI 在 iOS 可用的实验 |
| preloadRule | 微信预下载规则（同一条规则的所有分包总和 ≤ 2MB） |
| supportedMaterials | 微信声明可打开聊天文件的能力 |
| USER_DATA_PATH | 微信小程序持久化文件目录 |
| BREP | Boundary Representation，几何边界表示法 |
| TopoDS | OCCT 拓扑数据结构 |
| Tessellation | 曲面/实体三角化，用于渲染 |
| Skeleton | 模型线框表示 |
