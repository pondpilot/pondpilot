#!/usr/bin/env bash
# The controlled peer uses no activatable services. The UI sessions get
# private buses, homes and displays, with only the GTK file portal enabled.
set -euo pipefail
cd "$(dirname "$0")/.."
root=$PWD
work=$(mktemp -d "${TMPDIR:?Set TMPDIR to a disk-backed directory}/pp.XXXXXX")
cleanup() {
    # The activated document portal unmounts its private FUSE directory
    # asynchronously after dbus-run-session has stopped the bus.
    # During disconnect even mountpoint can say it is already gone.
    # Never descend into a mount, and report persistent cleanup errors.
    for _ in {1..40}; do
        if rm -rf --one-file-system "$work" 2>/dev/null; then return; fi
        sleep 0.05
    done
    rm -rf --one-file-system "$work"
}
trap cleanup EXIT
ulimit -c 0

flags=(-std=c23 -Wall -Wextra -Wshadow -Werror -Idesktop)
read -r -a gio <<<"$(pkg-config --cflags --libs gio-2.0)"
clang "${flags[@]}" tests/picker.c desktop/picker.c desktop/system.c "${gio[@]}" \
    -fsanitize=address,undefined -fno-sanitize-recover=all -o "$work/client"

session() {
    local mode=$1 dir=$work/$1
    shift
    mkdir -m 700 "$dir" "$dir/home" "$dir/run" "$dir/services"
    if [[ $mode == x11 || $mode == wayland ]]; then
        local service
        for service in portal.Desktop portal.Documents impl.portal.PermissionStore impl.portal.desktop.gtk; do
            local file=/usr/share/dbus-1/services/org.freedesktop.$service.service
            [[ -f $file ]] || { echo "Missing file picker test dependency $file" >&2; exit 1; }
            ln -s "$file" "$dir/services/"
        done
    fi
    cat >"$dir/bus.conf" <<EOF
<busconfig>
 <type>session</type>
 <listen>unix:path=$dir/run/bus</listen>
 <auth>EXTERNAL</auth>
 <servicedir>$dir/services</servicedir>
 <policy context="default">
  <allow send_destination="*" eavesdrop="true"/>
  <allow eavesdrop="true"/>
  <allow own="*"/>
 </policy>
</busconfig>
EOF
    local -a extra=()
    if [[ -n ${VK_DRIVER_FILES:-} ]]; then extra+=("VK_DRIVER_FILES=$VK_DRIVER_FILES"); fi
    if [[ $mode == peer ]]; then extra+=(G_DEBUG=fatal-criticals); fi
    if [[ $mode == manual ]]; then mode=x11; fi
    if ! (cd "$dir" && exec env -i PATH="$PATH" LANG=C.UTF-8 HOME="$dir/home" XDG_RUNTIME_DIR="$dir/run" \
        TMPDIR="$TMPDIR" XDG_STATE_HOME="$dir/home/.local/state" XDG_SESSION_TYPE="$mode" GDK_BACKEND="$mode" \
        GIO_USE_VFS=local GSETTINGS_BACKEND=keyfile NO_AT_BRIDGE=1 POND_DUCKDB_EXTENSIONS="$root/.blood/extensions" \
        "${extra[@]}" timeout -k 5 60 dbus-run-session --config-file="$dir/bus.conf" -- "$@") 2>"$dir/session.log"; then
        tail -n 60 "$dir"/*.log >&2
        exit 1
    fi
}

session peer "$work/client"
if [[ $# == 0 ]]; then set -- manual x11 wayland; fi
for mode in "$@"; do
    case $mode in
        peer) continue ;;
        x11|manual) ;;
        wayland)
            read -r -a wayland <<<"$(pkg-config --cflags --libs wayland-client)"
            clang "${flags[@]}" tests/desktop-pointer.c "${wayland[@]}" -o "$work/pointer"
            ;;
        *) echo "Unknown picker test mode $mode" >&2; exit 2 ;;
    esac
    session "$mode" bash "$root/tests/picker-session.sh" "$mode" "$root"
done
