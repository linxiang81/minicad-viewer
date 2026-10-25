# 模拟器与真机验证

> **何时需要读本文**：**仅当任务方明确要求**「跑模拟器 / 上真机 / 要真机读数或截图」时。
> 默认路径**不跑这两类验证**——`node tools\unit-test.cjs` 通过即可提交（见 `AGENTS.md` §5）。本文是**被明确要求时**的执行手册。
> 性能结论的原始数据在 `doc/ios-phase1-verdict.md`（判读时读它）。

---

## 1. 为什么默认不跑

模拟器有完整浏览器全局（TextDecoder / WebAssembly 等），真机没有——历史上多次出现「模拟器通过、真机失败」；但反过来也一样：**没有真机读数就不能对 iOS/Android 的耗时/崩溃表现下结论**。

所以这两类验证的定位是「**按需取证**」，不是「提交前的必过关卡」：

- 默认按单元测试把关；
- 真机结论**只在真跑过之后**才写进报告；
- 报告里必须区分「单元测试通过」与「模拟器/真机验证通过」两种口径；
- **不要拿模拟器读数当 iOS/Android 性能结论**（iOS 的 wasm 惩罚与 `workerMode` 强相关，见 `AGENTS.md` §2 约束 #11）。

---

## 2. DevTools 自动化（模拟器）

需 DevTools 开启「服务端口」。

### 2.1 什么改动要追加模拟器/真机验证

| 改动类型 | 追加验证 |
|---|---|
| 加载逻辑 / glue / 分包结构 | DevTools `--suite split` + 双端真机 |
| wasm 重建（裁剪/拆分） | 双端真机 |
| DWG 转换路径 | 模拟器 `node tools\product-automator.cjs --sample plan.dwg` + 双端真机 |
| DWG wasm 重建 / glue 变更 | 双端真机 |
| 渲染 / UI | DevTools 模拟器 + 至少一台真机 |
| 测试页（`pages/test` / `core/worker-tests.js` / `core/probes.js`） | `node tools\test-page-automator.cjs` + `node tools\product-automator.cjs` |
| 运行版本水印（`core/debug.js` 的 `versionBadge()`） | `node tools\badge-automator.cjs`（**模拟 release，不必上线**）+ 体验版真机看观感 |

### 2.2 命令

```powershell
node mvp\tools\automator-full.cjs --suite split   # suite: all|probes|g2|g3|gate0|gate05|split
node tools\product-automator.cjs                  # 产品 9 格式示例全链路 + golden 比对
node tools\test-page-automator.cjs                # 测试页：两阶段加载 + 解析冒烟 + 特性探针
node tools\badge-automator.cjs                    # 运行版本水印（模拟 release 环境，不必上线）
bash tools/run-automator-regression.sh            # pick 系全量回归
```

⚠️ `run-automator-regression.sh` 会**强制杀掉本机所有微信开发者工具进程**，跑之前先关掉自己开的窗口。

### 2.3 模拟 release 环境（不必上线）

automator 的 `mockWxMethod` 能把 `wx.getAccountInfoSync` 整个换成任意返回值，于是在开发者工具里就能模拟 develop / trial / release / 取不到。改任何**按 `envVersion` 分支**的代码时用 `tools/badge-automator.cjs` 这套写法，**不要**把验收推到上线那天。

⚠️ 断言要**两层**：`data`（函数层）+ DOM 节点数（渲染层）。只查 data 证明不了「文案置空但节点仍在」——界面上仍会留空标签/占位。

---

## 3. iOS 真机自动化（`tools/ios-remote.cjs`）

Windows 上的 DevTools 即可驱动 iPhone，**不需要 Mac / Xcode / Apple 开发者账号**：官方 automator 的 `Tool.enableRemoteDebug` 会把工具桥接到真机，脚本侧靠 `Tool.onRemoteDebugConnected` 事件判定连上了。

**唯一必须人参与的一步**：脚本拉起 IDE 并开始监听后，在 IDE 里点【真机调试】、用 iPhone 上的微信扫码。

```bash
node tools\ios-remote.cjs probe        # 先跑这个：验证通路本身通不通
node tools\ios-remote.cjs test-page    # 再跑断言：kernel-load + parse-step + evidence
node tools\ios-remote.cjs test-page --only=kernel-load,parse-step --fresh
```

### 3.1 前置条件（缺一个都连不上）

- 账号已加为该小程序的**体验成员/开发者**；
- PC 与 iPhone **同一 Wi-Fi**；
- ⚠ **iOS「微信 → 设置 → 本地网络」已允许** —— 首连会弹「微信想要加入本地网络」，不允许则一直连不上。**这一条不弹第二次，不主动查会以为是别的问题。**

### 3.2 退出码（刻意区分「失败」和「断线」，因为处置完全不同）

| 码 | 含义 | 处置 |
|---|---|---|
| 0 | 全过 | — |
| 1 | **断言没过** | 改代码 |
| 2 | **断线/崩溃** | 重开 iPhone 微信、重扫一次码，跑同一条命令**从账本断点续跑** |
| 3 | 环境未就绪 | CLI 路径 / IDE / 扫码环节 |

### 3.3 崩溃续跑为什么成立（两条记录分开，别混）

- **进度**记在 PC 侧 `logs/ios-remote-ledger.json`，粒度 = 一个测试项，每项跑完立刻记账。续跑跳过的是**已 pass** 的项；`fail`/`timeout` 一律重跑——崩在它后面 ≠ 它没过。
- **死在哪一阶段**由产品侧的 stage-guard 写前日志兜住（`parse-worker.js` 的 `guardStage`：`setStorageSync` 先落「即将进入 stage」再放行，进程死在同步调用里，storage 最后一条就是确切失败阶段），由 `evidence` 测试项读出。

### 3.4 四个别踩的坑

1. **不要用 `systemInfo().platform === 'ios'` 判断「连上真机了」** —— DevTools 模拟器选 iPhone 机型时同样返回 `ios`，该判据恒成立。真/假的唯一可靠信号是 `Tool.onRemoteDebugConnected` 事件。
2. **实例唯一性**（本通路头号故障源）：「脚本起 IDE → 你在那个窗口点真机调试 → 扫码」隐含一一对应，但**实例会残留** —— 上一轮结束时 `child.kill()` 只杀 `cmd.exe` 包装，IDE 本身活着；下一轮 CLI 又起新实例。于是「你点的窗口」与「脚本连的端口」不属于同一个，扫码**静默发给错误的实例**：表现为 iPhone 显示「已连接」而脚本收不到事件，一直等到超时 —— **症状与「扫码失败」同形，根因完全不同**。脚本已加两道防线：启动前**端口占用预检**（有残留就立刻 exit 3 并说明症状，不干等 15 分钟）、退出时**清理自起实例**。若你手动开过 DevTools，请先全部关掉再跑。
3. **别让 iPhone 息屏**：`onHide` 后 iOS 会挂起 WeChat 进程，automator 调用全部停住。脚本会调 `wx.setKeepScreenOn`（仅真机有效）兜底；若它失败会显式提示，届时需手动改系统「自动锁定」。
4. **不要让脚本打正式版线上小程序**（产生假用户行为数据、污染数据分析）。真机自动化只打开发包。

---

## 4. Android 真机

**没有自动化脚本**：需在 DevTools 里点【真机调试】、用安卓机上的微信扫码，同样只在明确要求时执行。真机结果需回传 JSON 存档。
