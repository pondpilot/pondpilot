#!/usr/bin/env bash
# Run the real desktop app under fresh compositor, accessibility and user sessions.
set -euo pipefail
cd "$(dirname "$0")/.."
root=$PWD
suite=${1:-workspace}
[[ $suite == workspace || $suite == performance ]] || exit 2
archive=
if [[ $# -gt 1 ]]; then
    [[ $suite == performance && $# == 2 && -f $2 ]] || exit 2
    archive=$(realpath "$2")
fi
: "${TMPDIR:?Set TMPDIR to a disk-backed directory}"
if [[ $TMPDIR != /* || $(stat -f -c %T "$TMPDIR") =~ ^(tmpfs|ramfs)$ ]]; then
    echo 'Use an absolute, disk-backed TMPDIR' >&2
    exit 1
fi
[[ $EUID != 0 ]] || { echo 'Permission-failure tests require an unprivileged user' >&2; exit 1; }
[[ -n $archive || -x pondpilot ]] || { echo 'Run just build first' >&2; exit 1; }
for cmd in xdotool xclip sway swaymsg wtype wl-copy wl-paste dbus-run-session dbus-daemon gdbus uv; do
    command -v "$cmd" >/dev/null || { echo "Missing workspace test dependency $cmd" >&2; exit 1; }
done
driver=${VK_DRIVER_FILES:-}
gpu=
if [[ $suite == performance && -n ${POND_PERF_GPU:-} ]]; then
    gpu=$(realpath "$POND_PERF_GPU")
    [[ $gpu == /dev/dri/renderD* && -c $gpu && -r $gpu && -w $gpu && -f $driver ]] || {
        echo 'GPU tests need an accessible render node and explicit VK_DRIVER_FILES' >&2
        exit 1
    }
    command -v Xwayland >/dev/null || { echo 'Missing Xwayland' >&2; exit 1; }
else
    command -v Xvfb >/dev/null || { echo 'Missing Xvfb' >&2; exit 1; }
fi
if [[ -z $driver ]]; then
    for json in /usr/share/vulkan/icd.d/lvp*.json; do [[ ! -f $json ]] || driver=$json; done
fi
[[ -f $driver ]] || { echo 'Set VK_DRIVER_FILES to a Vulkan ICD JSON' >&2; exit 1; }
driver=$(realpath "$driver")
work=$(mktemp -d "$TMPDIR/pw.XXXXXX")
cleanup() {
    local volume
    for volume in "$work"/{x,w}/full; do
        if [[ $suite == performance ]] && findmnt --mountpoint "$volume" -rn >/dev/null; then
            fusermount3 -u "$volume" || { echo "Unmount $volume before cleanup" >&2; return 1; }
        fi
    done
    for volume in "$work"/{x,w}/state/pondpilot; do
        [[ ! -d $volume ]] || chmod u+w "$volume"
    done
    rm -rf --one-file-system "$work"
}
trap cleanup EXIT
mkdir "$work/bin"
if [[ -n $archive ]]; then
    read -r expected _ < "$archive.sha256"
    [[ $expected =~ ^[0-9a-f]{64}$ ]]
    printf '%s  %s\n' "$expected" "$archive" | sha256sum --check -
    mkdir "$work/archive" "$work/install"
    tar -xzf "$archive" -C "$work/archive" --strip-components=1
    (
        export HOME="$work/install" XDG_DATA_HOME="$work/install/data"
        unset LD_LIBRARY_PATH LD_PRELOAD
        "$work/archive/install.sh" --check
        "$work/archive/install.sh"
    )
    release=$work/install/data/pondpilot-desktop/current
    ln -s "$work/install/.local/bin/pondpilot" "$work/bin/pondpilot"
    ln -s "$release"/{lib,share} "$work/"
    cmp "$work/archive/bin/pondpilot" "$work/bin/pondpilot"
    echo "Installed $(<"$release/VERSION") archive_sha256=$expected"
else
    # Freeze one build across restarts, even if another build replaces pondpilot.
    share=$work/share/pondpilot
    extensions=extensions/v2.0.1/linux_amd64
    mkdir -p "$work/bin/$extensions" "$work/lib" "$share"/{fonts,sample-data}
    cp --reflink=auto pondpilot "$work/bin/"
    cp --reflink=auto .blood/"$extensions"/{avro,ducklake,httpfs,iceberg,quack}.duckdb_extension "$work/bin/$extensions/"
    cp .blood/fonts/NotoEmoji.ttf "$share/fonts/"
    cp ../docs/sample-data/regional_sales_metrics_2024.csv "$share/sample-data/"
    for lib in libduckdb.so libwgpu_native.so; do
        src=$(ldd "$work/bin/pondpilot" | awk -v name="$lib" '$1==name {print $3}')
        [[ -f $src ]] || { echo "Cannot resolve $lib" >&2; exit 1; }
        cp --reflink=auto "$src" "$work/lib/$lib"
    done
fi
sha256sum "$work/bin/pondpilot"

evidence=${POND_PERF_EVIDENCE:-}
if [[ -n $evidence ]]; then
    [[ -n $archive && -n $gpu && -f $evidence/request.json && ! -e $evidence/x11 && ! -e $evidence/wayland ]] ||
        { echo 'Performance evidence requires an installed GPU run and a fresh request directory.' >&2; exit 1; }
    command -v grim >/dev/null
    cp "$evidence/request.json" "$work/request.json"
    printf '%s\n' "$expected" > "$work/archive.sha256"
fi

if [[ $suite == performance ]]; then
    bash tests/performance.sh "$work/bin"
else
    "${CC:-clang}" -std=c23 -Wall -Wextra -Werror -O2 -fPIC -shared tests/workspace-crash.c -ldl -o "$work/bin/crash.so"
fi

for mode in x11 wayland; do
    dir=$work/${mode:0:1}
    mkdir -m 700 "$dir" "$dir"/{home,run,state,tmp}
    echo "Checking PondPilot $suite on $mode"
    if ! (cd "$dir" && exec env -i PATH="$PATH" LANG=C.UTF-8 LC_ALL=C.UTF-8 \
        HOME="$dir/home" XDG_RUNTIME_DIR="$dir/run" XDG_STATE_HOME="$dir/state" TMPDIR="$dir/tmp" \
        XDG_SESSION_TYPE="$mode" GDK_BACKEND="$mode" GSETTINGS_BACKEND=memory GIO_USE_VFS=local \
        VK_DRIVER_FILES="$driver" POND_PERF_GPU="$gpu" LP_NUM_THREADS=4 timeout -k 10 240 dbus-run-session -- \
        bash "$root/tests/workspace-session.sh" "$root" "$suite") 2>"$dir/session.log"; then
        tail -n 50 "$dir"/*.log >&2
        exit 1
    fi
done
if [[ -n $evidence ]]; then
    cp -R "$work/x/evidence" "$evidence/x11"
    cp -R "$work/w/evidence" "$evidence/wayland"
fi
