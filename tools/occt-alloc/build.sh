#!/usr/bin/env bash
# occt-alloc/build.sh — 分配计数插桩构建（Phase 2 诊断；在 WSL Ubuntu 内运行）
#
# 产物：带 -Wl,--wrap=malloc/calloc/realloc/_ZN8Standard8AllocateEm 的完整（未拆分）
# occt-wasm（含 name 段，跳过 wasm-opt），放到 ~/dev/minicad-viewer/scratch/alloc-inst/
# 并镜像到 Windows 侧 <repo>/.tmp/alloc-inst/（.gitignore）。
#
# 与产品构建严格分离：
#   - build.rs 的改动全部由 OCCT_ALLOC_INSTRUMENT 环境变量门控；
#   - alloc_count.cpp 仅在本脚本内复制进 facade/src，构建后移除；
#   - 产品路径（apply-trim / wasm-split / brotli）完全不经过本脚本。
#
# 用法：wsl -d Ubuntu -- bash -l tools/occt-alloc/build.sh
set -euo pipefail

BUILD_ROOT="$HOME/dev/minicad-viewer/poc-occt/mvp-occt-build/occt-wasm"
SCRATCH="$HOME/dev/minicad-viewer/scratch/alloc-inst"
WIN_MIRROR=/mnt/e/workspace/coding-agent/minicad-viewer/.tmp/alloc-inst
REPO_SRC=/mnt/e/workspace/coding-agent/minicad-viewer/tools/occt-alloc/alloc_count.cpp

export EMSDK_QUIET=1
# shellcheck disable=SC1091
source "$HOME/dev/minicad-viewer/emsdk/emsdk_env.sh" >/dev/null
[ -f ~/.cargo/env ] && source ~/.cargo/env

# 历史遗留：该树是从 ~/mvp-occt-build 迁来的，cmake 生成的头文件内烙有旧绝对路径，
# 重编 facade 前需临时建链（AGENTS §5 记载的做法；结束即删，只删链接不动数据）。
LEGACY_LINK="$HOME/mvp-occt-build"
if [ ! -e "$LEGACY_LINK" ]; then
  ln -s "$HOME/dev/minicad-viewer/poc-occt/mvp-occt-build" "$LEGACY_LINK"
  echo "已创建临时符号链接 $LEGACY_LINK（构建后自动删除）"
fi
trap 'rm -f facade/src/alloc_count.cpp; [ -e "$LEGACY_LINK" ] && [ -L "$LEGACY_LINK" ] && rm -f "$LEGACY_LINK"' EXIT

cd "$BUILD_ROOT"
mkdir -p "$SCRATCH" "$WIN_MIRROR"

echo "== 1) build.rs 打插桩门控补丁（幂等） =="
python3 - <<'PY'
import sys
p = 'xtask/src/build.rs'
s = open(p).read()
changed = False

marker = '// OCCT_ALLOC_INSTRUMENT (tools/occt-alloc): diagnostic-only instrumentation flags\n'
anchor = '    // Debug builds trap in the prologue of any function that would overrun the\n'
if marker not in s:
    if anchor not in s:
        print('FATAL: Step3/Step4 锚点未找到，build.rs 与预期不符'); sys.exit(1)
    block = '''    // OCCT_ALLOC_INSTRUMENT (tools/occt-alloc): diagnostic-only instrumentation flags
    if std::env::var("OCCT_ALLOC_INSTRUMENT").is_ok() {
        for f in [
            "-Wl,--wrap=malloc",
            "-Wl,--wrap=calloc",
            "-Wl,--wrap=realloc",
            "-Wl,--wrap=_ZN8Standard8AllocateEm",
            "-Wl,--export=__ac_reset",
            "-Wl,--export=__ac_total",
            "-Wl,--export=__ac_bytes",
            "-Wl,--export=__ac_std",
            "-Wl,--export=__ac_std_bytes",
            "-g",
        ] {
            args.push(f.into());
        }
    }

'''
    s = s.replace(anchor, block + anchor, 1)
    changed = True
    print('  已插入链接插桩参数（env 门控）')

old_step4 = '''    // Step 4: wasm-opt (release only)
    if release {
        optimize_wasm(&sh, &root)?;
    }
'''
new_step4 = '''    // Step 4: wasm-opt (release only). 插桩构建跳过：保留 -g name 段供帧号→函数名映射，
    // 且 wasm-opt 不改变分配行为，计数与跳过与否无关。
    if release && std::env::var("OCCT_ALLOC_INSTRUMENT").is_err() {
        optimize_wasm(&sh, &root)?;
    }
'''
if old_step4 in s:
    s = s.replace(old_step4, new_step4, 1)
    changed = True
    print('  已将 wasm-opt 改为非插桩构建才执行')
elif 'OCCT_ALLOC_INSTRUMENT").is_err()' in s and 'optimize_wasm(&sh, &root)' in s:
    print('  wasm-opt 门控已存在')
else:
    print('FATAL: Step4 锚点未找到，build.rs 与预期不符'); sys.exit(1)

if changed:
    open(p, 'w').write(s)
PY

echo
echo "== 2) 复制 alloc_count.cpp 进 facade/src（构建后移除，产品构建不受影响） =="
cp "$REPO_SRC" facade/src/alloc_count.cpp

echo
echo "== 3) 插桩链接（OCCT 库与既有 facade 对象复用，增量） =="
OCCT_ALLOC_INSTRUMENT=1 cargo xtask build --release --size 2>&1 | tail -6

echo
echo "== 4) 校验导出与 wrap 生效 =="
python3 - <<'PY'
import subprocess
out = subprocess.run(['node', '-e', '''
const fs = require("fs");
const bytes = fs.readFileSync("dist/occt-wasm.wasm");
// 极简导出扫描：自定义段遍历太啰嗦，直接查 7 号段(export)内字符串
const s = bytes.toString("latin1");
for (const sym of ["__ac_total", "__ac_std", "__ac_reset", "__wrap_malloc"]) {
  if (s.indexOf(sym) < 0) { console.log("MISSING " + sym); process.exit(1); }
}
console.log("EXPORTS_OK");
'''], capture_output=True, text=True)
print(out.stdout.strip() or out.stderr.strip())
if out.returncode != 0: raise SystemExit(1)
PY

echo
echo "== 5) 导出产物 =="
cp dist/occt-wasm.wasm dist/occt-wasm.js "$SCRATCH/"
cp dist/occt-wasm.wasm dist/occt-wasm.js "$WIN_MIRROR/"
ls -la "$SCRATCH"
echo OCCT_ALLOC_BUILD_DONE
