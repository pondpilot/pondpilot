#!/usr/bin/env bash
# Run after setup. No display, bus, XDG directories or input devices from the
# caller's desktop reach the test sessions.
set -euo pipefail
cd "$(dirname "$0")/.."
root=$PWD
work=$(mktemp -d "$TMPDIR/pd.XXXXXX")
trap 'rm -rf --one-file-system "$work"' EXIT
# Reproduce setup from pristine inputs and compare with the package under
# test. An out-of-date staged host can otherwise give false positive results.
(
    mkdir -p "$work/pkg/ui/linux"
    cp -r desktop "$work/"
    cp pkg/revision "$work/pkg/"
    cp pkg/ui/linux/{shell_linux.h,shell_linux.c,x11_linux.c,wayland_linux.c,text_linux.c,wgpu_linux.c} "$work/pkg/ui/linux/"
    cp pkg/ui/pond/manifest.orig "$work/pkg/ui/package.blood"
    cd "$work"
    bash desktop/setup.sh
    cmp pkg/ui/package.blood "$root/pkg/ui/package.blood"
    diff -r pkg/ui/pond "$root/pkg/ui/pond"
    find pkg/ui -type f -printf '%T@ %p\n' | sort >before
    bash desktop/setup.sh
    find pkg/ui -type f -printf '%T@ %p\n' | sort | diff -u before -
    printf '\n// Local edit\n' >>pkg/ui/package.blood
    if bash desktop/setup.sh 2>setup.log; then echo 'Lost local manifest edit' >&2; exit 1; fi
    grep -Fq 'Local edit' pkg/ui/package.blood
)
echo "Desktop setup, reuse and manifest edit protection passed"
cc=$BLOOD_CC
flags=(-std=c23 -Wall -Wextra -Wshadow -Werror -Idesktop)

compile() {
    local name=$1 packages=$2
    shift 2
    local -a args
    local -a deps
    read -r -a deps <<<"$packages"
    pkg-config --print-errors --exists "${deps[@]}"
    read -r -a args <<<"$(pkg-config --cflags --libs "${deps[@]}")"
    "$cc" "${flags[@]}" "tests/desktop-$name.c" "$@" "${args[@]}" -o "$work/$name"
}

compile drop glib-2.0 desktop/drop.c -fsanitize=address,undefined -fno-sanitize-recover=all
"$work/drop"
compile theme gio-2.0 desktop/system.c
env -i PATH="$PATH" HOME="$work" TMPDIR="$TMPDIR" GSETTINGS_BACKEND=memory "$work/theme"

compile text "freetype2 harfbuzz fontconfig" -Ipkg/ui -Ipkg/ui/linux -Ipkg/ui/mac -Ipkg/ui/pond \
    pkg/ui/pond/wgpu_linux.c -lwgpu_native -pthread -lm
env -i PATH="$PATH" HOME="$work" TMPDIR="$TMPDIR" LANG=C.UTF-8 "$work/text"

compile source gtk+-3.0
compile clipboard gtk+-3.0
compile pointer wayland-client
compile access "atspi-2 gobject-2.0"
host_deps="freetype2 harfbuzz fontconfig wayland-client xkbcommon xcb xcb-randr xcb-imdkit atk atk-bridge-2.0 gio-2.0 pango"
host_flags=(-Ipkg/ui -Ipkg/ui/linux -Ipkg/ui/linux/third_party -Ipkg/ui/mac -Ipkg/ui/pond
            -DUI_LINUX_HAS_ATSPI=1 -DUI_LINUX_A11Y_ENABLED=1)
compile ownership "$host_deps" "${host_flags[@]}" -ffunction-sections -fdata-sections -Wl,--gc-sections \
    desktop/drop.c pkg/ui/linux/protocols_linux.c -pthread -lm
compile host "$host_deps" "${host_flags[@]}" \
    pkg/ui/pond/{shell_linux.c,drop.c,system.c,access.c,wgpu_linux.c,text_linux.c} \
    pkg/ui/linux/{protocols_linux.c,wayland_stubs.c} \
    -lwgpu_native -pthread -lm

for mode in x11 wayland; do
    dir=$work/${mode:0:1}
    mkdir -m 700 "$dir" "$dir/home" "$dir/run"
    extra=()
    if [[ -n ${VK_DRIVER_FILES:-} ]]; then extra+=("VK_DRIVER_FILES=$VK_DRIVER_FILES"); fi
    if [[ -n ${WLR_RENDER_DRM_DEVICE:-} ]]; then extra+=("WLR_RENDER_DRM_DEVICE=$WLR_RENDER_DRM_DEVICE"); fi
    echo "Checking $mode"
    if ! (cd "$dir" && exec env -i PATH="$PATH" LANG=C.UTF-8 HOME="$dir/home" XDG_RUNTIME_DIR="$dir/run" \
         TMPDIR="$TMPDIR" XDG_SESSION_TYPE="$mode" GDK_BACKEND="$mode" GIO_USE_VFS=local \
         NO_AT_BRIDGE=1 "${extra[@]}" timeout -k 5 60 dbus-run-session -- \
         bash "$root/tests/desktop-session.sh" "$mode" "$work") 2>"$dir/session.log"; then
        tail -n 60 "$dir"/*.log >&2
        exit 1
    fi
done
