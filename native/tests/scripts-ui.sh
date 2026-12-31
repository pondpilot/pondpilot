#!/usr/bin/env bash
# Linux X11 integration checks. Use only the disposable workspace and display
# below, especially when interrupting the process during its save debounce.
set -euo pipefail
ulimit -c 0
cd "$(dirname "$0")/.."
app=$(realpath "${1:-./pondpilot}")
[[ -x $app ]] || { echo 'Build the native app first' >&2; exit 1; }
for name in node xclip xdotool Xvfb timeout; do
    command -v "$name" >/dev/null || { echo "Missing $name" >&2; exit 1; }
done
root=$PWD
node_path=$(node -p 'process.execPath')
work=$(mktemp -d "${TMPDIR:?}/pond-script-ui.XXXXXXXX")
cleanup() {
    local pid
    for pid in $(jobs -pr); do kill "$pid" 2>/dev/null || :; done
    wait || :
    if (( $1 )); then tail -n 30 "$work"/*.log >&2 || :; fi
    rm -rf --one-file-system "$work"
}
trap 'cleanup "$?"' EXIT
cd "$work"
mkdir -m 700 home run state
extra=()
if [[ -n ${VK_DRIVER_FILES:-} ]]; then extra+=("VK_DRIVER_FILES=$VK_DRIVER_FILES"); fi
if [[ -n ${LD_LIBRARY_PATH:-} ]]; then extra+=("LD_LIBRARY_PATH=$LD_LIBRARY_PATH"); fi
unset DISPLAY WAYLAND_DISPLAY DBUS_SESSION_BUS_ADDRESS
Xvfb -displayfd 3 -screen 0 1440x900x24 -nolisten tcp -noreset 3>display >xvfb.log 2>&1 &
for _ in {1..100}; do [[ -s display ]] && break; sleep .05; done
[[ -s display ]]
DISPLAY=":$(<display)"
export DISPLAY
width=1120
start_app() {
    env -i PATH="$PATH" HOME="$work/home" LANG=C.UTF-8 XDG_RUNTIME_DIR="$work/run" \
        XDG_STATE_HOME="$work/state" XDG_SESSION_TYPE=x11 GDK_BACKEND=x11 DISPLAY="$DISPLAY" \
        GSETTINGS_BACKEND=memory GIO_USE_VFS=local NO_AT_BRIDGE=1 MESA_VK_WSI_DEBUG=sw \
        POND_DUCKDB_EXTENSIONS="$root/.blood/extensions" TMPDIR="$TMPDIR" "${extra[@]}" \
        "$app" "$@" >>app.log 2>&1 & host=$!
    wid=$(timeout 15 xdotool search --sync --onlyvisible --name '^PondPilot$' | head -1)
    [[ -n $wid ]]
    xdotool windowfocus "$wid" windowsize "$wid" "$width" 680
    sleep .75
}
click() { xdotool mousemove --window "$wid" "$1" "$2" click 1; sleep .18; }
# The history toolbar follows the right edge. Confirmation dialogs are
# centered on the window, independently of the explorer width.
toolbar_click() { click "$((width - $1))" "$2"; }
dialog_click() { click "$((width / 2 + $1))" "$2"; }
paste() {
    printf %s "$1" | xclip -selection clipboard
    xdotool key ctrl+a ctrl+v
}
check_saved() {
    "$node_path" - "$1" <<'NODE'
const fs = require('node:fs');
const file = 'state/pondpilot/workspace.json';
const step = process.argv[2];
const deadline = Date.now() + 10000;
function check() {
  let current;
  if (fs.existsSync(file)) {
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    current = state.tabs[state.active];
    const versions = current.info.versions;
    const saved = versions[0];
    const baseline = "SELECT '鴨' AS bird;\n";
    const name = 'Before changes';
    const restored = current.sql === baseline && saved?.name === name &&
        versions.at(-1)?.content === baseline && versions.at(-1)?.kind === 'restored';
    const results = current.cache.rows[0]?.[0];
    switch (step) {
      case 'saved':
        if (current.sql === baseline && versions.length === 1 && saved.kind === 'manual') return;
        break;
      case 'named':
        if (saved?.name === name && saved.description === 'Checked layout' &&
            saved.kind === 'named' && versions.length === 1) return;
        break;
      case 'run':
        if (versions.length === 2 && versions[1].kind === 'run' && results === '42') return;
        break;
      case 'typed':
        if (current.sql === 'SELECT 1776;' && versions.length === 1 && saved.kind === 'run' &&
            saved.content === current.sql && results === '1776') return;
        break;
      case 'closed':
        if (current.info.name === 'other' && state.closed.length === 1 &&
            state.closed[0].info.versions[0]?.name === name && state.closed[0].sql === 'SELECT 42;') return;
        break;
      case 'reopened':
        if (current.info.name === 'query' && current.sql === 'SELECT 42;' &&
            versions.length === 2 && saved?.name === name) return;
        break;
      case 'restored':
        if (restored && versions.length === 3 && results === '42') return;
        break;
      case 'shared':
        if (current.sql === baseline && current.info.name === 'query_1' &&
            current.cache.rows.length === 0 && versions.length === 0) return;
        break;
      case 'cleared':
        if (current.info.name === 'query' && current.sql === baseline && versions.length === 0) return;
        break;
      default: throw new Error(step);
    }
  }
  if (Date.now() > deadline) throw new Error(step + ': ' + JSON.stringify(current));
  setTimeout(check, 60);
}
check();
NODE
}

printf 'SELECT 99;\n' >other.sql
printf "SELECT '鴨' AS bird;\r\n" >query.sql
start_app "$work/other.sql" "$work/query.sql"
click 420 143
xdotool key ctrl+s
check_saved saved
sidebar=$("$node_path" -p "require('./state/pondpilot/workspace.json').sidebar")
toolbar_click 66 113
toolbar_click 262 162
xdotool key Return
sleep .1
xdotool type --delay 18 'Before changes'
xdotool key Tab
xdotool type --delay 18 'Checked layout'
xdotool key Return
check_saved named
xdotool key Escape
sleep .2
click 420 143
paste 'SELECT 42;'
xdotool key ctrl+Return
check_saved run
echo 'Manual, named and run versions passed'

toolbar_click 66 113
toolbar_click 134 119
click "$((sidebar + 49))" 235
xdotool key ctrl+w
check_saved closed
xdotool key ctrl+shift+t
check_saved reopened
sleep .15
toolbar_click 66 113
click "$((sidebar + 49))" 235
toolbar_click 35 162
dialog_click 253 200
check_saved restored
xdotool key ctrl+s
check_saved restored
echo 'Close during comparison, reopen and restore without replay passed'

toolbar_click 166 114
dialog_click 252 305
link=$(timeout 3 xclip -selection clipboard -out)
[[ $link == https://app.pondpilot.io/shared-script/* ]]
xdotool key ctrl+k
sleep .25
xdotool type --delay 25 shared
xdotool key Return
sleep .25
xdotool key Return
check_saved shared
xdotool key ctrl+w
check_saved restored
echo 'Actual clipboard and Spotlight import preserved query data without running it'

# Read the committed snapshot first. Kill only our own process before its
# next 300 ms save. A successful recovery must still expose the last snapshot.
click 420 143
xdotool key ctrl+a
xdotool type --delay 4 'SELECT 777;'
xdotool key ctrl+a ctrl+c
sleep .11
[[ $(timeout 2 xclip -selection clipboard -out) == 'SELECT 777;' ]]
kill -KILL "$host"
wait "$host" 2>/dev/null || [[ $? == 137 ]]
check_saved restored
start_app
check_saved restored
click 420 143
xdotool key ctrl+a ctrl+c
sleep .11
[[ $(timeout 2 xclip -selection clipboard -out) == "SELECT '鴨' AS bird;" ]]
toolbar_click 66 113
toolbar_click 68 119
dialog_click 253 200
check_saved cleared
xdotool key ctrl+t
sleep .35
xdotool type --delay 3 'SELECT 1776;'
xdotool key ctrl+Return
check_saved typed
xdotool key ctrl+w
check_saved cleared
echo 'Typing followed immediately by Run used the latest SQL'
xdotool key ctrl+q
wait "$host"
check_saved cleared
[[ $(cat query.sql) == $'SELECT \'鴨\' AS bird;\r' ]]
echo 'Interrupted autosave, restart, history clearing and unchanged source passed'
