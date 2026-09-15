#!/usr/bin/env bash
# P0.5 关键步骤：重建 BREP-only（带 name 段）→ 提取 BREP 闭包函数名
#   目的：BREP-only 构建经链接器 DCE 后的函数集 = 精确的 BREP 闭包。
#   用它做 --keep-funcs 可把 primary 收敛到 BREP 核心，secondary 收敛到 STEP 闭包。
# 状态机：poc-trim(-g 脏) → 丢弃 → poc-trim-brep + -g → 链接 → 提名字 → 回 poc-trim + 恢复 -g
set -euo pipefail
export EMSDK_QUIET=1
# shellcheck disable=SC1091
source ~/emsdk/emsdk_env.sh >/dev/null
export PATH="$HOME/bin:$PATH"
[ -f ~/.cargo/env ] && source ~/.cargo/env
cd ~/mvp-occt-build/occt-wasm

apply_g_patches() {
  python3 - <<'PY'
p = 'xtask/src/build.rs'
s = open(p).read()
changed = False
old = 'let c_flags = "-fexceptions -Os -ffunction-sections -fdata-sections -DIGNORE_NO_ATOMICS=1 -DOCCT_NO_PLUGINS";'
if old in s and '-g ' not in s.split('let c_flags')[1].split(';')[0]:
    s = s.replace(old, old.replace('-fexceptions -Os', '-fexceptions -Os -g')); changed = True
anchor = '        "-lembind".into(),\n'
if anchor in s and '"-g".into(),' not in s:
    s = s.replace(anchor, anchor + '        "-g".into(),\n', 1); changed = True
wo = '{wasm_opt_bin} -O4 --strip-producers'
wn = '{wasm_opt_bin} -O4 -g --strip-producers'
if wo in s:
    s = s.replace(wo, wn, 1); changed = True
if changed:
    open(p, 'w').write(s)
    print('  -g patches: applied')
else:
    print('  -g patches: already present or n/a')
PY
}

echo "== 1) 保存当前分支名并丢弃脏改动 =="
ORIG=$(git rev-parse --abbrev-ref HEAD)
echo "  当前分支: $ORIG"
git checkout -- . 2>/dev/null || true
git checkout -q poc-trim-brep
echo "  已切换到 poc-trim-brep"

echo
echo "== 2) 应用 -g 补丁并重链（OCCT 库已带 -g 缓存，约 3 分钟） =="
apply_g_patches
rm -rf build dist
cargo xtask build --release --size 2>&1 | tail -3
ls -la dist/occt-wasm.wasm

echo
echo "== 3) 提取 BREP 闭包函数名（转义形式直接写文件） =="
node /mnt/e/workspace/coding-agent/minicad-viewer/mvp/tools/wasm-func-names.mjs dist/occt-wasm.wasm 2>&1 | head -5
# 全部函数名（原始）→ 转义 → 存到 p05-split
node /mnt/e/workspace/coding-agent/minicad-viewer/mvp/tools/wasm-func-names.mjs dist/occt-wasm.wasm \
  --filter '.' --out ~/p05-split/brep-funcs-raw.txt 2>&1 | tail -3
node /mnt/e/workspace/coding-agent/minicad-viewer/mvp/tools/p05-escape-funcs.mjs \
  ~/p05-split/brep-funcs-raw.txt ~/p05-split/brep-funcs-escaped.txt
wc -l ~/p05-split/brep-funcs-escaped.txt

echo
echo "== 4) 切回原分支并恢复 -g 补丁 =="
git checkout -- . 2>/dev/null || true
git checkout -q "$ORIG"
apply_g_patches
echo "  已回到 $ORIG"

echo
echo "== 5) 对照：全量构建的函数数 =="
wc -l ~/p05-split/step-funcs-escaped.txt
echo P05_BREP_FUNCS_DONE
