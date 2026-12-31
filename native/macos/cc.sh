#!/bin/bash
# Clang runs from several private working directories. Only test executables
# may use absolute SDK rpaths. The production app resolves its own Frameworks.
set -euo pipefail
native=$(cd "$(dirname "$0")/.." && pwd)
compiler=/usr/bin/clang
if [[ ${0##*/} == clang++ ]]; then
    compiler=/usr/bin/clang++
    if [[ ${PWD##*/} == excel-objects ]]; then
        set -- "-ffile-prefix-map=${PWD%/*}=third_party" "$@"
    fi
fi
if [[ " $* " != *' -c '* && " $* " != *' -E '* && " $* " != *' -fsyntax-only '* ]]; then
    set -- "-L$native/.blood/lib" "$@"
    if [[ ${0##*/} == clang* ]]; then set -- -Xlinker -rpath -Xlinker "$native/.blood/lib" "$@"; fi
fi
exec "$compiler" -isystem "$native/.blood/include" "-ffile-prefix-map=$native=native" "$@"
