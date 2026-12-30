#!/usr/bin/env bash
# Verify a local builder's artifact. Keep the Windows runtime, display, cache
# and registry private. None of the Wine-only DLLs are part of the candidate.
set -euo pipefail
ulimit -c 0
umask 077
[[ $# == 1 && $1 == *.zip ]] || { echo 'Usage: bash tests/windows.sh /path/to/candidate.zip' >&2; exit 2; }
archive=$(realpath -m -- "$1")
previous=
if [[ -n ${POND_WINDOWS_PREVIOUS_ZIP:-} ]]; then
    previous=$(realpath -- "$POND_WINDOWS_PREVIOUS_ZIP")
fi
cd "$(dirname "$0")/.."
source packaging/fetch.sh
cache=$(realpath -m -- "${POND_PACKAGE_CACHE:-$PWD/.blood/windows-cache}")
export POND_PACKAGE_CACHE="$cache" UV_CACHE_DIR="$cache/uv"
for tool in bwrap cc pkg-config xvfb-run xauth xdotool openbox magick jq openssl uv python3 bsdtar winepath \
            dbus-run-session dbus-uuidgen gdbus fcitx5 fcitx5-remote; do
    command -v "$tool" >/dev/null || { echo "Missing test dependency $tool" >&2; exit 1; }
done
pkg-config --exists gtk+-3.0 || { echo 'GTK 3 development files required' >&2; exit 1; }
[[ -x /usr/bin/wine && -x /usr/bin/wineserver ]] || { echo 'Wine is required in /usr/bin' >&2; exit 1; }
work=$(mktemp -d "${TMPDIR:?Set TMPDIR to disk-backed storage}/pondpilot-win-test.XXXXXXXX")
trap 'rm -rf --one-file-system "$work"' EXIT
mkdir -p "$work"/{tmp,package,home,run,prefix,checks,linux,fixtures,harness/tests} "$cache"
export TMPDIR="$work/tmp"
if [[ ! -f $archive ]]; then
    POND_WINDOWS_TESTS="$work/checks" bash windows/build.sh "$archive"
fi
unpack_candidate() {
    local file=$1 destination=$2 digest
    if ! matches_digest "$(awk 'NR==1 {print $1}' "$file.sha256")" "$file"; then
        echo "Candidate ZIP checksum mismatch in $file" >&2
        exit 1
    fi
    unzip -q "$file" -d "$destination" || exit 1
    local packages=("$destination"/pondpilot-*-windows-x64)
    [[ ${#packages[@]} == 1 && -d ${packages[0]} ]] || { echo 'Unexpected Windows package layout' >&2; exit 1; }
    (cd "${packages[0]}" && sha256sum -c --quiet SHA256SUMS) || exit 1
    digest=$(sha256sum < "${packages[0]}/share/doc/pondpilot/native-source.tar.gz") || exit 1
    [[ $(< "${packages[0]}/VERSION") == *"-native.${digest:0:12}" ]] || { echo 'Source snapshot ID mismatch' >&2; exit 1; }
    printf '%s\n' "${packages[0]}"
}
package=$(unpack_candidate "$archive" "$work/package")
if [[ $previous ]]; then
    previous=$(unpack_candidate "$previous" "$work/previous")
    [[ $(< "$package/VERSION") != "$(< "$previous/VERSION")" ]] || { echo 'Expected a different previous version' >&2; exit 1; }
fi
# Use the same frozen harness and fixtures even if the working tree changes
# during a long build.
mkdir "$work/source"
tar --same-permissions -xf "$package/share/doc/pondpilot/native-source.tar.gz" -C "$work/source"
cd "$work/source/native"
if [[ ! -f $work/checks/windows.exe ]]; then
    # A previous package carries its precise build inputs. Use those to
    # compile the matching test executables and check bit reproducibility.
    SOURCE_DATE_EPOCH=$(stat -c %Y workspace.blood) POND_WINDOWS_TESTS="$work/checks" \
        bash windows/build.sh "$work/rebuilt.zip"
    cmp "$work/rebuilt.zip" "$archive"
    printf '%s\n' 'Rebuilt Windows candidate matches the supplied ZIP byte for byte'
fi
cp -r "$package/bin/extensions" "$work/checks/"
cp -r "$work/checks/iceberg" "$work/checks/avro.avro" "$work/fixtures/"
cp "$package/share/pondpilot/sample-data/regional_sales_metrics_2024.csv" "$work/fixtures/sales.csv"
cp ../tests/fixtures/readstat/sample.{dta,sas7bdat,sav,zsav,por,xpt} "$work/fixtures/"
printf '[{"n":40},{"n":2}]' > "$work/fixtures/data.json"
read -ra gtk <<< "$(pkg-config gtk+-3.0 --cflags --libs)"
cc -Wall -Wextra -Werror tests/windows-drag.c "${gtk[@]}" -o "$work/checks/drag"

# The Linux CLI creates the local database and loopback fixtures. The client
# and all operations being tested run through the Windows PE and its DLLs.
fetch_checked https://github.com/duckdb/duckdb/releases/download/v2.0.1/duckdb-cli-linux-amd64.tar.gz \
    b676268be4d39e4e41a904442c9796c9914e645cc085c7505f048f2c992b5eca "$cache/duckdb-cli-linux-amd64.tar.gz"
tar xf "$cache/duckdb-cli-linux-amd64.tar.gz" -C "$work/linux" duckdb
ext=$work/linux/extensions/v2.0.1/linux_amd64
mkdir -p "$ext"
for name in httpfs avro iceberg ducklake quack; do
    file=$name.duckdb_extension
    gzip_hash=$(awk -v path="linux_amd64/$file.gz" '$2==path {print $1}' duck-extensions.sha256)
    hash=$(awk -v path="linux_amd64/$file" '$2==path {print $1}' duck-extensions.sha256)
    fetch_checked "https://extensions.duckdb.org/v2.0.1/linux_amd64/$file.gz" "$gzip_hash" "$cache/linux_amd64/$file.gz"
    gzip -dc "$cache/linux_amd64/$file.gz" > "$ext/$file"
    matches_digest "$hash" "$ext/$file"
done
fetch_checked https://github.com/doitsujin/dxvk/releases/download/v3.2.1/dxvk-3.2.1.tar.gz \
    18798917339c189a6b310f7f72a52fb85bbffc3b2c947b7934b5d271e522405c "$cache/dxvk-3.2.1.tar.gz"
fetch_checked https://github.com/HansKristian-Work/vkd3d-proton/releases/download/v3.2/vkd3d-proton-3.2.tar.zst \
    48c7bec7ce0846d045d97998a66a9d1a34bc7643ef6dae75a3cb81e810d08d9b "$cache/vkd3d-proton-3.2.tar.zst"
tar xf "$cache/dxvk-3.2.1.tar.gz" -C "$work" --strip-components=2 dxvk-3.2.1/x64/dxgi.dll
tar xf "$cache/vkd3d-proton-3.2.tar.zst" -C "$work" --strip-components=2 vkd3d-proton-3.2/x64/d3d12{,core}.dll
# Prefer the host's installed Mesa CPU driver. On the Arch test host a
# matching, hash-verified userspace build is available without installation.
icd=
for path in /usr/share/vulkan/icd.d/lvp_icd{,.x86_64}.json; do
    if [[ -f $path ]]; then icd=$path; break; fi
done
if [[ ! $icd ]]; then
    fetch_checked 'https://stable-mirror.omarchy.org/extra/os/x86_64/vulkan-swrast-1:26.3.1-3-x86_64.pkg.tar.zst' \
        e44a4556033f4eedea1fcf129262610b02c2a8316d5b1db27f21495cedd10404 "$cache/lavapipe.tar.zst"
    bsdtar -xf "$cache/lavapipe.tar.zst" -C "$work" usr/lib/libvulkan_lvp.so usr/share/vulkan/icd.d/lvp_icd.json
    icd=$work/lvp.json
    jq --arg lib "$work/usr/lib/libvulkan_lvp.so" '.ICD.library_path=$lib' \
        "$work/usr/share/vulkan/icd.d/lvp_icd.json" > "$icd"
fi

# Wine maps Z: to the entire filesystem. Give it a private root with no
# host profiles, display sockets, devices or network routes. The fixtures
# and the real Windows client share only the namespace's loopback interface.
cp tests/{windows-*.sh,windows-*.py,remote.py} "$work/harness/tests/"
python=$(uv run --offline --no-project --python /usr/bin/python3 python -c 'import sys; print(sys.executable)')
dbus-uuidgen > "$work/machine-id"
mkdir -m 1777 "$work/tmp/.X11-unix"
box=(/usr/bin/bwrap --unshare-all --die-with-parent --new-session --proc /proc --dev /dev
    --bind "$work" "$work" --chdir "$work" --bind "$work/tmp" /tmp --symlink usr/bin /bin
    --ro-bind "$work/machine-id" /etc/machine-id)
for path in /usr/{bin,lib,lib64,share,libexec} /lib /lib64 \
            /etc/{passwd,group,nsswitch.conf,hosts,services,protocols,fonts,ld.so.cache,localtime,xdg,vulkan,ssl}; do
    [[ ! -e $path ]] || box+=(--ro-bind "$path" "$path")
done
cd "$work"
env -i WORK="$work" NATIVE="$work/harness" PACKAGE="$package" PREVIOUS="$previous" PYTHON="$python" PYTHONDONTWRITEBYTECODE=1 \
    LANG=C.UTF-8 LC_ALL=C.UTF-8 HOME="$work/home" USER="$(id -un)" LOGNAME="$(id -un)" PATH=/usr/bin:/bin \
    TMPDIR="$work/tmp" XDG_RUNTIME_DIR="$work/run" XDG_CONFIG_HOME="$work/home/.config" \
    XDG_DATA_HOME="$work/home/.local/share" XDG_CACHE_HOME="$work/home/.cache" \
    VK_DRIVER_FILES="$icd" LIBGL_ALWAYS_SOFTWARE=1 WINEDEBUG=-all WINEPREFIX="$work/prefix" \
    WINEDLLOVERRIDES='winemenubuilder.exe,mscoree,mshtml=;d3d12,d3d12core,dxgi=n,b' \
    "${box[@]}" xvfb-run -a -e "$work/xvfb.log" -s '-screen 0 2400x1500x24 -nolisten tcp -extension GLX' \
    timeout -k 10 720 dbus-run-session -- bash "$work/harness/tests/windows-session.sh"
