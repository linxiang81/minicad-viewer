# 数模快读（MiniCAD Viewer）

> 在微信小程序内直接打开聊天中收到的 **STEP / STP / STL / BREP / DXF / DWG / GLTF / GLB** 文件，完成 3D 渲染与几何测量。
> **纯客户端运行，模型文件不离开用户设备**（无服务器依赖）。

**当前状态**：可行性验证已完成（P0.5 双端真机 PASS），进入产品化开发阶段。

---

## 1. 文档索引

| 文档 | 路径 | 说明 |
|---|---|---|
| **产品需求文档（PRD）** | [`doc/minicad-viewer-pr.md`](doc/minicad-viewer-pr.md) | **唯一需求来源**：功能需求 / 架构 / 平台约束 / 构建配置 / 开发计划 |
| AI 开发指引 | [`AGENTS.md`](AGENTS.md) | 给 AI 编码助手的**硬约束清单** + 按需查阅的 doc 索引 |
| 工程文档（按需查阅） | [`doc/`](doc/) | 坑清单 / WASM 重建 / 设备验证 / 断言守护 —— 何时读见 AGENTS.md §0 |
| POC 归档 | [`mvp/`](mvp/) | 可行性验证全过程（只读参考，**不在此目录追加产品代码**） |

---

## 2. 项目结构

```
minicad-viewer/
├── doc/                     # PRD + 按需查阅的工程文档（坑清单 / WASM 重建 / 设备验证 / 断言守护）
├── miniprogram/             # ★ 产品小程序工程（唯一可写处）
│   ├── pages/               # welcome 首页 / viewer 查看器 / test 测试页
│   ├── core/                # 状态管理 / 文件接收 / 选边 / Worker 桥
│   ├── render/              # three-platformize 场景 / 拾取 / 线框
│   ├── workers/             # parse-worker.js、dwg-worker.js + lib/（Emscripten glue）
│   ├── pkg-cad/             # 分包：occt-primary.wasm.br（BREP 核心）
│   ├── pkg-step/            # 分包：occt-secondary.wasm.br（STEP 闭包）
│   └── pkg-dwg/             # 分包：libredwg.wasm.br（DWG→DXF，与 OCCT 完全隔离）
├── tools/                   # Node 工具（单测 / 自动化 / 真机 / DWG 构建）
├── mvp/                     # POC 归档（只读）
├── README.md
└── AGENTS.md
```

> ⚠️ **注意命名**：产品工程是根目录 `miniprogram/`；`mvp/miniprogram/` 是 **POC 归档**，两者不是同一个东西。

---

## 3. 快速开始

### 3.1 环境准备

| 组件 | 版本 | 用途 |
|---|---|---|
| 微信开发者工具（Stable） | 2.02+ | 小程序开发与真机预览 |
| Node.js | ≥ 20 | 工具脚本 |
| WSL2 Ubuntu（仅重建 wasm 时） | - | OCCT → WASM 构建 |
| emsdk | **5.0.3** | Emscripten 工具链 |
| Rust | **1.95**（OCCT 源树内 `rust-toolchain.toml` 钉定） | occt-wasm 的 xtask 构建 |
| ninja | 1.12+ | OCCT cmake 构建 |

### 3.2 导入项目（开发）

1. 打开微信开发者工具 → **导入项目**
2. 目录选择 `<repo>/miniprogram`
3. AppID 填自己的（或用测试号）
4. 基础库版本选 **≥ 2.27.3**（workers 分包需要）

#### 3.2.1 本地私有配置（真实 AppID / ICP 备案号）

仓库不保存真实的微信小程序 AppID 与 ICP 备案号；这两个值由本机私有文件提供，相关文件已写入 `.gitignore`，不会被提交或推送。

1. **真实 AppID**：创建或编辑 `miniprogram/project.private.config.json`，在顶层加入 `appid` 字段：

   ```json
   {
     "appid": "wx你的真实AppID"
   }
   ```

   微信开发者工具会优先读取该文件中的 `appid`（在「详情 → 基本信息」里修改 AppID 时也会写回此文件），而仓库中的 `miniprogram/project.config.json` 保持占位值 `touristappid`（游客模式）。
2. **ICP 备案号**：复制示例文件后填入真实备案号：

   ```powershell
   Copy-Item miniprogram\local.config.example.js miniprogram\local.config.js
   ```

   然后编辑 `miniprogram/local.config.js`：

   ```js
   module.exports = { icp: '粤ICP备XXXXXXXX号' };
   ```

   `miniprogram/core/identity.js` 直接 `require` 这个本地文件，**首次克隆后必须先复制示例文件**，否则小程序无法编译。首页左下角备案信息由 `pages/welcome/index.wxml` 绑定 `{{icp}}` 展示；`tools/badge-automator.cjs` 也会从 `project.private.config.json`（或环境变量 `MINICAD_APPID`）读取 AppID，缺省回退 `touristappid`。
3. 注意：`miniprogram/local.config.js` 不进入 Git，但位于 `miniprogram/` 目录下，本地构建/上传时会随小程序代码包一起上传（备案号本身按要求需在小程序界面展示）。

### 3.3 wasm 产物

> ⚠️ **产物版本必须成套**。产品用的是「命名版 primary」：primary/secondary 由同一次构建切出，glue 是 `occt-wasm.js`。**`mvp/` 归档里的是 POC 期的旧产物**（旧 primary/secondary + `glue.js`），与当前产品**不兼容**，不要混用。

仓库里已包含成套产物，**无需任何拷贝**：

```
miniprogram/pkg-cad/occt-primary.wasm.br     # primary（BREP 核心 + 运行时）
miniprogram/pkg-step/occt-secondary.wasm.br   # secondary（STEP 读链闭包）
miniprogram/workers/lib/occt-wasm.js          # Emscripten glue（命名版，已打 worker 守卫）
```

从源码重建（需要 WSL）：见 [`doc/wasm-rebuild.md`](doc/wasm-rebuild.md)（**仅在需要修改/重建 WASM 产物时**读）。`split-named-product.sh` 会把产物发布到 `miniprogram/workers/lib/`，`pkg-cad/` 与 `pkg-step/` 下的 `.wasm.br` 由它拷贝而来，**两者必须同批替换**（ABI 不匹配会在启动期炸 placeholder 递归）。

### 3.4 验证

默认提交门槛是**单元测试**（改动类型对应的其它命令见 [`AGENTS.md` §5.2](AGENTS.md)）：

```powershell
node tools\unit-test.cjs
```

---

## 4. 核心技术要点（详见 PRD §3、AGENTS.md §2–§3）

- **OCCT 被拆成两个分包**：primary（BREP 核心 + 运行时，1,801 KB br）+ secondary（STEP 读链闭包，896 KB br），各自 < 2MB 硬限
- **跨模块 ABI**：JS 创建 `WXWebAssembly.Global`（堆栈指针等）→ 两个 wasm 实例共同导入；secondary 的 elem 段填充共享 table
- **加载顺序**（关键）：`JS 创建 shared globals → 实例化 primary → 【glue ctors 之前】实例化 secondary → 放行 glue`
- **OCCT 全部在 Worker 线程**，主线程只接收网格 + 元数据

---

## 5. 许可与合规

- **OCCT** 为 LGPL-2.1：以 WASM 形式分发需保留开源声明并提供用户替换能力
- **LibreDWG**（DWG 转换，独立分包 `pkg-dwg`）为 **GPL-3.0-or-later**：随小程序分发需满足 GPL-3 义务（提供对应源码与许可声明）。该依赖与 OCCT 完全隔离，移除 `pkg-dwg` 分包即可回滚 DWG 能力
- **模型文件不离开设备**：产品硬性约束，隐私协议需明确声明
- 小程序备案：个人主体可上线；工业领域建议企业主体
