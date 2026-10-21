#!/bin/bash
set -euo pipefail
export EMSDK_QUIET=1
source "$HOME/dev/minicad-viewer/emsdk/emsdk_env.sh" >/dev/null
export PATH="$HOME/bin:$PATH"
[ -f "$HOME/.cargo/env" ] && source "$HOME/.cargo/env"
P="$HOME/dev/minicad-viewer/poc-occt/mvp-occt-build/occt-wasm"
OLD='/home/linxiang/mvp-occt-build/occt-wasm'
NEW="$P"
python3 - "$P/occt/build/CMakeCache.txt" "$OLD" "$NEW" <<'PY'
import pathlib, sys
p=pathlib.Path(sys.argv[1]); old=sys.argv[2]; new=sys.argv[3]
s=p.read_text(); s=s.replace(old,new).replace('/home/linxiang/emsdk', str(pathlib.Path(new).parents[2] / 'emsdk'))
p.write_text(s)
PY
cd "$P/occt/build"
cmake ..
cd "$P"
[ -z "${OCCT_ALLOC_INSTRUMENT:-}" ] || { echo 'OCCT_ALLOC_INSTRUMENT must be unset'; exit 2; }
export OCCT_NAMES=1
rm -rf build dist
cargo xtask build --release --size
