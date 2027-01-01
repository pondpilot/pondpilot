#!/usr/bin/env bash
set -euo pipefail

# Run from native/, on either a fresh extract or a workspace set up previously.
# The upstream sources stay intact, including the files its own smoke tests read.
revision=f3fc22cb0beab5bef698feaf274a7d472deb61af
if [[ ! -f pkg/revision || $(<pkg/revision) != "$revision" ]]; then
    echo "PondPilot desktop requires the pinned Blood UI 0.0.23 source ($revision)." >&2
    exit 1
fi
pkg-config --print-errors --exists wayland-protocols wayland-client xcb xkbcommon xcb-imdkit "atk >= 2.46" atk-bridge-2.0 gio-2.0 pango
stage=$(mktemp -d "${TMPDIR:?Set TMPDIR to a disk-backed location}/pond-desktop.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT

manifest=pkg/ui/package.blood
out=pkg/ui/pond
base=$manifest
if [[ -f $out/manifest.orig ]]; then base=$out/manifest.orig; fi
echo "11909de8ba39a7bd09509fad43313c8a4202e412b213f3eaeb5c573742e92103  $base" | sha256sum --check --status - || {
    echo 'Unexpected Blood UI manifest. Verify the pinned package before running desktop setup.' >&2
    exit 1
}
cp "$base" "$stage/manifest.orig"
cp pkg/ui/linux/{shell_linux.c,shell_linux.h,wayland_linux.c,x11_linux.c,text_linux.c,wgpu_linux.c} "$stage/"
patch --batch --silent --fuzz=0 -d "$stage" -p1 < desktop/blood-0.0.23.patch
# Blood hashes .inc files as native header dependencies in the shell's unity build.
for backend in wayland x11; do mv "$stage/${backend}_linux.c" "$stage/${backend}_linux.inc"; done
cp desktop/*.{h,c,inc} "$stage/"

protocols=$(pkg-config --variable=pkgdatadir wayland-protocols)/unstable
mkdir "$stage/third_party"
xml=$protocols/text-input/text-input-unstable-v3.xml
wayland-scanner client-header "$xml" "$stage/third_party/text-input-unstable-v3-client-protocol.h"
wayland-scanner private-code "$xml" "$stage/third_party/text-input-unstable-v3-protocol.c"
xml=$protocols/xdg-foreign/xdg-foreign-unstable-v2.xml
wayland-scanner client-header "$xml" "$stage/third_party/xdg-foreign-unstable-v2-client-protocol.h"
wayland-scanner private-code "$xml" "$stage/third_party/xdg-foreign-unstable-v2-protocol.inc"
xml=${protocols%/unstable}/staging/xdg-activation/xdg-activation-v1.xml
wayland-scanner client-header "$xml" "$stage/third_party/xdg-activation-v1-client-protocol.h"
wayland-scanner private-code "$xml" "$stage/third_party/xdg-activation-v1-protocol.inc"

# Keep the distro-specific GLib include path out of the checked-in app manifest.
flags='"-DUI_LINUX_HAS_ATSPI=1", "-DUI_LINUX_A11Y_ENABLED=1", '
includes=$(pkg-config --cflags-only-I atk atk-bridge-2.0 xcb-imdkit gio-2.0 pango)
for flag in $includes; do
    [[ $flag =~ ^-I/[a-zA-Z0-9/_.+-]+$ ]] || { echo "Unsupported desktop include $flag" >&2; exit 1; }
    flags+="\"$flag\", "
done
sed -e 's|"linux/shell_linux.c"|"pond/shell_linux.c", "pond/drop.c", "pond/system.c", "pond/picker.c"|' \
    -e 's|"linux/a11y_linux.c"|"pond/access.c"|' \
    -e 's|"linux/text_linux.c"|"pond/text_linux.c"|' \
    -e 's|"linux/wgpu_linux.c"|"pond/wgpu_linux.c"|' \
    -e 's|include_dirs: \["linux",|include_dirs: ["pond", "linux",|' \
    -e "s|\"-I/usr/include/freetype2\"|$flags\"-I/usr/include/freetype2\"|" \
    -e 's|"optional=dbus-1",|"optional=dbus-1", "glib-2.0", "xcb-imdkit", "atk-1.0", "atk-bridge-2.0", "gobject-2.0", "gio-2.0", "pango-1.0",|' \
    "$stage/manifest.orig" > "$stage/package.blood"

# Accept a fresh extract, the current output, or an older generated manifest.
# Only the current output can safely be recovered from an interrupted install
# that did not finish copying manifest.applied.
if ! cmp -s "$base" "$manifest" && ! cmp -s "$stage/package.blood" "$manifest" &&
        ! cmp -s "$out/manifest.applied" "$manifest"; then
    echo 'The generated Blood UI manifest was edited. Preserve or revert those edits before running desktop setup.' >&2
    exit 1
fi

# Publish the link description only after all sources have been prepared.
mkdir -p "$out/third_party"
for file in "$stage"/{*.h,*.inc,*.c,manifest.orig,third_party/*}; do
    target=$out/${file#"$stage/"}
    if ! cmp -s "$file" "$target"; then cp "$file" "$target"; fi
done
if ! cmp -s "$stage/package.blood" "$manifest"; then cp "$stage/package.blood" "$manifest"; fi
if ! cmp -s "$manifest" "$out/manifest.applied"; then cp "$manifest" "$out/manifest.applied"; fi
