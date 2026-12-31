#!/usr/bin/env bash
set -euo pipefail

# Run with Emscripten 6.0.9 active. Pass an output directory on persistent storage.
output_dir="$(cd "${1:?Usage: bash scripts/build-readstat-wasm.sh OUTPUT_DIRECTORY [wasm_eh|wasm_threads]}" && pwd)"
platform="${2:-wasm_eh}"
case "$platform" in
  wasm_eh) emscripten_flags=() ;;
  wasm_threads) emscripten_flags=(-pthread) ;;
  *) echo "Unsupported DuckDB platform: $platform" >&2; exit 1 ;;
esac
build_dir="$(mktemp -d "${output_dir}/.readstat-build.XXXXXX")"
trap 'rm -rf "$build_dir"' EXIT
export TMPDIR="$build_dir"

read_stat_commit=029c59b8514402dc4270dd6d9d3c9da9037a95fc
readstat_commit=a000e9c88fee1a003a60b3a86ef5a0ed2b38e56e
duckdb_version=v2.0.1

cd "$build_dir"
curl -fsSL "https://codeload.github.com/dylanmeysmans/duckdb-read-stat/tar.gz/${read_stat_commit}" |
  tar -xz --strip-components=1
curl -fsSL "https://codeload.github.com/WizardMac/ReadStat/tar.gz/${readstat_commit}" |
  tar -xz --strip-components=1 -C third_party/readstat
for header in duckdb.h duckdb_extension.h; do
  curl -fsSL "https://raw.githubusercontent.com/duckdb/duckdb/${duckdb_version}/src/include/${header}" \
    -o "duckdb_capi/${header}"
done

# The filesystem functions used by read_stat became part of the stable C API in 1.5.6.
# The extension source already uses the stable entry point in duckdb_extension.h.
mapfile -t sources < <(sed -n '/^set(EXTENSION_SOURCES$/,/^)/p' CMakeLists.txt | sed '1d;$d;s/^ *//')
emcc -O3 -fPIC -fwasm-exceptions "${emscripten_flags[@]}" -sSIDE_MODULE=2 -sUSE_ZLIB=1 \
  -sEXPORTED_FUNCTIONS=_read_stat_init_c_api -DDUCKDB_EXTENSION_NAME=read_stat -DHAVE_ZLIB \
  -I duckdb_capi -I src/include -I third_party/readstat/src "${sources[@]}" \
  -o read_stat.duckdb_extension.wasm

curl -fsSL "https://raw.githubusercontent.com/duckdb/duckdb/${duckdb_version}/scripts/append_metadata.cmake" \
  -o append_metadata.cmake
printf '\0' > null.txt
printf '%s' "$platform" > platform.txt
cmake -DEXTENSION="$build_dir/read_stat.duckdb_extension.wasm" -DNULL_FILE="$build_dir/null.txt" \
  -DPLATFORM_FILE="$build_dir/platform.txt" -DVERSION_FIELD=v1.5.6 \
  -DEXTENSION_VERSION="${read_stat_commit:0:10}" -DABI_TYPE=C_STRUCT -P append_metadata.cmake
mv read_stat.duckdb_extension.wasm "$output_dir/"
