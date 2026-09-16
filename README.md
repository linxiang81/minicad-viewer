# 数模快读（MiniCAD Viewer）

> 在微信小程序内直接打开聊天中收到的 **STEP / STP / STL / BREP** 文件，完成 3D 渲染与几何测量。
> **纯客户端运行，模型文件不离开用户设备**（无服务器依赖）。

**当前状态**：可行性验证已完成（P0.5 双端真机 PASS），进入产品化开发阶段。

---

## 1. 文档索引

| 文档 | 路径 | 说明 |
|---|---|---|
| **产品需求文档（PRD）** | [`doc/minicad-viewer-pr.md`](doc/minicad-viewer-pr.md) | **唯一需求来源**：功能需求 / 架构 / 平台约束 / 构建配置 / 开发计划 |
| AI 开发指引 | [`AGENTS.md`](AGENTS.md) | 给 AI 编码助手的项目约定、命令与「不可做」清单 |
| POC 归档 | [`mvp/`](mvp/) | 可行性验证全过程（只读参考，**不在此目录追加产品代码**） |
| 原开发计划 | `mvp/docs/STEP模型查看微信小程序开发计划(1).md` | 产品化前的早期规划（已归档） |

---

## 2. 项目结构

```
minicad-viewer/
├── doc/
│   └── minicad-viewer-pr.md          # 产品需求文档（唯一需求来源）
├── miniprogram/                       # ★ 产品小程序工程（阶段 1 脚手架创建）
│   ├── app.json / app.js / app.wxss
│   ├── pages/
│   │   ├── welcome/                   # 首页：文件历史 + 选文件入口
│   │   └── viewer/                    # 3D 查看器
│   ├── core/                          # 状态管理 / 文件接收 / 选边 / Worker 通信
│   ├── render/                        # three-platformize 场景 / 拾取 / 线框
│   ├── workers/                       # OCCT 解析 Worker（含 lib/glue.js）
│   ├── pkg-cad/                       # 分包：occt-primary.wasm.br（BREP 核心）
│   └── pkg-step/                      # 分包：occt-secondary.wasm.br（STEP 闭包）
├── mvp/                               # POC 归档（只读）
│   ├── miniprogram/                   # POC 小程序（含 split-run.js 可直接参考）
│   ├── occt-trim/                     # 裁剪补丁 + 构建脚本 + wasm 产物
│   ├── tools/                         # Node 工具（golden/size-guard/automator 等）
│   ├── probes/                        # V0 特性探针源码
│   ├── docs/                          # 可行性分析文档（归档）
│   └── logs/                          # 验证日志与真机数据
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
| Rust | **1.95**（`rust-toolchain.toml` 钉定） | occt-wasm 的 xtask 构建 |
| ninja | 1.12+ | OCCT cmake 构建 |

### 3.2 导入项目（开发）

1. 打开微信开发者工具 → **导入项目**
2. 目录选择 `<repo>/miniprogram`
3. AppID 填自己的（或用测试号）
4. 基础库版本选 **≥ 2.27.3**（workers 分包需要）

### 3.3 获取 wasm 产物（两种方式）

**方式 A：直接复用 POC 已验证产物（推荐，最快）**

POC 已产出并双端验证过的拆分产物，可直接复制到产品工程：

```powershell
# 主模块（BREP 核心 + 运行时）1,801 KB br
Copy-Item mvp\miniprogram\pkg-cad\occt-primary.wasm.br   miniprogram\pkg-cad\
# 次模块（STEP 读链闭包）896 KB br
Copy-Item mvp\miniprogram\pkg-step\occt-secondary.wasm.br miniprogram\pkg-step\
# Emscripten glue（-g 可读版，已打 worker 守卫补丁）
Copy-Item mvp\miniprogram\workers\lib\glue.js             miniprogram\workers\lib\
```

> 另有两份产物在 `mvp/variants/`：`occt-brep-only.wasm.br`（单包 BREP-only 变体，1.47MB）+ 对应 glue。

**方式 B：从源码重建（需要 WSL）**

```bash
# 1) WSL 环境（emsdk 5.0.3 / ninja / Rust 1.95）
wsl -d Ubuntu -- bash -l mvp/occt-trim/scripts/wsl-setup.sh

# 2) 获取 occt-wasm fork（含 POC 裁剪分支）
wsl -d Ubuntu -- bash -lc "mkdir -p ~/mvp-occt-build && cd ~/mvp-occt-build \
  && git clone https://github.com/andymai/occt-wasm && cd occt-wasm \
  && git submodule update --init --depth 1"

# 3) 应用裁剪补丁（生成 poc-trim / poc-trim-brep 分支）
wsl -d Ubuntu -- python3 /mnt/e/<repo>/mvp/occt-trim/scripts/apply-trim.py

# 4) 带 name 段构建（拆分前置）
wsl -d Ubuntu -- bash -l mvp/occt-trim/scripts/p05-build-g.sh

# 5) 拆分 + externalize + 组装（完整流水线见 mvp/logs/p05-progress.md §2）
```

### 3.4 验证工具

```powershell
# 体积守卫（pkg-cad ≤ 2MB / wasm.br ≤ 1.9MB）
node mvp\tools\size-guard.mjs

# wasm 拆分/胶水更新后，Node 侧联调（两阶段实例化 + Golden 校验）
node mvp\tools\p05-node-test.mjs --ext mvp\occt-trim\dist-split-ext

# DevTools 自动化（需在 DevTools 中开启「服务端口」）
node mvp\tools\automator-full.cjs --suite split
```

---

## 4. 核心技术要点（详见 PRD §3）

- **OCCT 被拆成两个分包**：primary（BREP 核心 + 运行时，1,801 KB br）+ secondary（STEP 读链闭包，896 KB br），各自 < 2MB 硬限
- **跨模块 ABI**：JS 创建 `WXWebAssembly.Global`（堆栈指针等）→ 两个 wasm 实例共同导入；secondary 的 elem 段填充共享 table
- **加载顺序**（关键）：`JS 创建 shared globals → 实例化 primary → 【glue ctors 之前】实例化 secondary → 放行 glue`
- **OCCT 全部在 Worker 线程**，主线程只接收网格 + 元数据
- **10 项平台约束**（`return_call` iOS 崩溃、`eval` 禁用、`preloadRule` 合计 ≤2MB 等）已全部有工程处置

---

## 5. 许可与合规

- **OCCT** 为 LGPL-2.1：以 WASM 形式分发需保留开源声明并提供用户替换能力
- **LibreDWG**（DWG 转换，独立分包 `pkg-dwg`）为 **GPL-3.0-or-later**：随小程序分发需满足 GPL-3
  义务（提供对应源码与许可声明）。该依赖与 OCCT 完全隔离，移除 `pkg-dwg` 分包即可回滚 DWG 能力
- **模型文件不离开设备**：产品硬性约束，隐私协议需明确声明
- 小程序备案：个人主体可上线；工业领域建议企业主体
