# occt-trim — 裁剪构建（POC 复现说明）

目标：把 [andymai/occt-wasm](https://github.com/andymai/occt-wasm)（OCCT V8.0.1，Embind + Emscripten）
裁剪为微信小程序可容纳的保守 flags 构建，判定 G1（`.wasm.br` ≤ 1.9MB）。

## 目录

```
occt-trim/
├── scripts/
│   ├── wsl-setup.sh            # WSL 环境准备（用户级 ninja / rapidjson / rust 1.95 / emsdk 5.0.3 校验）
│   ├── wsl-build-baseline.sh   # 基线（原版激进 flags）构建 → 验证管线 + 产出 stock 参考 dist
│   ├── apply-trim.py           # 对 WSL 内 occt-wasm 树应用全部裁剪修改（生成 git 分支 poc-trim）
│   ├── wsl-build-trim.sh       # 裁剪构建（保守 flags + 裁剪 facade）
│   └── wsl-export-trim.sh      # 导出 dist/补丁到 mvp/
├── patches/                    # apply-trim.py 产出的 git patch 文件（交付物）
├── dist-baseline/              # 基线构建产物副本（occt-wasm.js + occt-wasm.wasm）
└── dist-trim/                  # 裁剪构建产物副本（occt-wasm.js + occt-wasm.wasm + occt.wasm.br）
```

## WSL 复现步骤（Ubuntu，用户 `linxiang`）

1. **环境准备**（约 10 分钟 + 下载）
   ```bash
   # Windows 侧执行：
   wsl -d Ubuntu -- bash -l /mnt/e/workspace/coding-agent/minicad-viewer/mvp/occt-trim/scripts/wsl-setup.sh
   # 内容：~/bin/ninja（用户级，无 sudo）、occt-wasm/3rdparty/rapidjson、rust 1.95（rust-toolchain.toml 钉定）、emsdk 5.0.3
   # emsdk 若未安装：
   #   git clone https://github.com/emscripten-core/emsdk ~/emsdk && cd ~/emsdk && ./emsdk install 5.0.3 && ./emsdk activate 5.0.3
   ```

2. **获取源码**（约 532MB，含 OCCT 子模块）
   ```bash
   wsl -d Ubuntu -- bash -lc "mkdir -p ~/mvp-occt-build && cd ~/mvp-occt-build \
     && git clone https://github.com/andymai/occt-wasm && cd occt-wasm \
     && git submodule update --init --depth 1"
   ```

3. **基线构建**（原版管线验证；OCCT 静态库约 30-60 分钟）
   ```bash
   wsl -d Ubuntu -- bash -l /mnt/e/workspace/coding-agent/minicad-viewer/mvp/occt-trim/scripts/wsl-build-baseline.sh
   ```

4. **应用裁剪补丁并构建**（先重配 OCCT（保守 flags），再裁剪 facade + 链接参数）
   ```bash
   wsl -d Ubuntu -- bash -l /mnt/e/workspace/coding-agent/minicad-viewer/mvp/occt-trim/scripts/apply-trim.py
   wsl -d Ubuntu -- bash -l /mnt/e/workspace/coding-agent/minicad-viewer/mvp/occt-trim/scripts/wsl-build-trim.sh
   ```

5. **导出产物**（dist 副本 + git patch 交付物 + wasm.br + 分发到 miniprogram）
   ```bash
   wsl -d Ubuntu -- bash -l /mnt/e/workspace/coding-agent/minicad-viewer/mvp/occt-trim/scripts/wsl-export-trim.sh
   # 然后到 Windows 侧：
   #   node mvp/tools/brotli.mjs --wasm mvp/occt-trim/dist-trim/occt-wasm.wasm
   #   node mvp/tools/size-guard.mjs
   ```

## 裁剪内容（相对 upstream 的全部修改）

1. **flags 保守化**（`xtask/src/build.rs` 三处）
   - OCCT cmake `CMAKE_C/CXX_FLAGS`：去掉 `-fwasm-exceptions -msimd128`
   - facade em++ 编译 flags：同上
   - 链接 flags：去掉 `-fwasm-exceptions -msimd128 -mtail-call`
   - wasm-opt：去掉 `--enable-exception-handling --enable-simd --enable-tail-call`
   （保留 Emscripten JS 异常模拟；WXWebAssembly 兼容性见 V0 探针矩阵）
2. **内存参数**：`-sINITIAL_MEMORY` 128MB → 32MB（保留 `ALLOW_MEMORY_GROWTH`、`MAXIMUM_MEMORY=4GB`、`STACK_SIZE=8MB`）
3. **glue 形态**：`-sEXPORT_ES6=1` → `0`（小程序 require 兼容）；去掉 `-sEVAL_CTORS=2`；
   保留 `-sMODULARIZE=1 -sEXPORT_NAME=createOcctWasm -sEXPORT_EXCEPTION_HANDLING_HELPERS=1 -sWASM_BIGINT`
4. **facade 裁剪**（`xtask/src/codegen/config.rs` MethodSpec 清单 + `facade/include/occt_kernel.h` + `facade/src/kernel.cpp`）
   - 删除：原语/布尔/扫掠/圆角倒角/偏移抽壳/healing/HLR 投影/XCAF 全部/evolution 全部/全部导出器（STEP/STL/BREP/glTF write）/NURBS 工具/变换与阵列/批量操作/曲线曲面查询扩展
   - 保留：STEP/BREP 读（`STEPControl_Reader`/`BRepTools::Read`——确认**不依赖 XCAF 读链**）、
     tessellate 族（含 meshBatch/wireframe）、拓扑查询/类型谓词、测量（体积/面积/长度/bbox/边长/顶点）、
     arena/release 基础设施、堆批量 marshalling
5. **EXCLUDED_LIBS 扩充**（链接期排除不可用 OCCT 静态库；按链接错误与体积迭代）
