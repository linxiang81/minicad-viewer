# WASM 产物的重建与回归验证

> **何时需要读本文**：**仅当需要修改/重建 WASM 产物**（改了 OCCT 裁剪、换 emsdk 版本、重建 DWG wasm、改 Emscripten 构建参数）时。
> 日常改业务代码、页面、渲染逻辑**不需要**读本文——那些改动只跑 `node tools\unit-test.cjs` 即可（见 `AGENTS.md` §5）。
> 相关硬约束（分包体积上限、加载序列 ABI、worker 守卫）见 `AGENTS.md` §2 / §3，不要凭本文替代它们。

---

## 1. WSL 侧目录约定（必须遵守）

本项目在 WSL 侧产生的一切目录**必须放在 `~/dev/minicad-viewer/`**（可用 `MINICAD_WSL_ROOT` 覆盖），**不要写进用户根目录 `~/`**。各目录用途见 `tools/dwg-wasm/` 与 `tools/wsl-run/` 脚本里的默认值。

| 目录 | 内容 |
|---|---|
| `libredwg-src` | LibreDWG 源码（由 `build.sh` clone 并钉在固定 commit，**不入库**） |
| `libredwg-build-wasm` / `libredwg-build-native` | wasm / 本机构建目录（可再生，删掉即重建） |
| `dwg-wasm-out` | wasm 产物（再复制进 `miniprogram/pkg-dwg` 与 `workers/lib`） |
| `dwg-fixture` / `dwg-corpus` / `scratch` | 测试件生成器、语料、临时文件 |
| `emsdk` | Emscripten 5.0.3 工具链 |
| `poc-occt` | POC 阶段的 OCCT 构建产物（`mvp-occt-build` / `p05-split` / `nametest*`） |

要求：**`~` 下不留任何本项目条目**（含符号链接），保持根目录干净。

### 1.1 历史遗留的 POC 脚本

`mvp/`（只读归档）里的 POC 脚本**硬编码** `~/emsdk`、`~/mvp-occt-build`、`~/p05-split`，这些链接**已移除**，所以归档脚本不再可直接运行。确需复跑 POC，临时建链即可（用完只删链接，不动数据）：

```bash
ln -s ~/dev/minicad-viewer/emsdk ~/emsdk
ln -s ~/dev/minicad-viewer/poc-occt/mvp-occt-build ~/mvp-occt-build
ln -s ~/dev/minicad-viewer/poc-occt/p05-split ~/p05-split
# 用完删除（只删链接）：rm ~/emsdk ~/mvp-occt-build ~/p05-split
```

### 1.2 产品侧脚本

产品侧脚本（`tools/dwg-wasm/*`、`tools/wsl-run/*`）已全部使用新路径，不依赖任何 `~/` 链接；构建缓存（`libredwg-build-*`、`dwg-fixture`）删掉后会由脚本自动重建，**从零重建已验证与已提交产物逐字节一致**（wasm 与 fixture 均如此）。

备份/回滚：

```bash
tar -C ~/dev -I pigz -cpf ~/dev/minicad-viewer-backup-$(date +%Y%m%d-%H%M%S).tar.gz minicad-viewer
```

---

## 2. 重建流程

```bash
wsl -d Ubuntu -- bash -l mvp/occt-trim/scripts/wsl-setup.sh               # 环境（ninja / rapidjson / rust / emsdk）
wsl -d Ubuntu -- python3 /mnt/e/<repo>/mvp/occt-trim/scripts/apply-trim.py   # 裁剪补丁
wsl -d Ubuntu -- bash -l mvp/occt-trim/scripts/p05-build-g.sh              # 带 name 段构建

wsl -d Ubuntu -- bash -l tools/wsl-run/split-named-product.sh              # 命名版拆分 + externalize + 发布
wsl -d Ubuntu -- bash -l tools/dwg-wasm/build.sh                           # DWG wasm + worker 守卫 + brotli
wsl -d Ubuntu -- bash -l tools/dwg-wasm/build-fixture.sh                   # 重建 DWG fixture 与 golden
```

> `split-named-product.sh` 把产物直接发布到 `miniprogram/workers/lib/`；`pkg-cad/` 与 `pkg-step/` 下的 `.wasm.br` 由该脚本的产物拷贝而来，**两者必须同批替换**（ABI 不匹配会在启动期炸 placeholder 递归，见 `AGENTS.md` §3.2）。

> ⚠️ **worker 代码已是独立分包**（2026-10-25，主包瘦身）：`app.json` 里
> `"workers": {"path":"workers","isSubpackage":true}` ⇒ `miniprogram/workers/`
> 整个目录不占主包，而是 worker 分包。**目录位置没变**，所以上面的发布路径
> 与 `mvp/tools/patch-glue.mjs` 的默认目标都不受本次改动影响。
>
> 两条随之而来的约束（改动加载路径时必须一起看）：
> ① 主线程创建 Worker 前**必须**先 `wx.preDownloadSubpackage({packageType:"workers"})`
>    （基础库 2.27.3+；官方：不先下载就 createWorker 会报错）——
>    门控实现在 `miniprogram/core/worker-pkg.js`，两个桥共用；
> ② `isSubpackage` 是**静态配置，没有降级路径** —— 基础库 < 2.27.3 的设备上
>    Worker 不可用。已核实基础库 2.x 系列在 2023-06 封版（v2.33.0），当前活跃
>    用户远高于 2.27.3；真机实测读到过 SDKVersion 3.17.4。

---

## 3. WASM 相关的回归验证命令

> 这些是**除单元测试外**，在动了 WASM 产物 / 裁剪 / 拆分 / DWG wasm 时才需要跑的。完整决策表见 `AGENTS.md` §5。

```powershell
node mvp\tools\size-guard.mjs        # 体积守卫（pkg-cad ≤2MB / wasm.br ≤1.9MB）
node tools\product-size.mjs           # DWG 体积守卫（pkg-dwg ≤2MB、wasm.br ≤1.9MB）

node mvp\tools\p05-node-test.mjs      # 拆分产物 Node 联调（两阶段实例化 + Golden 校验）
                                     #   默认直接联调产品分包；--ext 可指向含两份 wasm 和 glue 的构建目录
node mvp\tools\gen-tests.mjs          # Golden 生成（改了测试件或 wasm 后）
node mvp\tools\golden.mjs --dist <裁剪版 dist 目录> --baseline <基线 dist 目录>

node tools\dwg-node-test.cjs          # DWG 纯 Node 回归（golden 相对误差 <1e-6）

node mvp\tools\wasm-sections.mjs <file.wasm>   # 单模块体积分析
node mvp\tools\wasm-globals.mjs  <file.wasm>

node tools\bench-node.mjs             # PC（JIT）吞吐基线：与真机 bench-probe 同输入同循环，
                                     #   给 iOS/Android 读数当第三个对照点
node tools\knife-node.mjs <f1> <f2>  # 两刀（area 逐面求和 / length 逐边去重）在样本上砍掉了多少 wasm 工作量
                                     #   自证：box.step 的 240/480/2200 必须逐位复现，否则以非零码退出
node tools\verify-verbatim-move.cjs   # 诊断面「逐字搬运」核对（基线钉在 7acf336，29 个方法逐个比对）
```

---

## 4. Golden 比对的误差口径

| 改动类型 | 容差 |
|---|---|
| 解析 / 测量业务逻辑 | 相对误差 < 1e-6；解析精确值 < 1e-9 |
| wasm 重建（裁剪/拆分） | 误差须为 **0** |
| DWG 转换路径 | golden 相对误差 < 1e-6 |

> ⚠️ `length` 的 golden 值已从 480 改为 240（2026-10-03「两刀」改造：旧实现对闭合实体重复积分了每条边）。**别看着「和历史值不同」就改回去**，推导见 `core/worker-tests.js`。
