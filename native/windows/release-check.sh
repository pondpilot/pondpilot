#!/usr/bin/env bash
# Offline prerequisites only. Passing these would still require qualification
# on Windows, including a real connector session and target hardware.
set -euo pipefail
[[ $# == 1 && $1 == *.zip ]] || { echo 'Usage: bash windows/release-check.sh candidate.zip' >&2; exit 2; }
archive=$(realpath -- "$1")
cd "$(dirname "$0")/.."
source packaging/fetch.sh
matches_digest "$(awk 'NR==1 {print $1}' "$archive.sha256")" "$archive" ||
    { echo 'ZIP checksum mismatch' >&2; exit 1; }
work=$(mktemp -d "${TMPDIR:?Set TMPDIR to disk-backed storage}/pondpilot-preflight.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
unzip -q "$archive" -d "$work"
packages=("$work"/pondpilot-*-windows-x64)
[[ ${#packages[@]} == 1 && -d ${packages[0]} ]]
cd "${packages[0]}"
sha256sum -c --quiet SHA256SUMS
source=share/doc/pondpilot/native-source.tar.gz
digest=$(sha256sum < "$source")
[[ $(< VERSION) == *"-native.${digest:0:12}" ]]
tar xOf "$source" native/duck-extensions.sha256 > "$work/pins"
platform=windows_amd64_mingw
blocked=0
for name in httpfs ducklake quack motherduck; do
    file=$name.duckdb_extension
    path=$platform/$file
    pin=$(awk -v f="$path" '$2==f {print $1}' "$work/pins")
    gzip_pin=$(awk -v f="$path.gz" '$2==f {print $1}' "$work/pins")
    if [[ ! $pin =~ ^[0-9a-f]{64}$ || ! $gzip_pin =~ ^[0-9a-f]{64}$ ]]; then
        echo "Missing $name extension pins for DuckDB 2.0.1 $platform" >&2
        blocked=1
    elif [[ $name != motherduck ]]; then
        matches_digest "$pin" "bin/extensions/v2.0.1/$path" || { echo "Unexpected $file" >&2; blocked=1; }
    elif ! grep -q '^MotherDuck[[:space:]]' share/doc/pondpilot/COMPONENTS.tsv; then
        echo 'Missing opt-in MotherDuck deployment and license information' >&2
        blocked=1
    fi
done
for name in avro iceberg; do
    if ! grep -Eq "^DuckDB ${name}[[:space:]].*statically linked$" share/doc/pondpilot/COMPONENTS.tsv; then
        echo "Missing static DuckDB $name extension" >&2
        blocked=1
    fi
done
for binary in install.exe bin/pondpilot.exe; do
    if command -v llvm-readobj >/dev/null &&
       llvm-readobj --file-headers "$binary" | grep -Eq 'CertificateTableSize: 0x0$'; then
        echo "Unsigned Windows executable $binary" >&2
        blocked=1
    elif ! command -v osslsigncode >/dev/null; then
        echo "Authenticode verification for $binary requires osslsigncode" >&2
        blocked=1
    elif ! osslsigncode verify -in "$binary"; then
        echo "Invalid Authenticode signature on $binary" >&2
        blocked=1
    fi
done
exit "$blocked"
