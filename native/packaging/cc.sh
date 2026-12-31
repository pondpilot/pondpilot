#!/bin/sh
# Blood invokes Clang from a private build directory. Supply explicit paths
# for both the renderer header probes and the final link against the SDK.
set -eu
native=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
if [ "${0##*/}" = clang++ ]; then
    # DuckDB and Excel include __FILE__ in diagnostics. Keep source locations
    # useful without including absolute SDK and extraction paths.
    if [ "${PWD##*/}" = excel-objects ]; then
        set -- "-ffile-prefix-map=${PWD%/*}=third_party" "$@"
    fi
    exec clang++ -march=x86-64-v3 "-ffile-prefix-map=$CPLUS_INCLUDE_PATH=include" "$@"
fi
exec clang -march=x86-64-v3 -DUI_LINUX_HAS_WGPU=1 -isystem "$native/.blood/include" \
    -L"$native/.blood/lib" -ffile-prefix-map="$native"=native "$@"
