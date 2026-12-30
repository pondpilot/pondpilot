#!/usr/bin/env bash
set -euo pipefail
if [[ $# == 0 || $# -gt 2 || $1 != *.zip || ( $# == 2 && $2 != --allow-no-metal ) ]]; then
    echo 'Usage: bash tests/macos.sh /path/to/pondpilot-macos-arm64.zip [--allow-no-metal]' >&2
    exit 2
fi
if [[ $(uname -sm) != 'Darwin arm64' ]]; then
    echo 'The installed application test requires Apple Silicon.' >&2
    exit 1
fi
archive=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
shift
cd "$(dirname "$0")/.."
uv run --offline --no-project --python "$(xcrun --find python3)" python tests/macos-package.py "$archive" "$@"
