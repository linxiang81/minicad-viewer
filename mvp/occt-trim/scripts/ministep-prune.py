#!/usr/bin/env python3
"""ministep-prune.py — 按「实体族」裁剪 OCCT STEP 读器 dispatch（MiniSTEP 核心 codemod）。

原理（已实测 OCCT V8 结构）：
  1) RWStepAP214_ReadWriteModule::ReadStep(CN) 与 RWStepAP214_GeneralModule::NewEntity(CN)
     是 switch(CN)，每个 case 块实例化一个族内读器，如：
         case N: {
           DeclareAndCast(StepXxx_Entity, anent, ent);
           RWStepXxx_RWEntity tool;
           ...
         }
         break;
  2) 实体表 initializeTypenums / initializeTypeshor 把「实体名 → case 号」：
         theTypenums.Bind(Reco_CartesianPoint, 59);
         theTypeshor.Bind(s_ADDRSS, 1);
  3) 删除某族的全部 case 块 + 表中指向这些 case 号的条目
     → 该族 RWStep*.o / Step*.o 失去引用 → 链接期 gc-sections + wasm-opt 剔除。

用法:
  ministep-prune.py <occt_src_root> [--drop Visual,Kinematics,FEA,DimTol,Element] [--dry-run] [--report FILE]
"""
import argparse
import collections
import json
import re
import sys
from pathlib import Path

TK = Path('DataExchange/TKDESTEP')  # 相对 occt/src

CASE_RE = re.compile(r'^(?P<ind>\s*)case (?P<num>\d+): \{\n(?P<body>.*?)\n(?P=ind)\}\s*\n\s*break;\n',
                     re.MULTILINE | re.DOTALL)
FAM_RE = re.compile(r'RWStep([A-Za-z0-9]+?)_RW')
BIND_RE = re.compile(r'^(\s*theType(?:nums|shor)\.Bind\([^,]+,\s*)(\d+)(\);\s*)$', re.MULTILINE)


def parse_cases(text, where):
    """返回 [(num, family, start, end)]（按出现顺序）。"""
    out = []
    for m in CASE_RE.finditer(text):
        fam_m = FAM_RE.search(m.group('body'))
        fam = fam_m.group(1) if fam_m else '?'
        out.append((int(m.group('num')), fam, m.start(), m.end()))
    if not out:
        print(f'  WARN: {where} 未解析到任何 case 块', file=sys.stderr)
    return out


def prune_cases(text, drop, where):
    cases = parse_cases(text, where)
    dropped = {n for (n, f, _, _) in cases if f in drop}
    # 从后往前删除，避免偏移失效
    spans = [(s, e) for (n, f, s, e) in cases if f in drop]
    for (s, e) in sorted(spans, reverse=True):
        text = text[:s] + text[e:]
    fam_count = collections.Counter(f for (_, f, _, _) in cases)
    return text, dropped, fam_count, len(cases)


def prune_binds(text, drop_cases, where):
    kept, removed = [], 0
    for line in text.splitlines(keepends=True):
        m = BIND_RE.match(line)
        if m and int(m.group(2)) in drop_cases:
            removed += 1
            continue
        kept.append(line)
    return ''.join(kept), removed


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('occt_src_root')
    ap.add_argument('--drop', default='Visual,Kinematics,FEA,DimTol,Element')
    ap.add_argument('--dry-run', action='store_true')
    ap.add_argument('--report')
    args = ap.parse_args()

    drop = set(x.strip() for x in args.drop.split(',') if x.strip())
    root = Path(args.occt_src_root).expanduser()
    tk = root / TK
    rw = tk / 'RWStepAP214' / 'RWStepAP214_ReadWriteModule.cxx'
    gm = tk / 'RWStepAP214' / 'RWStepAP214_GeneralModule.cxx'
    for f in (rw, gm):
        if not f.exists():
            sys.exit(f'未找到 {f}')

    report = {'dropFamilies': sorted(drop), 'files': {}}
    print(f'裁剪族: {sorted(drop)}')

    # --- 1) ReadStep ---
    t = rw.read_text(encoding='utf-8', errors='surrogateescape')
    t2, drop_cases, fam_count, n_cases = prune_cases(t, drop, 'ReadStep')
    print(f'ReadStep: {n_cases} cases → 删除 {len(drop_cases)} 个（族分布: {dict(fam_count)}）')
    # --- 2) 实体表（同文件）---
    t3, n_bind = prune_binds(t2, drop_cases, 'typenums/typeshor')
    print(f'实体表: 删除 {n_bind} 条 Bind 条目')
    report['files'][str(rw)] = {'casesTotal': n_cases, 'casesDropped': len(drop_cases),
                                'bindsDropped': n_bind, 'families': dict(fam_count)}
    if not args.dry_run:
        rw.write_text(t3, encoding='utf-8', errors='surrogateescape')

    # --- 3) NewEntity ---
    g = gm.read_text(encoding='utf-8', errors='surrogateescape')
    g2, drop_cases_g, fam_count_g, n_cases_g = prune_cases(g, drop, 'NewEntity')
    print(f'NewEntity: {n_cases_g} cases → 删除 {len(drop_cases_g)} 个')
    # NewEntity 文件里也可能有 Bind（.pxx 内联），一并尝试
    g3, n_bind_g = prune_binds(g2, drop_cases_g, 'NewEntity-binds')
    if n_bind_g:
        print(f'NewEntity 表: 删除 {n_bind_g} 条 Bind 条目')
    report['files'][str(gm)] = {'casesTotal': n_cases_g, 'casesDropped': len(drop_cases_g),
                                'bindsDropped': n_bind_g, 'families': dict(fam_count_g)}
    if not args.dry_run:
        gm.write_text(g3, encoding='utf-8', errors='surrogateescape')

    if args.report:
        Path(args.report).write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding='utf-8')
        print(f'报告已写入 {args.report}')
    print('PRUNE_DONE' + (' (dry-run)' if args.dry_run else ''))


if __name__ == '__main__':
    main()
