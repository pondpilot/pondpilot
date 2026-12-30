#!/bin/sh
# Blood invokes the compiler from its private build directory. Resolve the
# verified DuckDB ABI adapter relative to this wrapper, independent of cwd.
set -eu
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
cc=${POND_CC:-clang}
exec "$cc" -L"$here/.blood" "$@"
