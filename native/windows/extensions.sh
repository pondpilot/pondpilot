#!/usr/bin/env bash
# Sourced by compile.sh after the shared C libraries have been installed.
# Avro and Iceberg have no signed windows_amd64_mingw loadables for 2.0.1.
# Compile the matching upstream revisions as static extensions. Keep DuckDB's
# verification enabled for every dynamic extension.
set -euo pipefail
: "${native:?}" "${stage:?}" "${cache:?}" "${jobs:?}" "${cc:?}" "${cxx:?}" "${ar:?}" "${rc:?}" "${common[0]:?}"
avro_rev=$(awk '$1 == "avro" {print $2}' "$native/packaging/extensions.lock")
iceberg_rev=$(awk '$1 == "iceberg" {print $2}' "$native/packaging/extensions.lock")
for src in avro-c jansson liblzma roaring snappy zstd bzip2; do unpack "$src" "$src.tar.gz"; done
mkdir avro iceberg
tar xf "$cache/avro.tar.gz" -C avro --strip-components=1 "duckdb-avro-$avro_rev"/{src,test/avro.avro}
tar xf "$cache/iceberg.tar.gz" -C iceberg --strip-components=1 \
    "duckdb-iceberg-$iceberg_rev"/{src,data/persistent/moved_deletion_vector_path}
# MinGW provides inttypes.h. Its compiler also needs C thread-local storage
# for Avro's per-thread error state, since it ignores MSVC's declspec(thread).
patch -s --fuzz=0 -d avro-c -p1 < "$native/windows/avro-c.patch"

build_library roaring -DROARING_USE_CPM=OFF -DENABLE_ROARING_TESTS=OFF -DROARING_BUILD_STATIC=ON
build_library jansson -DJANSSON_BUILD_DOCS=OFF -DJANSSON_WITHOUT_TESTS=ON
build_library liblzma -DXZ_TOOLS=OFF -DXZ_DOC=OFF -DBUILD_TESTING=OFF -DXZ_NLS=OFF -DXZ_THREADS=no
build_library zstd/build/cmake -DZSTD_BUILD_PROGRAMS=OFF -DZSTD_BUILD_SHARED=OFF -DZSTD_BUILD_STATIC=ON \
    -DZSTD_BUILD_TESTS=OFF -DZSTD_MULTITHREAD_SUPPORT=OFF
build_library snappy -DCMAKE_CXX_COMPILER="$cxx" -DCMAKE_CXX_FLAGS="-B$stage/gcc-tools/ -ffile-prefix-map=$stage=." \
    -DSNAPPY_BUILD_TESTS=OFF -DSNAPPY_BUILD_BENCHMARKS=OFF
(
    cd bzip2
    "$cc" "${common[@]}" -O2 -c {blocksort,huffman,crctable,randtable,compress,decompress,bzlib}.c
    "$ar" rcs ../deps/lib/libbz2.a ./*.o
    cp bzlib.h ../deps/include/
)

cmake -G Ninja -S "$native/windows" -B extension-build -DCMAKE_SYSTEM_NAME=Windows -DCMAKE_SYSTEM_PROCESSOR=AMD64 \
    -DCMAKE_C_COMPILER="$cc" -DCMAKE_CXX_COMPILER="$cxx" -DCMAKE_AR="$ar" -DCMAKE_RC_COMPILER="$rc" \
    -DCMAKE_C_FLAGS="-ffile-prefix-map=$stage=." -DCMAKE_BUILD_TYPE=Release \
    -DCMAKE_CXX_FLAGS="-B$stage/gcc-tools/ -ffile-prefix-map=$stage=. -fdata-sections -ffunction-sections" \
    -DCMAKE_CXX_FLAGS_RELEASE="-O1 -DNDEBUG" -Dbase="$stage" -DAVRO_REV="$avro_rev" -DICEBERG_REV="$iceberg_rev"
cmake --build extension-build --parallel "$jobs" --target avro_extension iceberg_extension
if [[ -n ${POND_WINDOWS_TESTS:-} ]]; then
    mkdir -p "$POND_WINDOWS_TESTS"
    cp avro/test/avro.avro "$POND_WINDOWS_TESTS/"
    cp -R iceberg/data/persistent/moved_deletion_vector_path "$POND_WINDOWS_TESTS/iceberg"
fi
