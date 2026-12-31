#!/usr/bin/env bash
# Linux application-level editor checks. Run against the built executable
# or pass the path to a packaged executable as the first argument.
set -euo pipefail
cd "$(dirname "$0")/.."
app=$(realpath "${1:-./pondpilot}")
[[ -x $app ]] || { echo "Build the native app first" >&2; exit 1; }
for name in Xvfb xdotool xclip dbus-run-session fcitx5 fcitx5-remote gdbus node; do
    command -v "$name" >/dev/null || { echo "Missing $name" >&2; exit 1; }
done
work=$(mktemp -d "${TMPDIR:?}/pond-editor.XXXXXXXX")
trap 'rm -rf --one-file-system "$work"' EXIT
mkdir -m 700 "$work"/{home,run,state}
extra=()
if [[ -n ${VK_DRIVER_FILES:-} ]]; then extra+=("VK_DRIVER_FILES=$VK_DRIVER_FILES"); fi
if [[ -n ${LD_LIBRARY_PATH:-} ]]; then extra+=("LD_LIBRARY_PATH=$LD_LIBRARY_PATH"); fi
node_path=$(node -p 'process.execPath')
root=$PWD
cd "$work"
if ! env -i PATH="$PATH" HOME="$work/home" LANG=C.UTF-8 XDG_RUNTIME_DIR="$work/run" \
    XDG_STATE_HOME="$work/state" TMPDIR="$TMPDIR" XDG_SESSION_TYPE=x11 GDK_BACKEND=x11 \
    GSETTINGS_BACKEND=memory GIO_USE_VFS=local NO_AT_BRIDGE=1 XMODIFIERS=@im=fcitx \
    POND_DUCKDB_EXTENSIONS="$root/.blood/extensions" "${extra[@]}" timeout -k 5 85 \
    dbus-run-session -- bash "$root/tests/editor-session.sh" "$app" "$node_path" 2>session.log; then
    tail -n 48 ./*.log >&2
    exit 1
fi
