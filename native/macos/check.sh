#!/usr/bin/env bash
# Exercise the same ABI and test fixtures with the SDK being bundled.
set -euo pipefail
cd "$(dirname "$0")/.."
work=$(mktemp -d "${TMPDIR:?}/pondpilot-tests.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
export POND_DUCKDB_EXTENSIONS=$PWD/.blood/extensions
export PATH="$PWD/.blood:$PATH"
export BLOOD_CC=$PWD/cc.sh POND_CC=$PWD/.blood/clang CC=$PWD/.blood/clang
flags=(-std=c23 -Wall -Wextra -Werror -DDUCKDB_API_ALLOW_DEPRECATED=0)
libs=(-L.blood -lpondduck -lc++ -lduckdb -larchive -lexpat -lz -liconv)
"$CC" "${flags[@]}" tests/duck.c "${libs[@]}" -o "$work/duck"
"$CC" "${flags[@]}" tests/export.c app/export.c app/duck.c "${libs[@]}" -o "$work/export"
mkdir "$work/exports"
# CLT ships no GNU timeout. Use the same Python runtime as the connector tests.
py=(uv run --offline --no-project --python "${POND_PYTHON:?}" python)
"${py[@]}" - "$work" <<'PY'
from pathlib import Path
import subprocess
import sys
work = Path(sys.argv[1])
subprocess.run([work / "duck", work / "sales.duckdb", work / "sales' data.parquet"], timeout=90, check=True)
subprocess.run([work / "export", work / "exports"], timeout=180, check=True)
PY
"${py[@]}" tests/remote.py
cmp macos/host.inc pkg/ui/pond_mac/host.inc
cmp pkg/ui/package.blood pkg/ui/pond_mac/manifest.applied
/usr/bin/clang -std=c23 -fobjc-arc -Wall -Wextra -Werror -fsyntax-only pkg/ui/pond_mac/{shell_mac.m,a11y_mac.m}
/usr/bin/clang -std=c23 -fobjc-arc -Wall -Wextra -Werror tests/macos-host.m \
    -framework Cocoa -framework UniformTypeIdentifiers -o "$work/host"
"$work/host" ../public/assets/pwa-icons/192.png
blood test app/ --timeout 120
blood check app/
blood lint app/
