#!/usr/bin/env python3
"""apply-trim.py — 对 WSL 内 occt-wasm 树应用 POC 裁剪修改（Phase C 第 8 步）。

内容（与 mvp/occt-trim/README.md 一致）：
1. flags 保守化（build.rs 三处 + wasm-opt enable 清单）
2. 内存参数（INITIAL_MEMORY 128MB→32MB）
3. glue 形态（EXPORT_ES6=0，去 EVAL_CTORS，去 bundler patch 调用）
4. facade 裁剪（config.rs MethodSpec 清单 + occt_kernel.h + kernel.cpp + emitter.rs 四个结构体注册）
5. EXCLUDED_LIBS 扩充

运行后自动 `cargo xtask codegen` 重新生成 facade，并在 git 分支 poc-trim 上提交。
用法：wsl -d Ubuntu -- python3 /mnt/e/workspace/coding-agent/minicad-viewer/mvp/occt-trim/scripts/apply-trim.py
"""
import re
import subprocess
import sys
from pathlib import Path

# --brep-only：实验变体，去掉 STEP 读器（importStep）以量化 TKDESTEP 体积占比
BREP_ONLY = "--brep-only" in sys.argv

REPO = Path.home() / "mvp-occt-build" / "occt-wasm"

# ── 保留的方法（其余全部裁掉） ──
KEEP = {
    # io（读侧；importStep 走 STEPControl_Reader，不依赖 XCAF 读链）
    "importStep", "fromBREP",
    # tessellate 族（meshShape/meshBatch 与 tessellate 同路径；POC 裁 wireframe 以省 GCPnts/BRepAdaptor 链）
    "tessellate", "tessellateRelative", "meshShape", "meshBatch",
    # hasTriangulation
    "hasTriangulation",
    # 拓扑查询/类型谓词
    "getShapeType", "getSubShapes", "subShapeCount", "subShapeHashes",
    "distanceBetween", "isSame", "isEqual", "isNull", "hashCode",
    "shapeOrientation", "iterShapes", "edgeToFaceMap", "downcast",
    "adjacentFaces", "sharedEdges",
    # 测量（裁 containsPoint：BRepClass3d 分类器，省一块）
    "getBoundingBox", "getVolume", "getSurfaceArea", "getLength",
    "getCenterOfMass", "getInertia", "getLinearCenterOfMass",
    "getSurfaceCenterOfMass", "vertexPosition", "surfaceType",
    # 曲线查询（选边测量所需）
    "curveType", "curvePointAtParam", "curveParameters", "curveIsClosed",
    "curveLength",
    # arena / 基础设施
    "release", "releaseAll", "checkpoint", "releaseSince", "getShapeCount",
    "makeNullShape",
    # 堆批量 marshalling
    "allocBytes", "freeBytes", "vectorF64FromHeap", "vectorU32FromHeap",
    "vectorI32FromHeap",
}

EXTRA_EXCLUDED_LIBS = [
    "libTKBO.a", "libTKBool.a", "libTKPrim.a", "libTKOffset.a",
    "libTKFillet.a", "libTKHLR.a",
    "libTKCAF.a", "libTKXCAF.a", "libTKVCAF.a", "libTKLCAF.a", "libTKCDF.a",
    "libTKDE.a", "libTKDEGLTF.a", "libTKDESTL.a", "libTKRWMesh.a",
    "libTKService.a", "libTKV3d.a", "libTKExpress.a",
]

if BREP_ONLY:
    # 实验变体：去掉 STEP 读链（TKDESTEP 27.9MB archive 是体积主体）
    KEEP.discard("importStep")
    EXTRA_EXCLUDED_LIBS += ["libTKDESTEP.a", "libTKXSBase.a"]

fails = []

def check(cond, msg):
    if not cond:
        fails.append(msg)
        print(f"FAIL: {msg}")

def read(p):
    return REPO.joinpath(p).read_text(encoding="utf-8")

def write(p, s):
    REPO.joinpath(p).write_text(s, encoding="utf-8", newline="\n")

def sub_once(text, old, new, what, count=1):
    n = text.count(old)
    check(n == count, f"{what}: 期望出现 {count} 次，实际 {n} 次")
    return text.replace(old, new)

def run(cmd, **kw):
    print("+", " ".join(cmd))
    return subprocess.run(cmd, cwd=REPO, check=True, **kw)

# ─────────────────────────────────────────────────────────────────
# 0. 前置检查与分支
# ─────────────────────────────────────────────────────────────────
if not REPO.exists():
    sys.exit(f"repo not found: {REPO}")

# 若工作区有未提交改动（上次运行中断等），先丢弃已跟踪文件的修改，保证可重跑
subprocess.run(["git", "checkout", "--", "."], cwd=REPO, check=False)

status = subprocess.run(["git", "status", "--porcelain"], cwd=REPO,
                        capture_output=True, text=True).stdout.strip()
check(not status, f"工作区不干净（先 commit/stash）: {status[:200]}")
if fails:
    sys.exit(1)

# 基线分支（origin/HEAD 指向的默认分支）
head = subprocess.run(["git", "symbolic-ref", "--short", "refs/remotes/origin/HEAD"],
                      cwd=REPO, capture_output=True, text=True).stdout.strip() or "origin/main"
print("base:", head)
run(["git", "checkout", "-q", head])
BRANCH = "poc-trim-brep" if BREP_ONLY else "poc-trim"
run(["git", "branch", "-q", "-D", BRANCH]) if subprocess.run(
    ["git", "rev-parse", "--verify", BRANCH], cwd=REPO,
    capture_output=True).returncode == 0 else None
run(["git", "checkout", "-q", "-b", BRANCH])

# ─────────────────────────────────────────────────────────────────
# 1. build.rs：flags / 内存 / glue 形态 / EXCLUDED_LIBS / wasm-opt / bundler patch
# ─────────────────────────────────────────────────────────────────
b = read("xtask/src/build.rs")

# 1a. OCCT cmake C/CXX flags：-fwasm-exceptions → -fexceptions（JS 异常模拟），去 -msimd128。
#     注：emcc 5.x 默认注入 -fignore-exceptions（C++ throw/catch 语义失效，见 probes/ehcheck.sh），
#     保守构建必须显式 -fexceptions 保留异常语义。
b = sub_once(
    b,
    'let c_flags = "-fwasm-exceptions -O3 -msimd128 -DIGNORE_NO_ATOMICS=1 -DOCCT_NO_PLUGINS";',
    'let c_flags = "-fexceptions -Os -ffunction-sections -fdata-sections'
    ' -DIGNORE_NO_ATOMICS=1 -DOCCT_NO_PLUGINS";',
    "cmake c_flags",
)

# 1b. facade em++ 编译 flags（同上；-Os + 函数段供链接期 gc）
b = sub_once(
    b,
    '"em++ -std=c++17 -fwasm-exceptions -O3 -msimd128\n',
    '"em++ -std=c++17 -fexceptions -Os -ffunction-sections -fdata-sections\n',
    "facade em++ flags",
)

# 1c. 链接 flags：-fwasm-exceptions → -fexceptions；去掉 -msimd128 / -mtail-call；
#     加 -Wl,--gc-sections（配合函数段做函数粒度死代码消除）
b = sub_once(b, '        "-fwasm-exceptions".into(),\n', '        "-fexceptions".into(),\n',
             "link flag EH")
for flag in ('"-msimd128".into(),', '"-mtail-call".into(),'):
    b = sub_once(b, f"        {flag}\n", "", f"link flag {flag}")
b = sub_once(
    b,
    '        "-sEXPORTED_RUNTIME_METHODS=[\\"FS\\",\\"HEAP32\\",\\"HEAPF32\\",\\"HEAPU32\\"]".into(),\n',
    '        "-sEXPORTED_RUNTIME_METHODS=[\\"FS\\",\\"HEAP32\\",\\"HEAPF32\\",\\"HEAPU32\\"]".into(),\n'
    '        "-Wl,--gc-sections".into(),\n',
    "link gc-sections",
)

# 1d. 内存：INITIAL_MEMORY 128MB → 32MB（保留 growth/4GB 上限/8MB 栈）
b = sub_once(b, '"-sINITIAL_MEMORY=134217728".into(),', '"-sINITIAL_MEMORY=33554432".into(),',
             "INITIAL_MEMORY")

# 1e. glue 形态：EXPORT_ES6 0；去 EVAL_CTORS；
#     DYNAMIC_EXECUTION=0 关键：微信小程序 appservice 禁用 eval/new Function，
#     而 embind 默认用 new Function 生成 method invoker → 返回对象 → createNamedFunction 的
#     body.apply 抛 "Function.prototype.apply was called on [object Object]"。此设置让 emscripten
#     改用非动态代码生成的 invoker 路径（专为 CSP 受限环境设计）。
b = sub_once(b, '"-sEXPORT_ES6=1".into(),', '"-sEXPORT_ES6=0".into(),', "EXPORT_ES6")
b = sub_once(
    b,
    '        "-sEXPORT_ES6=0".into(),\n',
    '        "-sEXPORT_ES6=0".into(),\n'
    '        "-sDYNAMIC_EXECUTION=0".into(),\n'
    '        "-sTEXTDECODER=1".into(),\n',
    "GLUE_FLAGS",
)
b = sub_once(b, '        "-sEVAL_CTORS=2".into(),\n', "", "EVAL_CTORS")

# 1f. wasm-opt：去 --enable-exception-handling --enable-simd --enable-tail-call
b = sub_once(
    b,
    "        --enable-exception-handling --enable-simd --enable-tail-call\n",
    "",
    "wasm-opt enable flags",
)

# 1g. EXPORT_ES6=0 的 glue 不含 node:module import → patch_glue_for_bundlers 会 bail，去掉调用
b = sub_once(b, "    patch_glue_for_bundlers(&root)?;\n", "", "patch_glue_for_bundlers call")

# 1h. EXCLUDED_LIBS 扩充
extra = "".join(f'    "{lib}",\n' for lib in EXTRA_EXCLUDED_LIBS)
b = sub_once(
    b,
    '    "libTKHelix.a",\n];',
    '    "libTKHelix.a",\n'
    "    // POC trim: facade 不再引用的建模/交换/框架工具链\n"
    "    // （importStep 走 STEPControl_Reader 而非 XCAF 读链，XCAF 全部可裁）\n"
    + extra + "];",
    "EXCLUDED_LIBS",
)

write("xtask/src/build.rs", b)

# ─────────────────────────────────────────────────────────────────
# 2. config.rs：按 KEEP 清单裁 MethodSpec
# ─────────────────────────────────────────────────────────────────
c = read("xtask/src/codegen/config.rs")

m = re.search(r"static TARGET_METHODS: &\[MethodSpec\] = &\[\n", c)
check(m is not None, "TARGET_METHODS 数组起点未找到")
start = m.end()

lines = c[start:].split("\n")
out_lines = []
chunk = []          # 当前 MethodSpec 条目（含前导注释行）
in_entry = False
removed, kept = [], []

def flush_chunk():
    global chunk
    if not chunk:
        return
    body = "\n".join(chunk)
    nm = re.search(r'name:\s*"([^"]+)"', body)
    if nm is None:
        # 非条目尾部（如 `];` 之前的空行）——原样保留
        out_lines.extend(chunk)
    else:
        name = nm.group(1)
        if name in KEEP:
            kept.append(name)
            out_lines.extend(chunk)
        else:
            removed.append(name)
    chunk = []

for ln in lines:
    if ln.startswith("    MethodSpec {"):
        flush_chunk()
        in_entry = True
        chunk = [ln]
    elif in_entry and ln == "    },":
        chunk.append(ln)
        in_entry = False
        flush_chunk()
    elif in_entry:
        chunk.append(ln)
    else:
        # 条目之间的注释/空行 → 挂到下一个条目
        chunk.append(ln)
flush_chunk()

check(in_entry is False, "解析结束时仍在条目内部")
missing = KEEP - set(kept)
check(not missing, f"KEEP 中的方法未在 config.rs 找到: {sorted(missing)}")
check(len(set(kept)) == len(kept), "kept 出现重复")

write("xtask/src/codegen/config.rs", c[:start] + "\n".join(out_lines))
print(f"config.rs: 保留 {len(kept)} 个方法，裁掉 {len(removed)} 个")

# ─────────────────────────────────────────────────────────────────
# 3. occt_kernel.h：裁方法声明 + 四个结构体 + XCAF 助手/包含/成员
# ─────────────────────────────────────────────────────────────────
h = read("facade/include/occt_kernel.h")

# 3a. XCAF 相关 include（TopoDS_Shape 保留）
for inc in ("#include <TDF_Label.hxx>\n", "#include <TDocStd_Application.hxx>\n",
            "#include <TDocStd_Document.hxx>\n"):
    h = sub_once(h, inc, "", f"header include {inc}")

# 3b. XCAF 助手声明
h = sub_once(
    h,
    "// XCAF helpers (defined in kernel.cpp, used by generated xcaf methods)\n"
    "const Handle(TDocStd_Application) & getXCAFApp();\n"
    "TDF_Label lookupLabel(const std::map<int, TDF_Label>& registry, int labelId);\n\n",
    "",
    "header XCAF helpers",
)

# 3c. 四个结构体（含文档注释）
for s in ("EvolutionData", "ProjectionData", "NurbsCurveData", "XCAFLabelInfo"):
    pat = re.compile(r"/// [^\n]*\nstruct " + s + r" \{[^}]*\};\n\n", re.S)
    h, n = pat.subn("", h)
    check(n == 1, f"header struct {s} 未删除（匹配 {n} 次）")

# 3d. 私有区 XCAF 文档存储成员
h = sub_once(
    h,
    "\n    // XCAF document storage\n"
    "    struct XCAFDocRecord {\n"
    "        Handle(TDocStd_Document) doc;\n"
    "        std::map<int, TDF_Label> labelRegistry;\n"
    "        int nextLabelId = 1;\n"
    "    };\n"
    "    std::map<uint32_t, XCAFDocRecord> xcafDocs_;\n"
    "    uint32_t nextXcafId_ = 1;\n",
    "\n",
    "header XCAFDocRecord",
)

# 3e. 裁掉的方法声明（config_names - KEEP）
for name in removed:
    pat = re.compile(r"^[ \t]+[^\n;{}]*\b" + re.escape(name) + r"\s*\([^;]*\);\n", re.M)
    h, n = pat.subn("", h)
    if n != 1:
        # 少数方法可能在头文件中不存在或签名跨行形态特殊——记为警告
        print(f"  WARN: header decl {name}: 匹配 {n} 次")

write("facade/include/occt_kernel.h", h)

# ─────────────────────────────────────────────────────────────────
# 4. kernel.cpp：去 XCAF 助手实现与 include
# ─────────────────────────────────────────────────────────────────
k = read("facade/src/kernel.cpp")
k = sub_once(k, "#include <XCAFApp_Application.hxx>\n", "", "kernel.cpp XCAFApp include")
k = sub_once(
    k,
    "// --- XCAF helpers (used by generated xcaf methods) ---\n\n"
    "const Handle(TDocStd_Application) & getXCAFApp() {\n"
    "    static Handle(TDocStd_Application) app;\n"
    "    if (app.IsNull()) {\n"
    "        app = XCAFApp_Application::GetApplication();\n"
    "    }\n"
    "    return app;\n"
    "}\n\n"
    "TDF_Label lookupLabel(const std::map<int, TDF_Label>& registry, int labelId) {\n"
    "    auto it = registry.find(labelId);\n"
    "    if (it == registry.end()) {\n"
    "        throw std::runtime_error(\"invalid label ID: \" + std::to_string(labelId));\n"
    "    }\n"
    "    return it->second;\n"
    "}\n\n",
    "",
    "kernel.cpp XCAF helpers",
)
write("facade/src/kernel.cpp", k)

# ─────────────────────────────────────────────────────────────────
# 5. emitter.rs：去掉四个已裁结构体的 Embind 注册（无条件发射的静态块）
# ─────────────────────────────────────────────────────────────────
e = read("xtask/src/codegen/emitter.rs")
for s in ("ProjectionData", "NurbsCurveData", "EvolutionData", "XCAFLabelInfo"):
    pat = re.compile(
        r'    let _ = writeln!\(buf, "    // ' + s + r'"\);\n.*?close_embind_chain\(&mut buf\);\n    let _ = writeln!\(buf\);\n\n',
        re.S,
    )
    e, n = pat.subn("", e)
    check(n == 1, f"emitter.rs {s} 注册块未删除（匹配 {n} 次）")
write("xtask/src/codegen/emitter.rs", e)

# ─────────────────────────────────────────────────────────────────
# 6. 重新生成 facade
# ─────────────────────────────────────────────────────────────────
run(["bash", "-lc", "[ -f ~/.cargo/env ] && . ~/.cargo/env; cargo xtask codegen"])

# 7. 提交
run(["git", "add", "-A"])
run(["git", "-c", "user.name=POC", "-c", "user.email=poc@local",
     "commit", "-q", "-m",
     "POC trim: conservative flags + read-only facade subset\n\n"
     "- drop -fwasm-exceptions/-msimd128/-mtail-call (WXWebAssembly conservative posture)\n"
     "- INITIAL_MEMORY 128MB -> 32MB; EXPORT_ES6=0; drop EVAL_CTORS\n"
     "- facade: keep STEP/BREP read, tessellate family, topology query,\n"
     "  measurement, arena + heap marshalling (50 methods); drop the rest\n"
     "- EXCLUDED_LIBS: +18 toolkits (XCAF/CAF chain, booleans, prim, offset,\n"
     "  fillet, HLR, glTF/STL/RWMesh exchange, Service/V3d, Express)\n"
     "- wasm-opt: drop EH/SIMD/tail-call enables"])

# 8. 导出 patch 交付物
patches_dir = "/mnt/e/workspace/coding-agent/minicad-viewer/mvp/occt-trim/patches"
run(["bash", "-lc", f"mkdir -p {patches_dir} && rm -f {patches_dir}/*.patch"])
base_ref = head
run(["git", "format-patch", "--stdout", f"{base_ref}..{BRANCH}"],
    stdout=open(f"{patches_dir}/0001-{'brep-only' if BREP_ONLY else 'poc-trim'}.patch", "w"))

print()
if fails:
    print("存在失败项：")
    for f_ in fails:
        print(" -", f_)
    sys.exit(1)
print("APPLY_TRIM_DONE")
print(f"kept={len(kept)} removed={len(removed)}")
