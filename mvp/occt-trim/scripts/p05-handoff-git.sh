#!/usr/bin/env bash
# 交接准备：为 WSL 侧两个工作目录建立/完善本地 git 管理
#   1) ~/p05-split         — 新建仓库（已完成初提交，此处补 profile.data）
#   2) ~/mvp-occt-build/occt-wasm — 新增 poc-trim-names 分支（保留 name 段的构建配置）
set -euo pipefail
export EMSDK_QUIET=1
# shellcheck disable=SC1091
source ~/emsdk/emsdk_env.sh >/dev/null
export PATH="$HOME/bin:$PATH"
[ -f ~/.cargo/env ] && source ~/.cargo/env

echo "================ 1) p05-split：补 profile.data ================"
cp /mnt/e/workspace/coding-agent/minicad-viewer/mvp/occt-trim/profile.data ~/p05-split/profile.data
cd ~/p05-split
git add -A
git -c user.name=POC -c user.email=poc@local commit -q -m "补 profile.data（BREP workload 采集的 wasm-split profile）" || echo "  （无变化）"
git log --oneline | head -3

echo
echo "================ 2) occt-wasm：新增 poc-trim-names 分支 ================"
cd ~/mvp-occt-build/occt-wasm
git checkout -q -- . 2>/dev/null || true
git checkout -q poc-trim
git branch -D poc-trim-names 2>/dev/null || true
git checkout -q -b poc-trim-names poc-trim

echo "  -- 应用 -g 补丁（保留 name 段，供 wasm-split 按名拆分） --"
python3 - <<'PY'
import re
p = 'xtask/src/build.rs'
s = open(p).read()
changed = []
m = re.search(r'let c_flags = "([^"]*)"', s)
if m and '-g' not in m.group(1):
    s = s.replace(m.group(0), m.group(0).replace('-Os ', '-Os -g '), 1)
    changed.append('c_flags += -g')
if '"-g".into(),' not in s:
    anchor = '        "-lembind".into(),\n'
    if anchor in s:
        s = s.replace(anchor, anchor + '        "-g".into(),\n', 1)
        changed.append('link += -g')
for wo, wn in [
    ('{wasm_opt_bin} -O4 --strip-debug --strip-producers', '{wasm_opt_bin} -O4 -g --strip-producers'),
    ('{wasm_opt_bin} -O4 --strip-producers', '{wasm_opt_bin} -O4 -g --strip-producers'),
]:
    if wo in s:
        s = s.replace(wo, wn, 1)
        changed.append('wasm-opt: --strip-debug -> -g')
        break
open(p, 'w').write(s)
print('   已修改:', changed)
PY

echo "  -- 记录说明文件 --"
cat > POC_NOTES.md <<'EOF'
# POC 分支说明（MiniCAD Viewer 离线 STEP 可行性验证）

本仓库为 [andymai/occt-wasm](https://github.com/andymai/occt-wasm) 的本地 fork，用于
MiniCAD Viewer 微信小程序可行性验证（POC）。**上游代码位于 `main` 分支，未改动。**

## 分支

| 分支 | 内容 |
|---|---|
| `main` | 上游原样（勿动） |
| `poc-trim` | **裁剪构建**：保守 flags（`-fexceptions -Os`，去 SIMD/EH/tail-call）、`-sDYNAMIC_EXECUTION=0`、`-sTEXTDECODER=1`、INITIAL_MEMORY 32MB、EXPORT_ES6=0、facade 205→48 方法、EXCLUDED_LIBS +18 |
| `poc-trim-brep` | 在 `poc-trim` 基础上**再去 STEP 读链**（`importStep` + TKDESTEP/TKXSBase）→ BREP-only |
| `poc-trim-names` | 在 `poc-trim` 基础上**保留 name 段**（对象/链接/wasm-opt 三处 `-g` + 去 `--strip-debug`）→ 供 `wasm-split` 按名拆分 |
| （`poc-trim`/`poc-trim-brep` 的 `-g` 变体） | 由脚本 `p05-build-g.sh` / `p05-brep-closure2.sh` 临时应用 |

## 构建入口

```bash
source ~/emsdk/emsdk_env.sh          # emsdk 5.0.3
export PATH="$HOME/bin:$PATH"        # 用户级 ninja

git checkout poc-trim        && cargo xtask build --release --size   # 生产裁剪产物
git checkout poc-trim-names  && cargo xtask build --release --size   # 带名产物（拆分用）
```

> 注：OCCT 静态库在首次构建后缓存于 `occt/build/`；切换分支只影响链接与 facade。
> OCCT 子模块指向上游未改动（`055a9a8`，OCCT V8.0.1）。

## 相关脚本与报告（Windows 仓库）

- 补丁与脚本：`minicad-viewer/mvp/occt-trim/scripts/`
- 拆分工作目录：`~/p05-split`（独立 git 仓库）
- 报告：`mvp/logs/p05-progress.md`、`mvp/logs/p05-device-results.md`
EOF

git add -A
git -c user.name=POC -c user.email=poc@local commit -q -m "POC: 新增 poc-trim-names 分支（保留 name 段的构建配置）+ 分支说明

置: 对象/链接/wasm-opt 三处加 -g、去 wasm-opt --strip-debug
用途: 为 wasm-split 按名拆分提供带 name 段的模块（P0.5 拆分流水线前置）"
git checkout -q poc-trim

echo
echo "================ 结果 ================"
echo "-- occt-wasm 分支 --"
git branch -v
echo
echo "-- 工作区状态（应干净） --"
git status --short | head -3
git -C occt status --short | head -3
echo
echo "-- p05-split --"
cd ~/p05-split && git log --oneline | head -3 && git ls-files
echo HANDOFF_GIT_DONE
