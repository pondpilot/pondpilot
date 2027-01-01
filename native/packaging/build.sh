#!/usr/bin/env bash
# Build the exact source snapshot that will accompany the Linux executable.
# Set POND_BUILD_CHECKS to run the app tests and lint on it as well.
set -euo pipefail
ulimit -c 0
export LC_ALL=C
umask 022
[[ $(uname -sm) == 'Linux x86_64' ]] || { echo 'Expected Linux x86-64' >&2; exit 1; }
if [[ $# != 1 || $1 != *.tar.gz ]]; then
    echo 'Usage: bash packaging/build.sh /path/to/pondpilot-linux-x86_64.tar.gz' >&2
    exit 2
fi
dest=$(realpath -m -- "$1")
cd "$(dirname "$0")/.."
for tool in blood just clang clang++ readelf unzip desktop-file-validate tar gzip curl sha256sum; do
    command -v "$tool" >/dev/null || { echo "Missing builder dependency $tool" >&2; exit 1; }
done
cache=$(realpath -m -- "${POND_PACKAGE_CACHE:-$PWD/.blood/package-cache}")
stage=$(mktemp -d "${TMPDIR:?Set TMPDIR to a disk-backed location}/pondpilot-linux.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT

# Freeze the source before downloading anything or compiling. Explicit
# inputs keep workspaces, existing executables and generated packages out.
archive() {
    tar --sort=name --mtime="@${SOURCE_DATE_EPOCH:-0}" \
        --owner=0 --group=0 --numeric-owner --format=gnu -cf - "$@" | gzip -n
}
(
    cd ..
    archive --exclude='__pycache__' --exclude='*.pyc' --exclude='.*' \
        LICENSE docs/sample-data/regional_sales_metrics_2024.csv \
        public/favicon.svg public/assets/pwa-icons/{192,512}.png \
        tests/fixtures/readstat/sample.{dta,sas7bdat,sav,zsav,por,xpt} \
        native/{VERSION,app,cc.sh,desktop,duck-extensions.sha256,justfile,package.lock,packaging,patches,setup.sh,setup-duck.sh,tests,workspace.blood}
) > "$stage/native-source.tar.gz"
mkdir "$stage/source"
tar -xzf "$stage/native-source.tar.gz" -C "$stage/source"
cd "$stage/source/native"
source packaging/fetch.sh

version=$(<VERSION)
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+([.-][a-zA-Z0-9.-]+)?$ ]]
name=pondpilot-$version-linux-x86_64
root=$stage/$name
doc=$root/share/doc/pondpilot
licenses=$root/share/licenses/pondpilot
share=$root/share/pondpilot
extensions=extensions/v2.0.1/linux_amd64
app=io.pondpilot.PondPilot
mkdir -p "$root/bin/$extensions" "$root/lib" "$share"/{fonts,sample-data} "$doc" \
    "$licenses"/{Blood,wgpu-native} "$root/share"/{applications,mime/packages}

# Ship a matching official shared library. Do not bundle a distro's libc,
# graphics drivers, fontconfig, certificates or display-system libraries.
fetch_checked https://github.com/duckdb/duckdb/releases/download/v2.0.1/duckdb-shared-libs-linux-amd64.tar.gz \
    e25502612fed533a243b61f23a2a574daad030e7e88906222a5f0ab30d06769e "$cache/duckdb.tar.gz"
fetch_checked https://codeload.github.com/duckdb/duckdb/tar.gz/refs/tags/v2.0.1 \
    1deae9d4917bd069c46c25c6ddbe51a2ef06cc7c12e6a10132af4fa0fb834a14 "$cache/duckdb-headers.tar.gz"
fetch_checked https://github.com/gfx-rs/wgpu-native/releases/download/v29.0.1.1/wgpu-linux-x86_64-release.zip \
    95a4d90c071005a98d03eab348beaa6b07e16eb00d1dcdb9f8348f75eb97ec5a "$cache/wgpu.zip"
fetch_checked https://github.com/NixOS/patchelf/releases/download/0.19.3/patchelf-0.19.3-x86_64.tar.gz \
    38861b171079e440b25ac86483284f690d0ee7921dba98b0c8fe04a9b0a11667 "$cache/patchelf.tar.gz"
tar -xzf "$cache/patchelf.tar.gz" -C "$stage" ./bin/patchelf
tar -xOzf "$cache/duckdb.tar.gz" libduckdb.so > "$root/lib/libduckdb.so"
unzip -p "$cache/wgpu.zip" lib/libwgpu_native.so > "$root/lib/libwgpu_native.so"
# Upstream leaves its symbol tables in. The exported symbols, which the app and
# the extensions use, stay. Everything below tests the libraries as shipped.
strip --strip-unneeded "$root/lib/libduckdb.so" "$root/lib/libwgpu_native.so"
mkdir "$stage/include"
tar -xzf "$cache/duckdb-headers.tar.gz" --strip-components=3 -C "$stage/include" duckdb-2.0.1/src/include
unzip -q "$cache/wgpu.zip" 'include/*' -d "$stage"

# Use the same headers, ABI checks, engine and export tests as development,
# with the exact two libraries shipped below. Never inherit a developer's
# compiler wrapper or a store that belongs to a different workspace.
(
    unset BLOOD_DAEMON BLOOD_TOOLCHAIN BLOOD_TARGET BLOOD_NATIVE_TARGET CPATH
    # Blood builds for x86-64-v3 unless told otherwise. The official DuckDB
    # library needs that too, so an older CPU could not run the app anyway.
    export BLOOD_CC=clang POND_CC=clang CC=clang CXX="$PWD/.blood/clang++"
    export BLOOD_DB="$stage/store" BLOOD_CACHE_DIR="$stage/blood-cache" BLOOD_PKG_CACHE="$cache/blood-pkgs"
    export C_INCLUDE_PATH="$stage/include" CPLUS_INCLUDE_PATH="$stage/include"
    export LIBRARY_PATH="$root/lib" LD_LIBRARY_PATH="$root/lib"
    export POND_SKIP_MOTHERDUCK=1
    export TMPDIR="$stage/tmp"
    mkdir -p "$TMPDIR" .blood "$cache"/{extensions,fonts}
    ln -s ../packaging/cc.sh .blood/clang++
    ln -s "$cache/extensions" .blood/extensions
    ln -s "$cache/fonts" .blood/fonts
    ln -s "$stage/include" .blood/include
    ln -s "$root/lib" .blood/lib
    cp package.lock "$stage/package.lock"
    just --tempdir "$TMPDIR" setup test-duckdb test-export
    if [[ -n ${POND_BUILD_CHECKS:-} ]]; then
        # Blood starts its test programs without LD_LIBRARY_PATH.
        printf '#!/bin/sh\nexec "%s/packaging/cc.sh" -Wl,-rpath,"%s/lib" "$@"\n' "$PWD" "$root" > "$stage/test-cc"
        chmod 755 "$stage/test-cc"
        POND_DUCKDB_EXTENSIONS="$PWD/.blood/extensions" POND_CC="$stage/test-cc" BLOOD_CC="$PWD/cc.sh" \
            blood test app/ --timeout 120
        blood lint app/
    fi
    if [[ -n ${POND_SERVICE_CHECKS:-} ]]; then
        bash tests/vault.sh
        bash tests/databases.sh
    fi
    POND_CC="$PWD/packaging/cc.sh" BLOOD_CC="$PWD/cc.sh" blood build pond.main --release -o pondpilot
    cmp "$stage/package.lock" package.lock
)
LD_LIBRARY_PATH="$root/lib" LD_BIND_NOW=1 .blood/check-duck
install -m755 pondpilot "$root/bin/pondpilot"
# Keep only the private, relocatable directory and prefer it over host DuckDB.
"$stage/bin/patchelf" --force-rpath --set-rpath "\$ORIGIN/../lib" "$root/bin/pondpilot"
if grep -aFq "$stage/" "$root/bin/pondpilot"; then
    echo 'Unexpected absolute staging path in the executable.' >&2
    exit 1
fi
env -u LD_LIBRARY_PATH ldd -r "$root/bin/pondpilot" > "$stage/linked"
if grep -E 'not found|undefined symbol' "$stage/linked" ||
   ! grep -Fq "libduckdb.so => $root/bin/../lib/" "$stage/linked" ||
   ! grep -Fq "libwgpu_native.so => $root/bin/../lib/" "$stage/linked"; then
    cat "$stage/linked" >&2
    echo 'Unresolved dependency, ABI mismatch, or missing native renderer.' >&2
    exit 1
fi

sed "s/@VERSION@/$version/" packaging/COMPONENTS.tsv > "$doc/COMPONENTS.tsv"
# An allow-list excludes obsolete cached builds and the separately licensed
# MotherDuck plug-in. Verify the exact extracted bytes, including signatures.
extension_digest() {
    awk -v file="linux_amd64/$1" '$2 == file { print $1; found=1 } END { if (!found) exit 1 }' duck-extensions.sha256
}
while read -r ext rev; do
    file=$ext.duckdb_extension
    digest=$(extension_digest "$file")
    printf '%s  %s\n' "$digest" ".blood/$extensions/$file" | sha256sum --check --quiet -
    install -m644 ".blood/$extensions/$file" "$root/bin/$extensions/"
    printf 'DuckDB %s\t%s\tMIT, bundled notices\tbin/%s/%s\n' "$ext" "$rev" "$extensions" "$file" >> "$doc/COMPONENTS.tsv"
done < packaging/extensions.lock

# All source URLs and checksums travel with the individual license texts.
while read -r digest file url; do
    fetch_checked "$url" "$digest" "$cache/licenses/$file"
    install -Dm644 "$cache/licenses/$file" "$licenses/$file"
done < packaging/notices.sources
install -m644 packaging/notices.sources "$licenses/"
install -m644 pkg/{LICENSE,THIRD-PARTY-NOTICES.md,UNICODE-LICENSE.txt} "$licenses/Blood/"
install -m644 .blood/{ReadStat-LICENSE,Excel-LICENSE,minizip-ng-LICENSE} "$licenses/"
install -m644 packaging/wgpu-notices.txt "$licenses/wgpu-native/"
install -m644 ../LICENSE "$licenses/PondPilot-LICENSE"
install -m644 .blood/fonts/OFL.txt "$licenses/NotoEmoji-OFL.txt"
install -m644 .blood/fonts/NotoEmoji.ttf "$share/fonts/"
install -m644 ../docs/sample-data/regional_sales_metrics_2024.csv "$share/sample-data/"
desktop-file-validate packaging/pondpilot.desktop
install -m644 packaging/pondpilot.desktop "$root/share/applications/"
install -m644 "packaging/$app.xml" "$root/share/mime/packages/"
icons=$root/share/icons/hicolor
install -Dm644 ../public/favicon.svg "$icons/scalable/apps/$app.svg"
for size in 192 512; do
    install -Dm644 "../public/assets/pwa-icons/$size.png" "$icons/${size}x$size/apps/$app.png"
done
plugin=$(extension_digest motherduck.duckdb_extension)
compressed=$(extension_digest motherduck.duckdb_extension.gz)
plugin_version=$(awk -F '\t' '$1 == "MotherDuck" { print $2 }' "$doc/COMPONENTS.tsv")
[[ $plugin_version =~ ^2\.0\.1(-[a-zA-Z0-9]+)+$ ]] || { echo 'Invalid MotherDuck release pin.' >&2; exit 1; }
sed -e "s/@PLUGIN_SHA256@/$plugin/" -e "s/@PLUGIN_GZ_SHA256@/$compressed/" \
    -e "s/@PLUGIN_VERSION@/$plugin_version/" packaging/install.sh > "$root/install.sh"
chmod 755 "$root/install.sh"
install -m644 packaging/README.md "$root/README.md"

mv "$stage/native-source.tar.gz" "$doc/"
source_hash=$(sha256sum "$doc/native-source.tar.gz")
printf '%s-native.%.12s\n' "$version" "$source_hash" > "$root/VERSION"
(
    cd "$root"
    printf 'File\tELF dependencies\tRequired symbol versions\n' > "$doc/LINUX-ABI.tsv"
    for object in bin/pondpilot lib/*.so bin/"$extensions"/*.duckdb_extension; do
        needed=$(readelf -d "$object" | awk -F '[][]' '/NEEDED/{print $2}' | sort -u | paste -sd, -)
        symbols=$(readelf --version-info "$object" | awk '/Name: (GLIBC|GLIBCXX|CXXABI)_[0-9]/{print $3}' | sort -Vu | paste -sd, -)
        printf '%s\t%s\t%s\n' "$object" "$needed" "$symbols" >> "$doc/LINUX-ABI.tsv"
    done
    find . -type f -print0 | sort -z | xargs -0 sha256sum > "$stage/checksums"
    mv "$stage/checksums" SHA256SUMS
)
mkdir -p "$(dirname "$dest")"
(cd "$stage" && archive "$name") > "$stage/pondpilot.tar.gz"
mv -T "$stage/pondpilot.tar.gz" "$dest"
(cd "$(dirname "$dest")" && sha256sum -- "$(basename "$dest")") > "$dest.sha256"
printf 'Created %s\n' "$dest"
