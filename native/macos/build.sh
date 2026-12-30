#!/usr/bin/env bash
# A clean, local Apple Silicon build. sign.sh signs the result for a release.
set -euo pipefail
umask 022
ulimit -c 0
if [[ $# != 1 || $1 != *.zip ]]; then
    echo 'Usage: bash macos/build.sh /path/to/pondpilot-macos-arm64.zip' >&2
    exit 2
fi
if [[ $(uname -sm) != "Darwin arm64" || $(sw_vers -productVersion | cut -d. -f1) -lt 15 ]]; then
    echo 'Build on Apple Silicon running macOS 15 or newer.' >&2
    exit 1
fi
for tool in xcrun clang clang++ ar uv just shasum unzip curl patch sips iconutil plutil otool lipo openssl; do
    command -v "$tool" >/dev/null || { echo "Missing build dependency $tool" >&2; exit 1; }
done
if ! xcrun clang -std=c23 -fsyntax-only -x c - <<'C'
#include <expat.h>
#include <iconv.h>
#include <zlib.h>
C
then
    echo 'Install current Xcode command line tools with C23 support and the macOS SDK.' >&2
    exit 1
fi
mkdir -p "$(dirname "$1")"
dest=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
cd "$(dirname "$0")/.."
cache=${POND_PACKAGE_CACHE:-$PWD/.blood/package-cache/macos}
mkdir -p "$cache"
export POND_PACKAGE_CACHE
POND_PACKAGE_CACHE=$(cd "$cache" && pwd)
stage=$(mktemp -d "${TMPDIR:?Set TMPDIR to a disk-backed location}/pondpilot-macos.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
export TMPDIR=$stage/tmp
mkdir -p "$TMPDIR" "$stage/source"
export POND_PYTHON
POND_PYTHON=$(xcrun --find python3)
py=(uv run --offline --no-project --python "$POND_PYTHON" python macos/package.py)
"${py[@]}" snapshot "$stage/native-source.tar.gz"
tar -xzf "$stage/native-source.tar.gz" -C "$stage/source"
cd "$stage/source/native"

unset BLOOD_DAEMON BLOOD_TOOLCHAIN BLOOD_TARGET BLOOD_NATIVE_TARGET POND_DUCKDB_CLI
unset CPATH C_INCLUDE_PATH CPLUS_INCLUDE_PATH LIBRARY_PATH DYLD_LIBRARY_PATH DYLD_FALLBACK_LIBRARY_PATH
export MACOSX_DEPLOYMENT_TARGET=15.0
source packaging/fetch.sh
source macos/inputs.sh
fetch_sdk "$POND_PACKAGE_CACHE" "$stage/sdk"
# Drop the local symbols that upstream leaves in, and renew the signature that
# this breaks. Everything below tests the library as shipped.
strip -x "$stage/sdk/lib/libduckdb.dylib"
codesign --force --sign - "$stage/sdk/lib/libduckdb.dylib"
fetch_tools "$POND_PACKAGE_CACHE" "$stage/tools"
export PATH="$stage/tools:$PATH"
export BLOOD_DB=$stage/store BLOOD_CACHE_DIR=$stage/blood-cache
export BLOOD_PKG_CACHE=$POND_PACKAGE_CACHE/blood-pkgs
export CC=$PWD/.blood/clang CXX=$PWD/.blood/clang++ POND_SKIP_MOTHERDUCK=1
mkdir -p .blood "$POND_PACKAGE_CACHE"/{extensions,fonts}
ln -s ../macos/cc.sh .blood/clang
ln -s ../macos/cc.sh .blood/clang++
ln -s "$stage/sdk/include" .blood/include
ln -s "$stage/sdk/lib" .blood/lib
ln -s "$POND_PACKAGE_CACHE/extensions" .blood/extensions
ln -s "$POND_PACKAGE_CACHE/fonts" .blood/fonts
cp package.lock "$stage/package.lock"
BLOOD_CC="$CC" just --tempdir "$TMPDIR" setup
bash macos/check.sh
POND_CC="$PWD/macos/cc.sh" BLOOD_CC="$PWD/cc.sh" blood build pond.main --release -o pondpilot
cmp "$stage/package.lock" package.lock

root=$stage/release
app=$root/PondPilot.app/Contents
res=$app/Resources
ext=extensions/v2.0.1/osx_arm64
mkdir -p "$app/MacOS" "$app/Frameworks" "$res"/{docs,fonts,sample-data,licenses/Blood}
install -m755 pondpilot .blood/resvg "$app/MacOS/"
install -m755 .blood/lib/libduckdb.dylib "$app/Frameworks/"
install -m644 "$stage/native-source.tar.gz" "$res/docs/"
install -m644 ../docs/sample-data/regional_sales_metrics_2024.csv "$res/sample-data/"
install -m644 .blood/fonts/NotoEmoji.ttf "$res/fonts/"
version=$("${py[@]}" describe "$app")
plutil -lint "$app/Info.plist"
icon=$stage/PondPilot.iconset
mkdir "$icon"
for size in 16 32 128 256 512; do
    for scale in 1 2; do
        suffix=
        if ((scale == 2)); then suffix=@2x; fi
        sips -Z "$((size * scale))" ../public/assets/pwa-icons/512.png \
            --out "$icon/icon_${size}x${size}${suffix}.png" >/dev/null
    done
done
iconutil -c icns "$icon" -o "$res/PondPilot.icns"
components=$res/docs/COMPONENTS.tsv
sed -e '/^wgpu-native/d' -e "s/@VERSION@/$version/" \
    -e 's|lib/libduckdb.so|Frameworks/libduckdb.dylib|' -e 's|share/pondpilot/fonts|Resources/fonts|' \
    packaging/COMPONENTS.tsv > "$components"
printf 'resvg\t0.51.0\tApache-2.0 OR MIT, bundled notices\tMacOS/resvg\n' >> "$components"
# DuckDB adds a description and its signature after the end of the library.
# Apple refuses to sign or notarize a library with something behind it, so the
# app gets the part before that. DuckDB loaded and checked the whole file above.
while read -r name rev; do
    file=$name.duckdb_extension
    checksum=$(awk -v file="osx_arm64/$file" '$2 == file {print $1}' duck-extensions.sha256)
    matches_digest "$checksum" ".blood/$ext/$file"
    read -r size checksum < <(awk -v name="$name" '$1 == name {print $2, $3}' macos/extensions.tsv)
    head -c "$size" ".blood/$ext/$file" > "$app/Frameworks/$file"
    matches_digest "$checksum" "$app/Frameworks/$file"
    codesign --verify --strict "$app/Frameworks/$file"
    printf 'DuckDB %s\t%s\tMIT, bundled notices\tFrameworks/%s\n' "$name" "$rev" "$file" >> "$components"
done < packaging/extensions.lock

licenses=$res/licenses
awk '$2 !~ /^wgpu-native\//' packaging/notices.sources > "$licenses/notices.sources"
while read -r checksum file url; do
    fetch_checked "$url" "$checksum" "$POND_PACKAGE_CACHE/licenses/$file"
    mkdir -p "$(dirname "$licenses/$file")"
    install -m644 "$POND_PACKAGE_CACHE/licenses/$file" "$licenses/$file"
done < "$licenses/notices.sources"
install -m644 ../LICENSE "$licenses/PondPilot-LICENSE"
install -m644 .blood/fonts/OFL.txt "$licenses/NotoEmoji-OFL.txt"
install -m644 pkg/{LICENSE,THIRD-PARTY-NOTICES.md,UNICODE-LICENSE.txt} "$licenses/Blood/"
install -m644 .blood/{ReadStat-LICENSE,Excel-LICENSE,minizip-ng-LICENSE} "$licenses/"
# The official source release includes the vendored Cargo dependencies. Keep
# the notices of each, including fonts and Unicode data, without the sources.
# A few have none. The manifest names the license of every one.
fetch_checked "$resvg_url/resvg-0.51.0.tar.xz" \
    234bf9455fd378575d82e378cd776d3c08b9e9acf7e21f941c79ad2e069eec49 "$POND_PACKAGE_CACHE/resvg-0.51.0.tar.xz"
mkdir "$stage/resvg"
tar -xf "$POND_PACKAGE_CACHE/resvg-0.51.0.tar.xz" -C "$stage/resvg"
(
    cd "$stage/resvg/resvg-0.51.0"
    find . -type f \( -iname 'license*' -o -iname 'licence*' -o -iname 'copying*' -o -iname 'copyright*' \
        -o -iname 'notice*' -o -iname 'unlicense*' -o -iname 'ofl*' \
        -o -path './vendor/*/Cargo.toml' \) -print | LC_ALL=C sort > "$stage/resvg/notices"
    # Every bundled dependency must still be accounted for.
    (($(wc -l < "$stage/resvg/notices") >= 100))
    tar -czf "$licenses/resvg-notices.tar.gz" -T "$stage/resvg/notices"
)
for license in LICENSE-APACHE LICENSE-MIT; do
    install -m644 "$stage/resvg/resvg-0.51.0/$license" "$licenses/resvg-$license"
done

bash tests/macos-link.sh "$app" > "$res/docs/MACOS-ABI.tsv"
cp macos/README.md "$root/"
compressed=$(awk '$2 == "osx_arm64/motherduck.duckdb_extension.gz" {print $1}' duck-extensions.sha256)
plugin=$(awk '$2 == "osx_arm64/motherduck.duckdb_extension" {print $1}' duck-extensions.sha256)
sed -e "s/@PLUGIN_SHA256@/$plugin/" -e "s/@PLUGIN_GZ_SHA256@/$compressed/" macos/install.sh > "$root/install.sh"
chmod 755 "$root/install.sh"
"${py[@]}" archive "$root" "$stage/application.zip"
bash "$root/install.sh" --check
mv "$stage/application.zip" "$dest"
(cd "$(dirname "$dest")" && shasum -a 256 "$(basename "$dest")") > "$dest.sha256"
cat "$dest.sha256"
