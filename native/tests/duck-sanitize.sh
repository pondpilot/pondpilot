#!/usr/bin/env bash
# Linux integration tests for the connection workers, stream bridge and
# ReadStat adapter. Excel and the other extensions use the normal build.
set -euo pipefail
cd "$(dirname "$0")/.."
ulimit -c 0
case "${1:-address}" in
    address) kind=address,undefined ;;
    thread) kind=thread ;;
    *) echo 'Usage: bash tests/duck-sanitize.sh [address|thread]' >&2; exit 2 ;;
esac

dir=$(mktemp -d "${TMPDIR:?Set TMPDIR to a disk-backed location}/pondpilot-sanitize.XXXXXXXX")
trap 'rm -rf "$dir"' EXIT
bash setup-duck.sh
export POND_DUCKDB_EXTENSIONS="$PWD/.blood/extensions"
flags=(-fsanitize="$kind" -g -fno-omit-frame-pointer -Wall -Wextra -Werror -O1)
libs=()
seconds=120
if [[ $kind == thread ]]; then
    # The fully instrumented CSV size-boundary fixtures alone take ~110 s.
    seconds=300
    # The XLSX reader calls mktime from multiple workers. Tell glibc to use
    # its normal zone file explicitly so it caches the zone. Otherwise
    # mktime alone, even without DuckDB, reports an internal tzset race
    # under TSan on hosts with no TZ variable.
    export TZ="${TZ-:/etc/localtime}"
    # Instrument DuckDB as well. TSan cannot otherwise observe the handoffs
    # between its task queue and the pool of query workers.
    source packaging/fetch.sh
    src=${POND_PACKAGE_CACHE:-"$PWD/.blood/package-cache"}/duckdb-headers.tar.gz
    fetch_checked https://codeload.github.com/duckdb/duckdb/tar.gz/refs/tags/v2.0.1 \
        1deae9d4917bd069c46c25c6ddbe51a2ef06cc7c12e6a10132af4fa0fb834a14 "$src"
    mkdir "$dir/src"
    tar -xzf "$src" --strip-components=1 -C "$dir/src"
    CC=clang CXX=clang++ cmake -S "$dir/src" -B "$dir/build" -G Ninja \
        -DDUCKDB_EXPLICIT_VERSION=v2.0.1 -DGIT_COMMIT_HASH=8d78114e90 \
        -DCMAKE_BUILD_TYPE=Release -DCXX_EXTRA="-O1 -gline-tables-only -fno-omit-frame-pointer" \
        -DENABLE_THREAD_SANITIZER=ON -DENABLE_SANITIZER=OFF -DENABLE_UBSAN=OFF \
        -DBUILD_UNITTESTS=OFF -DBUILD_SHELL=OFF
    cmake --build "$dir/build" --target duckdb -j "${CMAKE_BUILD_PARALLEL_LEVEL:-4}"
    flags+=(-DDUCKDB_THREAD_SANITIZER)
    libs+=(-L"$dir/build/src")
    export LD_LIBRARY_PATH="$dir/build/src${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
fi

clang++ -std=c++17 "${flags[@]}" -c app/duck_bridge.cpp -o "$dir/bridge.o"
clang -std=c23 "${flags[@]}" -I.blood -c app/duck_readstat.c -o "$dir/reader.o"
clang -std=c23 "${flags[@]}" -DDUCKDB_API_ALLOW_DEPRECATED=0 -c tests/duck.c -o "$dir/test.o"
clang++ "${flags[@]}" "$dir/bridge.o" "$dir/reader.o" "$dir/test.o" -pthread \
    -L.blood -lpondduck "${libs[@]}" -lduckdb -larchive -lexpat -lz -lm -o "$dir/test"
ASAN_OPTIONS=detect_leaks=1 UBSAN_OPTIONS=halt_on_error=1 \
    timeout "$seconds" "$dir/test" "$dir/sales.duckdb" "$dir/sales' data.parquet"
