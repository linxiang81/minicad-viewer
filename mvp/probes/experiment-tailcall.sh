#!/usr/bin/env bash
# 临时试验：找出能产出"递归调用本身是 return_call"的最小组合
set -euo pipefail
export EMSDK_QUIET=1
# shellcheck disable=SC1091
source ~/emsdk/emsdk_env.sh >/dev/null
cd /mnt/e/workspace/coding-agent/minicad-viewer/mvp/probes

try() {
  local name="$1"; local src="$2"; shift 2
  emcc "$@" --no-entry -sEXPORTED_FUNCTIONS=_probe "$src" -o "/tmp/tc-$name.wasm" 2>/tmp/tc-$name.err || { echo "$name: COMPILE FAIL $(head -2 /tmp/tc-$name.err)"; return; }
  local wat=/tmp/tc-$name.wat
  ~/emsdk/upstream/bin/wasm-dis "/tmp/tc-$name.wasm" -o "$wat"
  local callsites
  callsites=$(grep -cE '^\s*\((return_)?call' "$wat" || true)
  local tails
  tails=$(grep -cE '^\s*\(return_call' "$wat" || true)
  echo "$name: callsites=$callsites return_call=$tails"
}

cat > /tmp/tcA.c <<'EOF'
static __attribute__((noinline)) int odd_(int n, int acc);
static __attribute__((noinline)) int even_(int n, int acc) {
  if (n == 0) return acc;
  return odd_(n - 1, acc + n);
}
static __attribute__((noinline)) int odd_(int n, int acc) {
  if (n == 0) return acc;
  return even_(n - 1, acc + n);
}
int probe(int n) { return even_(n, 0); }
EOF

cat > /tmp/tcB.c <<'EOF'
static __attribute__((noinline)) int odd_(int n, int acc);
static __attribute__((noinline)) int even_(int n, int acc) {
  if (n == 0) return acc;
  __attribute__((musttail)) return odd_(n - 1, acc + n);
}
static __attribute__((noinline)) int odd_(int n, int acc) {
  if (n == 0) return acc;
  __attribute__((musttail)) return even_(n - 1, acc + n);
}
int probe(int n) { return even_(n, 0); }
EOF

try A-O2 /tmp/tcA.c -O2 -mtail-call
try A-O1 /tmp/tcA.c -O1 -mtail-call
try A-O3 /tmp/tcA.c -O3 -mtail-call
try B-O2 /tmp/tcB.c -O2 -mtail-call
try B-O1 /tmp/tcB.c -O1 -mtail-call
try B-O3 /tmp/tcB.c -O3 -mtail-call
echo EXPERIMENT_DONE
