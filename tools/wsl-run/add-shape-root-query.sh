set -euo pipefail
python3 - <<'PY'
from pathlib import Path
script = Path('/mnt/e/workspace/coding-agent/minicad-viewer/tools/wsl-run/add-shape-root-query.py')
exec(compile(script.read_text(), str(script), 'exec'))
PY
