#!/usr/bin/env bash
# 校验：ReadStep / NewEntity 的 case 号是否唯一（决定 codemod 的正确性）
set -uo pipefail
BASE=~/mvp-occt-build/occt-wasm/occt/src/DataExchange/TKDESTEP
RW=$BASE/RWStepAP214/RWStepAP214_ReadWriteModule.cxx
GM=$BASE/RWStepAP214/RWStepAP214_GeneralModule.cxx

echo "=== ReadStep 段内 case 号统计 ==="
python3 - "$RW" <<'PY'
import re, sys, collections
t = open(sys.argv[1], encoding='utf-8', errors='surrogateescape').read()
# 只取 ReadStep 函数体（从 '::ReadStep(' 到文件末或下一个顶层函数）
i = t.index('::ReadStep(')
body = t[i:]
nums = [int(m.group(1)) for m in re.finditer(r'^    case (\d+): \{', body, re.M)]
c = collections.Counter(nums)
dups = {k: v for k, v in c.items() if v > 1}
print('  case 块总数:', len(nums), ' 唯一 case 号:', len(c), ' 重复号个数:', len(dups))
if dups:
    items = sorted(dups.items())[:15]
    print('  重复样例(号:次数):', items)
PY

echo
echo "=== 检查 case 块解析是否被内层花括号干扰（样例：含内层 {} 的 case）==="
python3 - "$RW" <<'PY'
import re, sys
t = open(sys.argv[1], encoding='utf-8', errors='surrogateescape').read()
i = t.index('::ReadStep(')
body = t[i:]
# 统计每个 case 块内是否含 '{'（除首行）
pat = re.compile(r'^    case (\d+): \{\n(.*?)^    \}\n\s*break;\n', re.M | re.S)
bad = 0
for m in pat.finditer(body):
    if '{' in m.group(2):
        bad += 1
print('  含内层 { 的 case 块数:', bad)
PY
echo CHECK_DONE
