#!/usr/bin/env bash
# MiniSTEP 可行性测量：STEP 读链体积构成
#   1) TKDESTEP.a 成员按包前缀分组统计（体量）
#   2) 区分：RW* 实体读器 / 实体数据类 / 传输与协议核心
set -uo pipefail
cd ~/mvp-occt-build/occt-wasm

LIB=occt/build/lin32/clang/lib/libTKDESTEP.a
test -f "$LIB" || { echo "缺少 $LIB（先跑基线构建）"; exit 1; }

python3 - "$LIB" <<'PY'
import subprocess, sys, re, collections
lib = sys.argv[1]
out = subprocess.run(['ar', 't', lib], capture_output=True, text=True).stdout.split()

# 取每个成员的未压缩大小
sizes = {}
for m in out:
    r = subprocess.run(['ar', 'p', lib, m], capture_output=True)
    sizes[m] = len(r.stdout)

total = sum(sizes.values())

def bucket(name):
    base = name.split('/')[-1]
    # RWStepAP214_ReadWriteModule.cxx.o → 包名 RWStepAP214
    pkg = base.split('_')[0]
    if re.match(r'^RWStep', pkg):
        return 'A. STEP 实体读/写器 (RWStep*)'
    if re.match(r'^Step', pkg) or re.match(r'^StepAP', pkg):
        return 'B. 实体数据类 / 协议 (Step*)'
    if re.match(r'^STEPControl', pkg) or re.match(r'^STEPConstruct', pkg) or re.match(r'^STEPEdit', pkg):
        return 'C. STEP 控制/构造 (STEPControl*)'
    if re.match(r'^StepTo', pkg) or re.match(r'^StepToGeom', pkg) or re.match(r'^StepToTopoDS', pkg):
        return 'D. STEP→几何/拓扑 传输 (StepTo*)'
    if re.match(r'^XSControl', pkg) or re.match(r'^Transfer', pkg) or re.match(r'^Interface', pkg):
        return 'E. 传输框架 (XSControl/Transfer/Interface)'
    return 'F. 其他'

agg = collections.defaultdict(lambda: [0, 0])   # [bytes, count]
for m, s in sizes.items():
    b = bucket(m)
    agg[b][0] += s
    agg[b][1] += 1

print('TKDESTEP.a 总大小: %.1f MB（%d 个成员）' % (total/1024/1024, len(sizes)))
print('%-46s %12s %7s %6s' % ('分组', '大小(MB)', '占比', '成员数'))
print('-' * 80)
for b in sorted(agg):
    sz, cnt = agg[b]
    print('%-46s %12.2f %6.1f%% %6d' % (b, sz/1024/1024, sz/total*100, cnt))

# RWStep* 中最多的包
rw = collections.Counter()
for m, s in sizes.items():
    base = m.split('/')[-1]
    pkg = base.split('_')[0]
    if pkg.startswith('RWStep'):
        rw[pkg] += s
print()
print('RWStep* 各包体量 Top15:')
for pkg, sz in rw.most_common(15):
    print('  %-28s %8.2f MB' % (pkg, sz/1024/1024))
print('  RWStep* 合计: %.2f MB（%d 个包）' % (sum(rw.values())/1024/1024, len(rw)))
PY

echo
echo "== 附：其他相关静态库体量 =="
for lib in TKDESTEP TKXSBase TKGeomAlgo TKTopAlgo TKShHealing TKBRep TKMesh; do
  f=occt/build/lin32/clang/lib/lib$lib.a
  [ -f "$f" ] && printf '  %-14s %10.2f MB\n' "$lib" "$(echo "scale=2; $(stat -c%s "$f")/1048576" | bc)"
done
echo CENSUS_DONE
