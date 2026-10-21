#!/bin/bash
set -euo pipefail
P="$HOME/dev/minicad-viewer/poc-occt/mvp-occt-build/occt-wasm"
OLD='/home/linxiang/mvp-occt-build/occt-wasm'
NEW="$P"
python3 - "$P" "$OLD" "$NEW" <<'PY'
import pathlib, sys
root, old, new = map(str, sys.argv[1:])
base = pathlib.Path(root)
cache = base / 'occt/build/CMakeCache.txt'
text = cache.read_text()
if old not in text:
    raise SystemExit(f'old path absent from {cache}')
cache.write_text(text.replace(old, new))
inc = base / 'occt/build/include/opencascade'
count = 0
for path in inc.glob('*.hxx'):
    data = path.read_text(errors='surrogateescape')
    if old in data:
        path.write_text(data.replace(old, new), errors='surrogateescape')
        count += 1
print(f'repaired cache and {count} generated headers')
PY
