#!/usr/bin/env bash
# The release checksums cover the complete upstream archives. Verify the
# executable bytes again after copying them into a new app or cache.
duckdb_sha=3a6cdbca6264639ac578f0a7ec34cc5548f4fe2094e6270c8292ca8c8e86a57f
resvg_sha=83b83a7cceeb6266d4915d9af3062c228bdd4a0234715ac7cd06bd702c9cf9d6
resvg_url=https://github.com/linebender/resvg/releases/download/v0.51.0

fetch_renderer() {
    fetch_checked "$resvg_url/resvg-macos-aarch64.zip" \
        6720c6c1cea5ea65297571a49f765183c3074977a9e84554cdc036296c5c7b57 "$1/resvg-macos-aarch64.zip"
    unzip -p "$1/resvg-macos-aarch64.zip" resvg > "$2"
    matches_digest "$resvg_sha" "$2"
    chmod 755 "$2"
}

fetch_sdk() {
    fetch_checked https://github.com/duckdb/duckdb/releases/download/v2.0.1/duckdb-shared-libs-osx-arm64.tar.gz \
        d71e4800350f1135bc3f80a2e5cbcc01e199ca03759edf5a376db308b514b341 "$1/duckdb-arm64.tar.gz"
    fetch_checked https://codeload.github.com/duckdb/duckdb/tar.gz/refs/tags/v2.0.1 \
        1deae9d4917bd069c46c25c6ddbe51a2ef06cc7c12e6a10132af4fa0fb834a14 "$1/duckdb-headers.tar.gz"
    # The macOS SDK links the system libarchive 3.7.4 without publishing its headers.
    fetch_checked https://github.com/libarchive/libarchive/releases/download/v3.7.4/libarchive-3.7.4.tar.gz \
        7875d49596286055b52439ed42f044bd8ad426aa4cc5aabd96bfe7abb971d5e8 "$1/libarchive-3.7.4.tar.gz"
    mkdir -p "$2/include" "$2/lib"
    tar -xzf "$1/duckdb-arm64.tar.gz" -C "$2/lib" libduckdb.dylib
    matches_digest "$duckdb_sha" "$2/lib/libduckdb.dylib"
    tar -xzf "$1/duckdb-headers.tar.gz" --strip-components=3 -C "$2/include" duckdb-2.0.1/src/include
    tar -xzf "$1/libarchive-3.7.4.tar.gz" --strip-components=2 -C "$2/include" \
        libarchive-3.7.4/libarchive/{archive,archive_entry}.h
}

fetch_tools() {
    fetch_checked https://github.com/anomalyco/blood/releases/download/v0.0.23/blood-0.0.23-macos-arm64.tar.gz \
        f211878a859e2c230a952092a10b07979783afc18d68ab321f4ea927c3e34355 "$1/blood-arm64.tar.gz"
    fetch_checked https://github.com/duckdb/duckdb/releases/download/v2.0.1/duckdb-cli-osx-arm64.tar.gz \
        7809dc1ea9215db53f76bdd539e38186c2310b6a3b5800581bf65876048556aa "$1/duckdb-cli.tar.gz"
    mkdir -p "$2"
    tar -xzf "$1/blood-arm64.tar.gz" -C "$2"
    tar -xzf "$1/duckdb-cli.tar.gz" -C "$2" duckdb
}
