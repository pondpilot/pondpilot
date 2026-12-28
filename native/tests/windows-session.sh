#!/usr/bin/env bash
# Run only from tests/windows.sh, inside its disposable Wine prefix and Xvfb.
set -Eeuo pipefail
ulimit -c 0
: "${WORK:?}" "${WINEPREFIX:?}" "${PACKAGE:?}" "${PYTHON:?}" "${NATIVE:?}"
[[ $WINEPREFIX == "$WORK/prefix" && $HOME == "$WORK/home" && $DISPLAY == :* ]]
[[ $(wc -l < /proc/net/route) == 1 && ! -e /dev/dri ]]
export VKD3D_DEBUG=warn DXVK_LOG_LEVEL=warn DXVK_LOG_PATH=none
# Bound the CPU renderer's worker count for repeatable input and timing
# checks on machines with many logical CPUs.
export LP_NUM_THREADS=4
export GDK_BACKEND=x11 NO_AT_BRIDGE=1 GIO_USE_VFS=local
manager='' drag='' app='' server=''
cleanup() {
    local result=$?
    if (( result != 0 )); then
        xdotool search --onlyvisible --name '.+' getwindowname %@ >&2 || true
        tail -n 20 "$WORK"/*.log >&2 || true
    fi
    if [[ $server ]]; then kill "$server" 2>/dev/null || true; fi
    if [[ $drag ]]; then kill "$drag" 2>/dev/null || true; fi
    wineserver -k 2>/dev/null || true
    wineserver -w || true
    if [[ $manager ]]; then kill "$manager" 2>/dev/null || true; fi
}
trap cleanup EXIT
trap 'printf "Windows check failed in %s at line %s\n" "${BASH_SOURCE[0]}" "$LINENO" >&2' ERR
trap 'exit 124' TERM
[[ $(xdotool getdisplaygeometry) == '2400 1500' ]]
printf 'Windows test host %s on %s, %s CPUs, %s KiB RAM, lavapipe workers %s\n' \
    "$(wine --version)" "$(awk -F ': ' '/^model name/ {print $2; exit}' /proc/cpuinfo)" \
    "$(nproc)" "$(awk '/^MemTotal/ {print $2}' /proc/meminfo)" "$LP_NUM_THREADS"
# Route a real XIM composition through Wine's Win32 IME bridge. The test
# session owns the bus, input method and configuration in this private home.
mkdir -p "$HOME/.config/fcitx5/conf"
printf '[Hotkey/TriggerKeys]\n0=Control+Alt+space\n' >"$HOME/.config/fcitx5/config"
printf 'UseOnTheSpot=True\n' > "$HOME/.config/fcitx5/conf/xim.conf"
cat > "$HOME/.config/fcitx5/profile" <<'PROFILE'
[Groups/0]
Name=Default
Default Layout=us
DefaultIM=hangul

[Groups/0/Items/0]
Name=keyboard-us

[Groups/0/Items/1]
Name=hangul

[GroupOrder]
0=Default
PROFILE
export XMODIFIERS=@im=fcitx
fcitx5 -D --disable=all --enable=keyboard,dbus,hangul,xcb,xim >"$WORK/fcitx.log" 2>&1 &
gdbus wait --session --timeout 5 org.fcitx.Fcitx5
wineserver -p300
wineboot -u > "$WORK/boot.log" 2>&1
cp "$WORK"/{dxgi,d3d12,d3d12core}.dll "$WINEPREFIX/drive_c/windows/system32/"
openbox > "$WORK/openbox.log" 2>&1 &
manager=$!

cd "$WORK/fixtures"
checks=$WORK/checks
wine "$checks/duck_abi.exe"
wine "$checks/windows.exe" engine
# Enforce a per-process 4 MiB file limit. An oversized export must fail
# cleanly, without filling the host disk or affecting another process.
(trap '' XFSZ; ulimit -f 4096; wine "$checks/windows.exe" quota)
printf '%s' '<svg width="60" height="30" xmlns="http://www.w3.org/2000/svg"><rect width="60" height="30" fill="#123456"/></svg>' |
    wine "$PACKAGE/bin/resvg.exe" --zoom 2 - -c > chart.png
wine "$checks/windows.exe" desktop
# Blood's upstream UI Automation unit probe uses a mock accessibility tree.
wine "$checks/uia.exe"
POND_DUCKDB_CLI="$WORK/linux/duckdb" POND_DUCKDB_EXTENSIONS="$WORK/linux/extensions" \
    "$PYTHON" "$NATIVE/tests/windows-remote.py"

# Exercise registration against HKCU only in this private Wine prefix.
classes='HKCU\Software\Classes'
id=io.pondpilot.PondPilot
shortcut="$WINEPREFIX/drive_c/users/$USER/AppData/Roaming/Microsoft/Windows/Start Menu/Programs/PondPilot.lnk"
upgrade="$WORK/Métriques 2 🦆"
cp -r "$PACKAGE" "$upgrade"
printf 'corrupted' > "$upgrade/VERSION"
if wine "$upgrade/install.exe" --check > "$WORK/damaged.log" 2>&1; then
    echo 'Installer accepted corrupted VERSION' >&2
    exit 1
fi
grep -Fq 'VERSION' "$WORK/damaged.log"
cp "$PACKAGE/VERSION" "$upgrade/VERSION"
wine reg add "$classes\\.csv" /ve /d PreserveMe /f
wine "$PACKAGE/install.exe" --check
wine "$PACKAGE/install.exe" --install
for ext in parquet sql zip; do
    wine reg query "$classes\\.$ext\\OpenWithProgids" /v "$id" | grep -F "$id"
done
wine reg query "$classes\\$id\\shell\\open\\command" /ve | grep -F '\bin\pondpilot.exe" "%1"'
[[ -s $shortcut ]]
printf '%s\n' 'Verified checksums, shortcut and Open With registration'

window_named() {
    local i found pattern=$1
    shift
    for ((i=0; i<120; i++)); do
        if found=$(xdotool search --onlyvisible "$@" --name "$pattern"); then
            printf '%s\n' "${found%%$'\n'*}"
            return 0
        fi
        kill -0 "$app" || break
        sleep 0.25
    done
    echo "No window matching $pattern" >&2
    return 1
}

launch() {
    local program=$1 dpi=${dpi:-96}
    shift
    local command=("$program/bin/pondpilot.exe")
    if [[ $program == shell ]]; then command=("$checks/windows.exe" shell); fi
    wine "${command[@]}" "$@" >> "$WORK/pondpilot.log" 2>&1 &
    app=$!
    if [[ $program == shell ]]; then
        window=$(window_named '^PondPilot$')
    else
        # Wine can briefly expose the crashed window after wait returns.
        window=$(window_named '^PondPilot$' --all --pid "$app")
    fi
    sleep 0.7
    xdotool windowactivate --sync "$window"
    # Client geometry used by the chart and drag checks below.
    xdotool getwindowgeometry --shell "$window" | grep -Fx "WIDTH=$((1260 * dpi / 96))"
    xdotool getwindowgeometry --shell "$window" | grep -Fx "HEIGHT=$((820 * dpi / 96))"
    sleep 1
    # Restored versions may use a different pane width. Keep editor, graph
    # and form interactions relative to the saved layout in client points.
    pane_left=280
    if [[ -s $session ]]; then pane_left=$(jq -r '.sidebar // 280' "$session"); fi
    if (( pane_left == 0 )); then pane_left=56; fi
    pane_center=$(((1260 + pane_left) / 2))
}

key() { xdotool key --clearmodifiers "$1"; }
type_text() { xdotool type --delay 28 --clearmodifiers "$1"; }
click() { xdotool mousemove --sync --window "$window" "$1" "$2" click 1; }
click_button() {
    local point x y
    printf 'Locating %s through Windows UI Automation\n' "$1"
    point=$(timeout -k 5 45 wine "$checks/uia-client.exe" "$1")
    read -r x y <<< "${point//$'\r'/}"
    click "$x" "$y"
}
choose() {
    local dialog
    dialog=$(window_named "$1")
    sleep 0.4
    xdotool windowactivate --sync "$dialog"
    key ctrl+a
    type_text "$(winepath -w "$2")"
    key Return
    sleep 1.5
}
query() {
    key ctrl+t
    sleep 0.7
    type_text "$1"
    key ctrl+Return
    sleep 2
}
state="$WINEPREFIX/drive_c/users/$USER/AppData/Local/pondpilot"
session="$state/workspace.json"
close_app() {
    key ctrl+q
    wait "$app"
    app=
    [[ -s $session && ! -e $state/workspace.owner ]]
}

if [[ -n ${PREVIOUS:-} ]]; then
    wine "$PREVIOUS/install.exe" --install
    printf 'create table prior_data as select 29 as n; select n from prior_data' > prior.sql
    launch "$PREVIOUS" "$(winepath -w "$PWD/prior.sql")"
    key ctrl+Return
    sleep 2
    close_app
    jq -e 'any(.tabs[]; .cache.rows == [["29"]])' "$session" >/dev/null
    wine "$PACKAGE/install.exe" --install
    wine reg query "$classes\\$id" /v PreviousDirectory | grep -F "$(basename "$PREVIOUS")"
    launch "$PACKAGE"
    query 'select n + 13 from prior_data'
    close_app
    jq -e 'any(.tabs[]; .cache.rows == [["42"]])' "$session" >/dev/null
    wine "$PACKAGE/install.exe" --rollback
    wine reg query "$classes\\$id" /v Directory | grep -F "$(basename "$PREVIOUS")"
    launch "$PREVIOUS"
    query 'select n * 2 from prior_data'
    close_app
    jq -e 'any(.tabs[]; .cache.rows == [["42"]]) and any(.tabs[]; .cache.rows == [["58"]])' "$session" >/dev/null
    wine "$PACKAGE/install.exe" --install
    mv "$state" "$WORK/earlier"
    printf 'Upgrade from %s to %s and rollback preserved data and restored tabs\n' \
        "$(< "$PREVIOUS/VERSION")" "$(< "$PACKAGE/VERSION")"
fi

# shellcheck source=tests/windows-workflow.sh
source "$NATIVE/tests/windows-workflow.sh"

# A bitmap-only emoji font can register successfully and draw nothing.
# Inspect rendered comments for emoji and for UI symbols which a minimal
# system font set otherwise maps to the same missing-glyph rectangle.
printf "%s\n" "-- 🦆" "-- 🎶" "-- 🍇" "SELECT '🦆🎶🍇é' AS glyphs" \
    "-- ⌕" "-- ⌄" "-- ▦" "-- ◧" > glyphs.sql
sha256sum glyphs.sql > original-glyphs
launch "$PACKAGE" "$(winepath -w "$PWD/glyphs.sql")"
click "$((pane_left + 209))" 143
key ctrl+Home
xdotool key --clearmodifiers Down Down Down
sleep 0.7
magick import -display "$DISPLAY" -window "$window" "$WORK/editor.png"
for y in 129 151 173 217 239 261 283; do
    read -r colors signature < <(magick "$WORK/editor.png" -crop "40x22+$((pane_left + 78))+$y" \
        +repage -format '%k %#\n' info:)
    (( colors > 4 )) || { echo "Missing glyph ink at y=$y" >&2; exit 1; }
    printf '%s\n' "$signature"
done > "$WORK/glyph-signatures"
[[ $(sort -u "$WORK/glyph-signatures" | wc -l) == 7 ]]
# Hit the boundary between the notes and grapes in the fourth line.
click "$((pane_left + 156))" 207
key BackSpace
key ctrl+Return
wait_for_snapshot '.tabs[.active].cache.rows == [["🦆🍇e\u0301"]]'
close_app
sha256sum -c --quiet original-glyphs
mv "$state" "$WORK/glyphs"
printf '%s\n' 'DirectWrite drew three distinct emoji and four symbols, pointer editing preserved neighboring graphemes'

# Shell launch, native file chooser, query, restart and durable result cache.
cp sales.csv 'März 🦆.csv'
cp sales.csv dragged.csv
sha256sum sales.csv 'März 🦆.csv' dragged.csv > originals
launch shell "$(winepath -w "$PWD/März 🦆.csv")"
key ctrl+f
choose '^Open$' "$PWD/sales.csv"
query 'select count(*) from sales'
close_app
jq -e 'any(.sources[]; .path | endswith("/März 🦆.csv")) and
    any(.sources[]; .path | endswith("/sales.csv")) and
    any(.tabs[]; .sql == "select count(*) from sales" and
        .cache.total == 1 and .cache.rows == [["36"]])' "$session" >/dev/null
printf '%s\n' 'Unicode shell launch, native file chooser and persisted 36-row count passed'

wine "$upgrade/install.exe" --install
if wine "$PACKAGE/install.exe" --uninstall > "$WORK/stale.log" 2>&1; then
    echo 'A stale package removed the active registration' >&2
    exit 1
fi
wine reg query "$classes\\$id" /v PreviousDirectory | grep -F "$(basename "$PACKAGE")"
# A shortcut can exist with a lossy ANSI target. Dispatch it through the
# Windows shell and confirm the window belongs to the relocated executable.
timeout -k 5 20 wine start "$(winepath -w "$shortcut")" >> "$WORK/pondpilot.log" 2>&1
window=$(timeout -k 5 30 xdotool search --sync --onlyvisible --name '^PondPilot$')
shortcut_pid=$(xdotool getwindowpid "$window")
grep -Fq "$upgrade/bin/pondpilot.exe" "/proc/$shortcut_pid/maps"
[[ -s $state/workspace.owner ]]
sleep 1
xdotool windowactivate --sync "$window"
key ctrl+q
for _ in {1..120}; do
    if [[ ! -e $state/workspace.owner && ! -e /proc/$shortcut_pid ]]; then break; fi
    sleep .1
done
[[ -s $session && ! -e $state/workspace.owner && ! -e /proc/$shortcut_pid ]]
printf '%s\n' 'Start menu shortcut opened the relocated app from a Unicode path'
launch "$upgrade"
query 'select region, sum(total_revenue) as revenue from sales group by region'
click_button chart
sleep 1.7
click_button copy-png
sleep 1.7
wine "$checks/windows.exe" png
click_button save-png
choose '^Save' "$PWD/saved.png"
wait_for_export saved.png
cmp captured.png saved.png
magick identify saved.png
# The two PNGs can be identical with no text if resvg finds no system
# fonts. Check the numbers left of the y ticks and each region below the
# x ticks in this three-bar, 2x export at the default window size.
read -r png_w png_h < <(magick identify -format '%w %h\n' saved.png)
third=$((png_w / 3))
baseline=$((png_h - 130))
for area in "160x$png_h+0+0" "${third}x130+0+$baseline" \
            "${third}x130+$third+$baseline" "${third}x130+$((2 * third))+$baseline"; do
    colors=$(magick saved.png -crop "$area" +repage -format '%k' info:)
    (( colors > 4 )) || { echo "Missing chart label ink in $area" >&2; exit 1; }
done
printf '%s\n' 'Rendered chart has numeric labels and all three region labels'
key Escape
sleep 0.6
click "$((pane_left + 200))" 142
key ctrl+a
key F1
sleep 0.7
type_text 'Copy with syntax highlighting'
sleep 0.5
key Return
sleep 1
wine "$checks/windows.exe" html
key ctrl+k
sleep 0.7
type_text 'Open sample data'
sleep 0.5
key Return
sleep 2

# Use a separate GTK process as the drag source and deliver real Xdnd input
# to Wine. The destination must actually import and persist the dropped file.
"$checks/drag" "$PWD/dragged.csv" > "$WORK/drag.log" 2>&1 &
drag=$!
source_window=$(window_named '^PondDragSource$')
sleep 0.4
xdotool windowmove "$source_window" 1040 40 windowactivate --sync "$source_window"
xdotool mousemove --sync 1150 160 mousedown 1 sleep .2 mousemove --sync 1050 160 \
    sleep .4 mousemove --sync 960 155 sleep .2 mousemove --sync 700 180 sleep .5 mouseup 1
sleep 2
grep -Fxq sent "$WORK/drag.log"
kill "$drag"
drag=
xdotool windowactivate --sync "$window"
close_app
jq -e 'any(.sources[]; .path | endswith("/dragged.csv")) and
    any(.sources[]; .path | endswith("/Métriques 2 🦆/share/pondpilot/sample-data/regional_sales_metrics_2024.csv")) and
    any(.tabs[]; .cache.rows == [["36"]]) and
    any(.tabs[]; (.cache.rows | sort) == [["North","799080"],["South","664680"],["West","719220"]])' \
    "$session" >/dev/null
sha256sum -c --quiet originals
printf '%s\n' 'Restored tabs, exact grouped results, identical chart PNGs and live file drop passed'

# A failed graphics factory must not be retried with the same unavailable
# device. Check both the native dialog and the application's orderly exit.
cp "$session" "$WORK/before-driver.json"
VK_DRIVER_FILES="$WORK/missing-icd.json" wine "$upgrade/bin/pondpilot.exe" > "$WORK/driver.log" 2>&1 &
app=$!
error=$(window_named '^PondPilot graphics unavailable$')
sleep 0.5
xdotool windowactivate --sync "$error"
key Return
status=0
wait "$app" || status=$?
app=
[[ $status == 2 && ! -e $state/workspace.owner ]]
grep -Fq 'could not initialize a Direct3D 12 device' "$WORK/driver.log"
cmp "$WORK/before-driver.json" "$session"
printf '%s\n' 'Missing renderer reported to the user, exit 2, workspace preserved'

(cd "$state" && sha256sum pondpilot.db workspace.json > "$WORK/preserved")
wine "$upgrade/install.exe" --rollback
wine reg query "$classes\\$id" /v Directory | grep -F "$(basename "$PACKAGE")"
(cd "$state" && sha256sum -c --quiet "$WORK/preserved")

# Exercise migration in a separate state directory inside the disposable
# prefix. Save the clean-install data as another preservation assertion.
mv "$state" "$WORK/clean"
mkdir "$state"
printf 'n\n4\n9\n' > units.csv
jq -n --arg a "Z:$PWD/sales.csv" --arg b "Z:$PWD/units.csv" \
    '{tabs:[{path:$a,sql:"SELECT count(*) FROM data"},{path:$b,sql:"SELECT sum(n) FROM data"}],active:1,light:true}' \
    > "$WORK/prototype.json"
cp "$WORK/prototype.json" "$session"
launch "$PACKAGE"
key ctrl+Return
sleep 2
close_app
cmp "$WORK/prototype.json" "$state/workspace.before-v1.json"
jq -e --slurpfile old "$WORK/prototype.json" '
    .version == 1 and .active == 1 and .light and
    ([.tabs[] | {sql, path}] == $old[0].tabs) and ([.tabs[].info.id] | unique | length == 2) and
    [.tabs[].info.binding] == ["sales","units"] and .tabs[1].cache.rows == [["13"]]' "$session" >/dev/null
mv "$session" "$session.reset"
printf 'prepare-app' > "$state/workspace.reset"
printf 'CREATE TABLE imported AS SELECT 10' > 'never execute.sql'
launch shell "$(winepath -w "$PWD/never execute.sql")"
query "select count(*) as ran from duckdb_tables() where table_name='imported'"
close_app
[[ ! -e $session.reset && ! -e $state/workspace.reset ]]
cmp "$WORK/prototype.json" "$state/workspace.before-v1.json"
jq -e 'any(.tabs[]; .sql == "CREATE TABLE imported AS SELECT 10" and .cache.rows == []) and
    any(.tabs[]; .cache.headers == ["ran"] and .cache.rows == [["0"]])' "$session" >/dev/null
printf '%s\n' 'Prototype migration, original bindings, reset recovery and import without SQL execution passed'
cd "$state"
sha256sum pondpilot.db workspace.json workspace.before-v1.json > "$WORK/migrated"
cd "$WORK/fixtures"
mv "$state" "$WORK/migrated-state"

# A zero-length database can be left by an interrupted first launch.
# A companion log must prevent reinitialization until it is resolved.
mkdir "$state"
: > "$state/pondpilot.db"
printf 'pending changes' > "$state/pondpilot.db.wal"
sha256sum "$state/pondpilot.db" "$state/pondpilot.db.wal" > empty-pair
printf 'CREATE TABLE rebuilt AS SELECT 21 AS n; SELECT n FROM rebuilt' > recover.sql
launch "$PACKAGE" "$(winepath -w "$PWD/recover.sql")"
close_app
sha256sum -c --quiet empty-pair
if compgen -G "$state/empty-*" >/dev/null; then echo "Unexpected empty database backup" >&2; exit 1; fi
mv "$state/pondpilot.db.wal" "$WORK/pending.wal"
launch "$PACKAGE"
key ctrl+Return
wait_for_snapshot '.tabs[.active].cache.rows == [["21"]]'
close_app
launch "$PACKAGE"
query 'select n * 2 from rebuilt'
wait_for_snapshot '.tabs[.active].cache.rows == [["42"]]'
close_app
backups=("$state"/empty-*/pondpilot.db)
[[ ${#backups[@]} == 1 && -f ${backups[0]} && ! -s ${backups[0]} && -s $state/pondpilot.db ]]
mv "$state" "$WORK/empty-recovery"
printf '%s\n' 'Empty database with a log preserved, empty file alone backed up once and rebuilt database reopened'

# Run the separate instrumented PE with the same isolated renderer. Keep its
# bounded DuckDB pool and synthetic workspace out of the installed UI checks.
"$PYTHON" -u "$NATIVE/tests/windows-performance.py"
mv "$state" "$WORK/pressure"

printf "SELECT 'x';" > ime.sql
launch "$PACKAGE" "$(winepath -w "$PWD/ime.sql")"
click "$((pane_left + 94))" 142
xdotool key --delay 80 End Left Left shift+Left
fcitx5-remote -s hangul
sleep 0.5
[[ $(fcitx5-remote -n) == hangul ]]
xdotool key --delay 250 r k space
sleep 0.5
fcitx5-remote -s keyboard-us
key ctrl+Return
sleep 2
close_app
jq -e 'any(.tabs[]; .cache.rows == [["가 "]])' "$session" >/dev/null
printf '%s\n' 'Hangul input replaced the SQL selection, committed and queried successfully'

# A long script ending in one decomposed grapheme. One Backspace must
# remove both code points, without changing the imported file on disk.
awk 'BEGIN {
    for (i = 0; i < 5000; ++i) printf "-- Line %d. Window and editor navigation\n", i
    printf "CREATE TABLE parent(id INT PRIMARY KEY); CREATE TABLE child(parent_id INT REFERENCES parent(id));\n"
    printf "SELECT 0 AS c0"
    for (i = 1; i < 1200; ++i) printf ",%d AS c%d", i, i
    printf " -- "
}' > expected.sql
cp expected.sql wide.sql
printf 'e\314\201' >> wide.sql
sha256sum wide.sql > original-script
launch "$PACKAGE" "$(winepath -w "$PWD/wide.sql")"
click "$((pane_left + 96))" 142
key ctrl+End
sleep 0.5
key BackSpace
sleep 0.7
key ctrl+Return
sleep 4
click "$((pane_left + 117))" 506
key ctrl+End
sleep 1
key ctrl+k
sleep 0.5
type_text 'Explore schema'
sleep 0.5
key Return
sleep 1.5
# At the default 125% zoom, drag the child table by (120, -48) world units.
xdotool mousemove --sync --window "$window" "$((pane_center - 119))" 324 mousedown 1 sleep .2 \
    mousemove --sync --window "$window" "$((pane_center - 53))" 300 sleep .3 \
    mousemove --sync --window "$window" "$((pane_center + 31))" 264 sleep .25 mouseup 1
sleep 1
check_diagram() {
    jq -e --rawfile expected expected.sql '
        any(.tabs[]; .sql == $expected and .cache.left > 1190 and
            .cache.headers == [range(1200) | "c\(.)"] and
            .cache.rows == [[range(1200) | tostring]]) and
        (.tabs[.active].info.schema_view | .zoom == 1.25 and
            .selected.table == "\"pondpilot\".\"main\".\"child\"" and
            .positions == [{table: .selected.table, x: 120, y: -48}])' "$session" >/dev/null
    sha256sum -c --quiet original-script
}
close_app
check_diagram
printf '%s\n' 'Long SQL edit, grapheme deletion, 1,200-column grid and schema drag passed'

# Apply 150% scaling in the disposable Wine registry and reload the graph.
wine reg add 'HKCU\Control Panel\Desktop' /v LogPixels /t REG_DWORD /d 144 /f
wineserver -k
wineserver -w
wineserver -p90
dpi=144
launch "$PACKAGE"
timeout -k 5 45 wine "$checks/uia-client.exe"
close_app
check_diagram

cd "$state"
sha256sum pondpilot.db workspace.json > "$WORK/diagram"
wine "$PACKAGE/install.exe" --uninstall
[[ ! -e $shortcut ]]
if wine reg query "$classes\\$id" /v Directory >/dev/null 2>&1 ||
   wine reg query "$classes\\.parquet\\OpenWithProgids" /v "$id" >/dev/null 2>&1; then
    echo 'Application registration still present after removal' >&2
    exit 1
fi
wine reg query "$classes\\.csv" /ve | grep -F PreserveMe
sha256sum -c --quiet "$WORK/diagram"
(cd "$WORK/migrated-state" && sha256sum -c --quiet "$WORK/migrated")
(cd "$WORK/clean" && sha256sum -c --quiet "$WORK/preserved")
printf '%s\n' 'Same-build relocation, rollback and removal preserved the workspace and existing CSV handler'
printf '%s\n' 'Windows x64 candidate passed isolated Wine checks. Real Windows qualification remains required.'
