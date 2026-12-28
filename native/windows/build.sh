#!/usr/bin/env bash
# Produce an unsigned, relocatable Windows x64 candidate on Linux x86-64.
set -euo pipefail
ulimit -c 0
umask 022
export LC_ALL=C TZ=UTC SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH:-0}
[[ $# == 1 && $1 == *.zip ]] || { echo 'Usage: bash windows/build.sh /path/to/candidate.zip' >&2; exit 2; }
[[ $(uname -sm) == 'Linux x86_64' ]] || { echo 'Expected Linux x86-64' >&2; exit 1; }
for tool in curl git tar gzip zstd xz patch sha256sum cmake ninja unzip magick uv python3; do
    command -v "$tool" >/dev/null || { echo "Missing build dependency $tool" >&2; exit 1; }
done
dest=$(realpath -m -- "$1")
if [[ -n ${POND_WINDOWS_TESTS:-} ]]; then
    POND_WINDOWS_TESTS=$(realpath -m -- "$POND_WINDOWS_TESTS")
    export POND_WINDOWS_TESTS
fi
cd "$(dirname "$0")/.."
cache=$(realpath -m -- "${POND_PACKAGE_CACHE:-$PWD/.blood/windows-cache}")
jobs=${POND_BUILD_JOBS:-4}
[[ $jobs =~ ^[1-9][0-9]*$ ]] || { echo 'Invalid POND_BUILD_JOBS' >&2; exit 2; }
stage=$(mktemp -d "${TMPDIR:?Set TMPDIR to a disk-backed path}/pondpilot-windows.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
mkdir -p "$stage"/{source,blood,tmp} "$cache"/{blood-pkgs,licenses}
export TMPDIR="$stage/tmp" UV_CACHE_DIR="$cache/uv"
unset BLOOD_DAEMON BLOOD_TOOLCHAIN BLOOD_TARGET BLOOD_NATIVE_TARGET CPATH C_INCLUDE_PATH \
      CPLUS_INCLUDE_PATH LIBRARY_PATH CC CXX CFLAGS CXXFLAGS LDFLAGS PKG_CONFIG_PATH

# Archive the exact inputs first. Neither the git index nor ignored development
# binaries, credentials, data, previous packages or a local SDK enter the ZIP.
(
    cd ..
    tar --sort=name --mtime="@$SOURCE_DATE_EPOCH" --owner=0 --group=0 --numeric-owner \
        --format=gnu -cf - LICENSE package.json docs/sample-data/regional_sales_metrics_2024.csv \
        public/assets/pwa-icons/512.png tests/fixtures/readstat/sample.{dta,sas7bdat,sav,zsav,por,xpt} \
        native/{app,duck-extensions.sha256,package.lock,packaging,patches,setup.sh,windows,workspace.blood} \
        native/tests/{duck_abi.c,remote.c,remote.py} native/tests/windows* | gzip -n
) > "$stage/native-source.tar.gz"
tar xf "$stage/native-source.tar.gz" -C "$stage/source"
cd "$stage/source/native"
source packaging/fetch.sh
version=$(awk -F '"' '/^  "version":/{print $4; exit}' ../package.json)
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[a-zA-Z0-9.-]+)?$ ]]
source_hash=$(sha256sum < "$stage/native-source.tar.gz")
name=pondpilot-$version-native.${source_hash:0:12}-windows-x64
root=$stage/$name
doc=$root/share/doc/pondpilot
licenses=$root/share/licenses/pondpilot
platform=windows_amd64_mingw
ext=extensions/v2.0.1/$platform
mkdir -p "$root/bin/$ext" "$root/share/pondpilot/sample-data" "$licenses"/{Blood,mingw} "$doc"
export stage cache jobs root version

while read -r digest file url; do
    fetch_checked "$url" "$digest" "$cache/$file"
done < windows/inputs.lock
tar xf "$cache/blood.tar.gz" -C "$stage/blood"
POND_PACKAGE_CACHE="$cache" bash setup.sh
mkdir -p .blood "$cache/fonts"
ln -s "$cache/fonts" .blood/fonts
bash packaging/fonts.sh
bash windows/compile.sh

unzip -p "$cache/resvg.zip" resvg.exe > "$root/bin/resvg.exe"
matches_digest 8073a55ddd245b317338e6ad6fdbbfc70a0b46976c25c2a16068dc60f2c27d46 "$root/bin/resvg.exe"
install -m644 ../docs/sample-data/regional_sales_metrics_2024.csv "$root/share/pondpilot/sample-data/"
install -Dm644 .blood/fonts/NotoEmoji.ttf "$root/share/pondpilot/fonts/NotoEmoji.ttf"
install -m644 .blood/fonts/OFL.txt "$licenses/NotoEmoji-OFL.txt"
install -m644 "$cache/JuliaMono-Regular.ttf" "$root/share/pondpilot/fonts/"
install -m644 "$cache/JuliaMono-OFL.txt" "$licenses/"
install -m644 windows/README.md "$root/README.md"
mv "$stage/native-source.tar.gz" "$doc/"
printf '%s-native.%.12s\n' "$version" "$source_hash" > "$root/VERSION"

# Include only reviewed, redistributable extensions for this exact ABI. The
# MSVC payloads share file names but have different binaries and signatures.
extension_digest() {
    awk -v path="$platform/$1" '$2==path {print $1; found++} END {if (found != 1) exit 1}' duck-extensions.sha256
}
components=$doc/COMPONENTS.tsv
sed -e "s/@VERSION@/$version/" -e 's|lib/libduckdb.so|statically linked, windows_amd64_mingw|' \
    -e '/^wgpu-native/d; /^MotherDuck/d' packaging/COMPONENTS.tsv > "$components"
while read -r plugin rev; do
    case "$plugin" in
        avro|iceberg)
            printf 'DuckDB %s\t%s\tMIT, bundled notices\tstatically linked\n' "$plugin" "$rev" >> "$components"
            continue ;;
        httpfs|ducklake|quack) ;;
        *) echo "Unreviewed DuckDB extension $plugin" >&2; exit 1 ;;
    esac
    file=$plugin.duckdb_extension
    digest=$(extension_digest "$file.gz")
    fetch_checked "https://extensions.duckdb.org/v2.0.1/$platform/$file.gz" "$digest" "$cache/$file.gz"
    gzip -dc "$cache/$file.gz" > "$root/bin/$ext/$file"
    digest=$(extension_digest "$file")
    matches_digest "$digest" "$root/bin/$ext/$file"
    printf 'DuckDB %s\t%s\tMIT, bundled notices\tbin/%s/%s\n' "$plugin" "$rev" "$ext" "$file" >> "$components"
done < packaging/extensions.lock
cat >> "$components" <<'EOF'
JuliaMono	0.061	OFL-1.1	share/pondpilot/fonts/JuliaMono-Regular.ttf
resvg	0.51.0	Apache-2.0 OR MIT, vendored source and notices	bin/resvg.exe
libarchive	3.8.12	BSD, bundled notices	compiled
Expat	2.11.0	MIT	compiled
zlib	1.4	Zlib	compiled
win-iconv	0.0.11	public domain	compiled
GCC runtime	10.4.0	GPL-3.0 with GCC Runtime Library Exception	compiled
MinGW-w64	Rtools42-5355, LLVM-MinGW 20261215	bundled notices	compiled
CRoaring	4.7.1	Apache-2.0 OR MIT	compiled
Jansson	2.15.0	MIT	compiled
liblzma	5.8.3	0BSD	compiled
Snappy	1.2.2	BSD-3-Clause	compiled
bzip2	1.0.8	bzip2-1.0.6	compiled
Zstandard	1.5.7	BSD-3-Clause OR GPL-2.0	compiled
EOF
awk '$2 !~ /^wgpu-native\//' packaging/notices.sources > "$licenses/notices.sources"
while read -r digest file url; do
    fetch_checked "$url" "$digest" "$cache/licenses/$file"
    install -Dm644 "$cache/licenses/$file" "$licenses/$file"
done < "$licenses/notices.sources"
install -m644 ../LICENSE "$licenses/PondPilot-LICENSE"
install -m644 pkg/{LICENSE,THIRD-PARTY-NOTICES.md,UNICODE-LICENSE.txt} "$licenses/Blood/"
install -m644 "$stage/readstat/LICENSE" "$licenses/ReadStat-LICENSE"
install -m644 "$stage/minizip-ng/LICENSE" "$licenses/minizip-ng-LICENSE"
install -m644 "$stage/zlib/LICENSE" "$licenses/zlib-LICENSE"
install -m644 "$stage/expat/COPYING" "$licenses/Expat-COPYING"
install -m644 "$stage/libarchive/COPYING" "$licenses/libarchive-COPYING"
for src in jansson roaring bzip2 zstd; do install -m644 "$stage/$src/LICENSE" "$licenses/$src-LICENSE"; done
install -m644 "$stage/liblzma/COPYING.0BSD" "$licenses/liblzma-0BSD"
install -m644 "$stage/snappy/COPYING" "$licenses/snappy-COPYING"
head -5 "$stage/iconv/win_iconv.c" > "$licenses/win-iconv.txt"
cat "$stage/excel/LICENSE" "$stage/excel/src/excel/numformat/LICENSE" > "$licenses/Excel-LICENSE"
install -m644 "$cache"/{COPYING3,COPYING.RUNTIME} "$stage"/tool/x86_64-w64-mingw32/share/mingw32/COPYING* "$licenses/mingw/"
install -m644 "$cache/resvg-0.51.0.tar.xz" "$licenses/"
for license in LICENSE-APACHE LICENSE-MIT; do
    tar -xOf "$licenses/resvg-0.51.0.tar.xz" "resvg-0.51.0/$license" > "$licenses/resvg-$license"
done

(
    cd "$root"
    printf 'File\tWindows x64 DLLs\n' > "$doc/WINDOWS-ABI.tsv"
    for pe in install.exe bin/*.exe bin/"$ext"/*.duckdb_extension; do
        "$stage/tool/bin/llvm-readobj" --file-headers --coff-imports "$pe" > "$stage/imports"
        grep -q 'Machine: IMAGE_FILE_MACHINE_AMD64' "$stage/imports"
        if grep -aFq "$stage/" "$pe"; then echo "Absolute build path in $pe" >&2; exit 1; fi
        imports=$(awk '/^  Name:/ {print tolower($2)}' "$stage/imports" | sort -u)
        while read -r dll; do
            case "$dll" in
                api-ms-win-*.dll|advapi32.dll|bcrypt.dll|bcryptprimitives.dll|crypt32.dll|d3d12.dll|dcomp.dll|dwmapi.dll|dwrite.dll|dxgi.dll|gdi32.dll|imm32.dll|iphlpapi.dll|kernel32.dll|ntdll.dll|ole32.dll|oleaut32.dll|rstrtmgr.dll|secur32.dll|shell32.dll|user32.dll|windowscodecs.dll|ws2_32.dll) ;;
                *) echo "Unexpected runtime dependency $pe -> $dll" >&2; exit 1 ;;
            esac
        done <<< "$imports"
        printf '%s\t%s\n' "$pe" "$(paste -sd, - <<< "$imports")" >> "$doc/WINDOWS-ABI.tsv"
    done
    find . -type f -print0 | sort -z | xargs -0 sha256sum > "$stage/checksums"
    mv "$stage/checksums" SHA256SUMS
)
# The host's Python can link to zlib or zlib-ng. Use the pinned zlib
# sources for the ZIP so either host produces the same compressed bytes.
(
    cd "$stage"
    tool/bin/clang -O2 -DHAVE_UNISTD_H -DNOCRYPT -Izlib \
        zlib/{adler32,crc32,deflate,trees,zutil}.c zlib/contrib/minizip/{ioapi,zip,minizip}.c -o minizip
    [[ -z $(find "$name" -type l -print -quit) ]] || { echo 'Unexpected symlink in Windows package' >&2; exit 1; }
    find "$name" -type f -print0 | sort -z > members
    mapfile -d '' -t files < members
    touch -d @315532800 -- "${files[@]}" # 1980-01-01 UTC, the earliest DOS timestamp
    ./minizip -6 candidate.zip "${files[@]}" > zip.log || { cat zip.log >&2; exit 1; }
    unzip -tq candidate.zip
)
mkdir -p "$(dirname "$dest")"
mv -T "$stage/candidate.zip" "$dest"
(cd "$(dirname "$dest")" && sha256sum -- "$(basename "$dest")") > "$dest.sha256"
printf 'Created unsigned Windows x64 candidate %s\n' "$dest"
