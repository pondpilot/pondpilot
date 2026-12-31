#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
ulimit -c 0
dir=$(mktemp -d "${TMPDIR:?Set TMPDIR to a disk-backed location}/pondpilot-benchmark.XXXXXXXX")
trap 'rm -rf "$dir"' EXIT
export TMPDIR="$dir" POND_DUCKDB_EXTENSIONS="$PWD/.blood/extensions"
bash setup-duck.sh
"${CC:-clang}" -O2 -std=c23 -DDUCKDB_API_ALLOW_DEPRECATED=0 -Wall -Wextra -Werror \
    -c tests/duck-benchmark.c -o "$dir/benchmark.o"
libs=()
if [[ $(uname) == Darwin ]]; then libs+=(-liconv); fi
"${CXX:-clang++}" "$dir/benchmark.o" -pthread -L.blood -lpondduck -lduckdb \
    -larchive -lexpat -lz -lm "${libs[@]}" -o "$dir/benchmark"
if command -v timeout >/dev/null; then timeout 120 "$dir/benchmark"; else "$dir/benchmark"; fi
