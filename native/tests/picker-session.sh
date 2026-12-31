#!/usr/bin/env bash
# Invoked by picker.sh with a fresh private bus and no inherited display.
set -euo pipefail
test_case=$1
mode=$1
if [[ $mode == manual ]]; then mode=x11; fi
root=$2
[[ $DBUS_SESSION_BUS_ADDRESS == "unix:path=$PWD/run/bus"* && $GSETTINGS_BACKEND == keyfile ]]
[[ $HOME == "$PWD/home" && $XDG_RUNTIME_DIR == "$PWD/run" && -z ${DISPLAY:-} && -z ${WAYLAND_DISPLAY:-} ]]
ulimit -c 0
cleanup() {
    local pid
    for pid in $(jobs -pr); do kill "$pid" 2>/dev/null || :; done
    wait || :
}
trap cleanup EXIT
if [[ $mode == x11 ]]; then
    Xvfb -screen 0 1600x1100x24 -displayfd 3 -nolisten tcp -noreset 3>display >xvfb.log 2>&1 &
    for _ in {1..150}; do [[ ! -s display ]] || break; sleep 0.05; done
    [[ -s display ]]
    DISPLAY=":$(<display)"
    export DISPLAY MESA_VK_WSI_DEBUG=sw
    dbus-update-activation-environment DISPLAY
else
    printf 'xwayland disable\noutput * resolution 1600x1100\nseat seat0 fallback true\ndefault_border none\n' >sway.conf
    WLR_BACKENDS=headless WLR_RENDERER=pixman WLR_HEADLESS_OUTPUTS=1 WLR_LIBINPUT_NO_DEVICES=1 \
        sway -c "$PWD/sway.conf" >sway.log 2>&1 &
    for _ in {1..150}; do
        way=("$XDG_RUNTIME_DIR"/wayland-?)
        sock=("$XDG_RUNTIME_DIR"/sway-ipc.*.sock)
        [[ ! -S ${way[0]} || ! -S ${sock[0]} ]] || break
        sleep 0.05
    done
    [[ -S ${way[0]} && -S ${sock[0]} ]]
    export SWAYSOCK="${sock[0]}" WAYLAND_DISPLAY="${way[0]##*/}"
    dbus-update-activation-environment WAYLAND_DISPLAY
    wtype -s 65000 -k Shift_L >keys.log 2>&1 &
    mkfifo pointer
    exec 7<>pointer
    "$PWD/../pointer" "$XDG_RUNTIME_DIR/$WAYLAND_DISPLAY" <&7 >pointer.log 2>&1 &
    for _ in {1..120}; do grep -Fq ready pointer.log && break; sleep 0.05; done
    grep -Fq ready pointer.log
fi

focus() {
    local title=$1 id
    for _ in {1..120}; do
        if [[ $mode == x11 ]]; then
            id=$(xdotool search --onlyvisible --name "^$title$" 2>/dev/null | head -1 || :)
            if [[ -n $id ]]; then xdotool windowfocus "$id"; sleep 0.2; return; fi
        else
            id=$(swaymsg -t get_tree -r | jq -r --arg title "$title" '.. | objects | select(.name == $title and .visible) | .id' | head -1)
            if [[ -n $id ]]; then swaymsg -q "[con_id=$id] focus"; sleep 0.2; return; fi
        fi
        sleep 0.05
    done
    echo "Missing $title" >&2
    return 1
}
key() {
    if [[ $mode == x11 ]]; then xdotool key --clearmodifiers "$1"
    elif [[ $1 == ctrl+* ]]; then wtype -s 150 -M ctrl -k "${1#ctrl+}" -m ctrl -s 150
    else wtype -s 150 -k "$1" -s 150; fi
    sleep 0.15
}
type_text() {
    if [[ $mode == x11 ]]; then xdotool type --delay 15 -- "$1"
    else wtype -s 150 -d 15 "$1" -s 150; fi
    sleep 0.25
}
wayland_button() {
    local x y
    read -r x y < <(swaymsg -r -t get_tree | jq -r --arg action "$1" '
      .. | objects | select(.focused and .rect) | .rect |
       "\(.x + (if $action == "cancel" then 48 else .width - 48 end)) \(.y+24)"')
    swaymsg -q "seat seat0 cursor set $x $y"
    sleep 0.1
    swaymsg -q 'seat seat0 cursor press button1'
    sleep 0.1
    swaymsg -q 'seat seat0 cursor release button1'
    sleep 0.25
}
state=$XDG_STATE_HOME/pondpilot/workspace.json
await_state() {
    for _ in {1..120}; do
        if [[ -s $state ]] && jq -e "$@" "$state" >/dev/null; then return; fi
        sleep 0.05
    done
    echo "Workspace did not match $*" >&2
    return 1
}
await_script() {
    await_state --arg sql "$1" ".tabs[.active].sql == \$sql and .tabs[.active].cache.rows == []"
}

mkdir -p "$HOME/.config/xdg-desktop-portal"
# Start each GTK chooser on the disposable working directory, with the
# location entry visible. The keyfile is private to this isolated session.
gsettings set org.gtk.Settings.FileChooser startup-mode cwd
gsettings set org.gtk.Settings.FileChooser location-mode filename-entry
printf '[preferred]\ndefault=none\norg.freedesktop.impl.portal.FileChooser=gtk\n' >"$HOME/.config/xdg-desktop-portal/portals.conf"
printf 'SELECT 5 AS initial' >initial.sql
printf 'SELECT 723 AS chosen' >"test query.sql"
dbus-monitor --session "interface='org.freedesktop.portal.FileChooser'" "interface='org.freedesktop.portal.Request'" >portal.log 2>&1 &
app=("$root/pondpilot" "$PWD/initial.sql")
# Also exercise discovery via the private XDG_RUNTIME_DIR/bus socket.
if [[ $test_case == x11 ]]; then app=(env -u DBUS_SESSION_BUS_ADDRESS "${app[@]}"); fi
G_DEBUG=fatal-criticals "${app[@]}" >app.log 2>&1 & pid=$!
focus PondPilot
await_script "$(<initial.sql)"
import_sql() {
    # The focused editor owns Ctrl+I. Import through the command palette
    # without moving focus off the draft before the chooser opens.
    key ctrl+k
    type_text 'import queries'
    key Return
}
export_sql() {
    key ctrl+k
    type_text 'export sql query'
    key Return
}
wait_file() {
    for _ in {1..120}; do [[ ! -s $1 ]] || return 0; sleep 0.05; done
    echo "Expected the app to save $1" >&2
    return 1
}

if [[ $test_case == manual ]]; then
    # No activatable FileChooser on this session bus. Use the focused
    # fallback fields without clicks, including an overwrite cancellation.
    import_sql
    sleep 0.55
    type_text "$PWD/test query.sql"
    key Return
    await_script "$(<"test query.sql")"
    printf 'unchanged' >existing.sql
    export_sql
    sleep 0.55
    key ctrl+a
    type_text "$PWD/existing.sql"
    key Return
    key Escape
    [[ $(<existing.sql) == unchanged ]]
    export_sql
    sleep 0.55
    key ctrl+a
    type_text "$PWD/exported.sql"
    key Return
    wait_file exported.sql
    cmp "test query.sql" exported.sql
    key ctrl+q
    wait "$pid"
    echo "Manual open, save and overwrite cancellation passed with no portal"
    exit 0
fi

import_sql
focus 'Import queries'
if [[ $mode == wayland ]]; then wayland_button cancel; else key Escape; fi
focus PondPilot
sleep 0.4
await_script "$(<initial.sql)"
import_sql
focus 'Import queries'
key ctrl+a
type_text "$PWD/test query.sql"
if [[ $mode == wayland ]]; then wayland_button accept; else key Return; fi
await_script "$(<"test query.sql")"
focus PondPilot
export_sql
focus 'Save file'
# GTK selects only the suggested stem and remembers the last open folder.
type_text 'exported'
if [[ $mode == wayland ]]; then wayland_button accept; else key Return; fi
wait_file exported.sql
cmp "test query.sql" exported.sql
focus PondPilot
if [[ $mode == x11 ]]; then
    printf 'unchanged' >existing.sql
    export_sql
    focus 'Save file'
    type_text 'existing'
    key Return
    # GTK opens a separate, untitled modal for overwrite confirmation.
    save=$(xdotool search --onlyvisible --name '^Save file$' | head -1)
    for _ in {1..100}; do
        modal=$(xdotool search --onlyvisible --class '^Xdg-desktop-portal-gtk$' | grep -vx "$save" | head -1 || :)
        if [[ -n $modal ]]; then break; fi
        sleep 0.05
    done
    [[ -n $modal ]]
    xprop -id "$modal" WM_TRANSIENT_FOR | grep -Fq "# $(printf '0x%x' "$save")"
    xdotool windowfocus "$modal"
    key Escape
    focus 'Save file'
    key Escape
    focus PondPilot
    sleep 0.35
    [[ $(<existing.sql) == unchanged ]]
fi
key ctrl+Return
await_state '.tabs[.active].cache.rows == [["723"]]'
key ctrl+k
type_text 'quick export csv'
key Return
focus 'Save file'
type_text 'result'
if [[ $mode == wayland ]]; then wayland_button accept; else key Return; fi
wait_file result.csv
printf 'chosen\n723' | cmp - result.csv
focus PondPilot
# Reopen the real export through the data-file filter and verify the
# parsed preview in a file tab, distinct from the original SQL result.
key ctrl+k
type_text 'add files'
key Return
focus 'Add data files'
key ctrl+l
key ctrl+a
type_text "$PWD/result.csv"
if [[ $mode == wayland ]]; then wayland_button accept; else key Return; fi
await_state --arg path "$PWD/result.csv" \
    ".tabs[.active] | .info.kind == \"file\" and .path == \$path and .cache.rows == [[\"723\"]]"
focus PondPilot
if [[ $mode == x11 ]]; then
    mkdir inputs
    printf 'items\n91\n' >inputs/other.csv
    key ctrl+alt+f
    focus 'Add folder'
    key ctrl+l
    key ctrl+a
    type_text "$PWD/inputs"
    key Return
    await_state --arg path "$PWD/inputs/other.csv" "any(.sources[]; .path == \$path)"
    focus PondPilot
    echo "X11 folder import and native overwrite cancellation passed"
fi
key ctrl+q
wait "$pid"
saves=2
opens=3
if [[ $mode == x11 ]]; then saves=3; opens=4; fi
[[ $(grep -Fc "string \"$mode:" portal.log) == $((saves + opens)) ]]
[[ $(grep -Fc 'member=OpenFile' portal.log) == "$opens" ]]
[[ $(grep -Fc 'member=SaveFile' portal.log) == "$saves" ]]
grep -Eq 'variant +string "test query.sql"' portal.log
grep -Eq 'variant +string "test query.csv"' portal.log
echo "$mode real portal open, cancel, SQL and CSV save, CSV preview and parent window passed"
