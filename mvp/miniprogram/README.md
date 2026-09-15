# MiniCAD Viewer POC — 微信开发者工具工程

微信小程序可行性验证工程（G1 体积 / G2 运行时 / G3 Worker / V0 特性探针）。
所有产物由 agent 维护，你只需按下面的指引操作。

## 工程结构

```
miniprogram/
├── app.json                  # 默认 G3 组合 A（workers 为字符串形式，主包 worker）
├── app.workers-comboB.json   # 组合 B 的 workers 字段内容（用 tools/switch-combo.mjs 切换）
├── pages/index/              # 入口：环境信息 + V0/G2/G3 导航 + 组合 A/B 测试按钮
├── pages/probes/             # V0 特性探针（7 项：6 特性 + 跨包路径）
├── probes-wasm/              # 探针 wasm（<1KB 每个，主包）
├── assets/                   # 测试件 + golden.json（★必须在主包，且后缀为 .json）
│                             #   原因：FileSystemManager 读不了分包、且只支持 .json/.wasm
├── assets-data.js            # ★测试件文本内嵌（tools/gen-assets-js.mjs 生成）
│                             #   读取优先走 require()，fs 仅作兜底 —— 规避真机 fs 平台差异
├── workers/                  # G3 组合 A：主包 worker（parse.js + lib/glue.js）
├── pkg-workers/              # G3 组合 B：workers 分包（内容同 workers/）
└── pkg-cad/                  # OCCT wasm 分包
    ├── occt.wasm.br          # 裁剪构建 + brotli q11（agent 放入）
    ├── glue.js               # Emscripten glue（已打 WXWebAssembly 补丁）
    ├── probe-cross.wasm      # V0 跨包探针
    └── pages/test/           # G2 测试页（主线程实例化 + 解析 + 比对）
```

> **重要工程约束（实测）**：
> 1. `eval` / `new Function` 被禁用 → glue 必须用 `-sDYNAMIC_EXECUTION=0` 构建
> 2. FileSystemManager **不能读分包内文件**，且**只支持 `.json` / `.wasm`** → 测试件放主包 + `.step.json` 后缀
> 3. Worker 内无 `self.location` → glue 已加守卫（`tools/patch-glue.mjs`）
> 4. `WXWebAssembly` **可以**实例化分包内 wasm（与文件系统限制相反），但**只接受路径字符串、不接受字节流**
> 5. **`-Oz` 构建下 `TEXTDECODER` 默认为 2**（假定 TextDecoder 存在）→ 真机无此全局，必须显式 `-sTEXTDECODER=1`
> 6. **测试件读取双通道**：优先 `require('../assets-data.js')`（内嵌文本），失败才回退 FileSystemManager
> 7. 真机 `fs.readFile` 对某些路径可能**既不回调 success 也不回调 fail**（挂起）→ `readAsset` 已加 8s 超时
> 详见 `mvp/可行性验证技术报告.md` §7

## 用户操作指引（U0–U6）

### U0 注册小程序账号（一次性，先于其它步骤）
1. 准备：① 未绑定过公众平台的邮箱；② 本人身份证；③ 已实名的微信（管理员扫码用）；④ 手机号
2. 浏览器打开 https://mp.weixin.qq.com/ → 右上角「立即注册」→ 选「小程序」
3. 填邮箱 → 到邮箱收验证邮件激活 → 注册地选中国大陆
4. **主体类型选「个人」**（即时生效、免费、POC 足够；企业主体需营业执照+认证，周期长）
5. 主体信息登记：管理员身份证姓名/号码 + 管理员微信扫码验证
6. 小程序名称任意（后续可改，有次数限制）；类目建议「工具 > 效率」
7. 完成。取 AppID：管理后台「设置 → 账号信息（基本信息）」→ **AppID（小程序ID）** 发给 agent

> 备案说明：开发版预览、真机调试、体验版均**无需备案**；备案仅是正式发布的前置条件，本 POC 不办。

### U1 安装微信开发者工具（一次性）
1. 下载 Stable（Windows 64）：https://developers.weixin.qq.com/miniprogram/dev/devtools/download.html
2. 安装后打开，用 U0 的**管理员微信**扫码登录
3. 建议开启「设置 → 安全设置 → 服务端口」（后续可用 CLI 自动预览，非必须）

### U2 导入本工程（每轮验证前确认一次）
1. 开发者工具 → 项目 → 导入 → 目录选 `E:\workspace\coding-agent\minicad-viewer\mvp\miniprogram`
2. AppID 填 U0 取得的（或先用「测试号」跳过，真机预览必须正式 AppID）
3. 基础库版本：详情 → 本地设置 → 调试基础库 ≥ **2.27.3**（G3 组合 B 需要）
4. 若 agent 提示"产物已更新"，直接在工具里点「编译」刷新

### U3 模拟器自测（每轮一次）
- 依次点击首页的「V0 特性探针」「G2 CAD 解析测试」「G3 组合 A/B」按钮
- 预期样例（模拟器）：探针 7/7 PASS；G2 8/8 PASS（数值与 golden 一致）；组合 A 8/8 PASS
- 有异常时截图发给 agent

### U4 Android 真机
1. 工具栏「预览」→ 出二维码 → Android 微信扫码 → 允许「开发版」
2. 依次进入三个页面跑测试（探针页 → G2 测试页 → 首页组合 A/B）
3. 每页结果出来后点「复制结果 JSON」→ 微信里粘贴发回给 agent（可发文件传输助手再复制）
4. 建议开启 vConsole：胶囊菜单 → 开发调试 → 打开调试（便于看报错截图）

### U5 iPhone 真机
- 同 U4（iOS 上特别关注：i64bigint 探针、G2 实例化是否成功）

### U6 真机调试 2.0（如需抓日志）
- 工具栏「真机调试」→ 手机确认 → 在工具侧 Console 看日志，异常截图发回

## 结果回传格式

每页「复制结果 JSON」产出形如：
```json
{ "schema": "minicad-poc-v1", "kind": "probes|cad-g2|worker-g3", "env": {...}, "results": [...], "summary": {...} }
```
直接粘贴发回即可，agent 会存入 `mvp/logs/` 并汇总进技术报告。

## Gate 0 · Cross-WASM 状态共享（wasm-split 前置判决点）

首页有「**Gate 0 · Cross-WASM 状态共享**」按钮（组合 A / B 各一），验证：

```
pkg-cad/split-primary.wasm    导出 memory / table / 可变全局 / 函数
        ↓ 作为 imports
pkg-step/split-secondary.wasm 导入并共享 → B 写内存/自增全局 → A 侧可见
```

- 期望：**10/10 项 PASS**（模拟器已通过；待 Android/iOS 真机）
- 按钮选哪个取决于 `app.json` 的 `workers` 形态（用 `tools/switch-combo.mjs` 切换）
- 若显示 90s 超时 → worker 路径与 app.json 形态不匹配（换另一个按钮）
- 详细说明与判读规则：`mvp/Gate0-CrossWASM验证报告.md`

## P0.5 拆分模式（wasm-split：BREP 核心 + STEP 闭包）

**当前工程默认部署的是 P0.5 拆分形态**（旧的 BREP-only 单包产物已移至 `mvp/variants/`）：

| 分包 | 内容 | 大小 |
|---|---|---|
| `pkg-cad` | `occt-primary.wasm.br`（BREP 核心 + 运行时） | 1,801 KB |
| `pkg-step` | `occt-secondary.wasm.br`（STEP 读链闭包） | 896 KB |
| 主包 `workers/lib/` | `glue.js`（-g 可执行版，285 KB） | — |

- **入口**：首页「**P0.5 拆分模式测试（Worker）**」按钮 → `workers/split-run.js`
- **加载顺序**（关键）：JS 创建 shared globals → 实例化 primary →
  **（glue 启动前）实例化 secondary 填充共享 table** → 放行 glue
- **说明**：`placeholder.deferred.<idx>` 由 Proxy 转发到 `table.get(idx)`；模拟器实测
  `placeholderCalls = 0`（elem 段预填 table，运行时零 JS 跳板）
- **⚠️ 注意**：此形态下 **G2 测试页 / G3 组合测试会失败**（它们的依赖 `pkg-cad/occt.wasm.br`
  已移出以腾出分包体积）。若需回到 BREP-only 形态做 G2/G3，把 `mvp/variants/occt-brep-only.wasm.br`
  复制回 `pkg-cad/occt.wasm.br` 即可。

## G3 组合切换（组合 B 测试前）

组合 B（workers 分包）需要改 app.json 并重新编译：
```
node mvp/tools/switch-combo.mjs comboB     # 切到组合 B
# 开发者工具里点「编译」
# （真机上需重新「预览」出码）
node mvp/tools/switch-combo.mjs comboA     # 切回组合 A
```

## 构建变体切换（体积差异）

| 变体 | wasm.br | pkg-cad | 能力 | 可真机预览 |
|---|---|---|---|---|
| `step`（默认） | 2.59MB | 2.77MB | STEP + BREP 读 | ✗ 超 2MB 限 |
| `brep` | **1.47MB** | **1.62MB** | 仅 BREP 读（无 importStep） | ✓ |

```
node mvp/tools/switch-dist.mjs brep        # 切到 BREP-only（可真机预览）
node mvp/tools/patch-glue.mjs mvp/miniprogram/pkg-cad/glue.js mvp/miniprogram/workers/lib/glue.js mvp/miniprogram/pkg-workers/lib/glue.js
node mvp/tools/switch-dist.mjs step        # 切回全量（仅模拟器）
node mvp/tools/patch-glue.mjs mvp/miniprogram/pkg-cad/glue.js mvp/miniprogram/workers/lib/glue.js mvp/miniprogram/pkg-workers/lib/glue.js
```
测试页会**自适应**：无 `importStep` 时只跑 BREP 件（4/4）。
