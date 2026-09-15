#!/usr/bin/env python3
"""分析 wasm-ld link map：统计 libTKDESTEP.a 实际被拉入成员的【字节】体积，按 STEP 实体族聚合。

用法: analyze-link-map.py <link.map> <libTKDESTEP.a>
用途: MiniSTEP 决策 —— 估计"移除某族实体读器可省多少 wasm 体积"的上界。
"""
import re
import subprocess
import sys
import collections

map_path, ar_path = sys.argv[1], sys.argv[2]

# 1) 档案成员大小
members = subprocess.run(['ar', 't', ar_path], capture_output=True, text=True).stdout.split()
sizes = {}
for m in members:
    r = subprocess.run(['ar', 'p', ar_path, m], capture_output=True)
    sizes[m.split('/')[-1]] = len(r.stdout)
total_ar = sum(sizes.values())

# 2) 从 map 提取被拉入的 TKDESTEP 成员名
text = open(map_path, encoding='utf-8', errors='replace').read()
pulled = set()
for m in re.finditer(r'libTKDESTEP\.a\(([^)]+)\)', text):
    pulled.add(m.group(1).split('/')[-1])

def family(name):
    pkg = name.split('_')[0]
    if pkg.startswith('RWStep'):
        return ('A. RWStep 读/写器', pkg)
    if pkg.startswith('STEPControl'):
        return ('C. STEPControl 控制', pkg)
    if pkg.startswith('StepTo'):
        return ('D. StepTo* 传输', pkg)
    if pkg.startswith('Step'):
        return ('B. Step 数据类', pkg)
    return ('F. 其他', pkg)

agg = collections.defaultdict(lambda: [0, 0])
per_pkg = collections.Counter()
pulled_bytes = 0
for name in pulled:
    sz = sizes.get(name, 0)
    pulled_bytes += sz
    grp, pkg = family(name)
    agg[grp][0] += sz
    agg[grp][1] += 1
    if grp.startswith('A') or grp.startswith('B'):
        per_pkg[pkg] += sz

print('TKDESTEP.a 总量: %.2f MB / %d 成员' % (total_ar / 1048576, len(sizes)))
print('被拉入 wasm  : %.2f MB / %d 成员（占档案 %.1f%%）'
      % (pulled_bytes / 1048576, len(pulled), pulled_bytes / total_ar * 100))
print()
print('%-26s %12s %8s %8s' % ('分组', '被拉入(MB)', '占拉入', '成员数'))
print('-' * 60)
for g in sorted(agg):
    sz, cnt = agg[g]
    print('%-26s %12.2f %7.1f%% %8d' % (g, sz / 1048576, sz / pulled_bytes * 100 if pulled_bytes else 0, cnt))

print()
print('=== 被拉入的 Step*/RWStep* 各包体量（Top 25，用于确定裁剪优先级）===')
for pkg, sz in per_pkg.most_common(25):
    print('  %-28s %8.2f MB' % (pkg, sz / 1048576))
