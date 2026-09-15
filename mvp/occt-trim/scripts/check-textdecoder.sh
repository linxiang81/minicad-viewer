#!/usr/bin/env bash
# 检查 TEXTDECODER=1 的兜底解码路径是否完整
set -uo pipefail
GLUE="${1:-$HOME/mvp-occt-build/occt-wasm/dist/occt-wasm.js}"
python3 - "$GLUE" <<'PY'
import sys, re
s = open(sys.argv[1], encoding='utf-8').read()
for name in ('UTF8Decoder', 'UTF16Decoder', 'UTF8ArrayToString', 'UTF16ToString'):
    idxs = [m.start() for m in re.finditer(re.escape(name), s)]
    print('=== %s : %d 处 ===' % (name, len(idxs)))
    for i in idxs[:4]:
        print('   ...' + repr(s[max(0, i-120):i+200]))
    print()
# 关键：是否还有无守卫的裸 new TextDecoder
bare = re.findall(r'[^.\w]new TextDecoder', s)
print('裸 new TextDecoder 次数:', len(bare))
PY
