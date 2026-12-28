#!/usr/bin/env bash
# Launched under a private D-Bus and X server by editor-ui.sh.
set -euo pipefail
ulimit -c 0
app=$1
node=$2
[[ $HOME == "$PWD/home" && $XDG_STATE_HOME == "$PWD/state" && $XDG_RUNTIME_DIR == "$PWD/run" ]]
[[ -z ${DISPLAY:-} && -z ${WAYLAND_DISPLAY:-} ]]
cleanup() {
    local pid
    for pid in $(jobs -pr); do kill "$pid" 2>/dev/null || :; done
    wait || :
}
trap cleanup EXIT
Xvfb -screen 0 1440x900x24 -displayfd 3 -nolisten tcp -noreset 3>display >xvfb.log 2>&1 &
for _ in {1..100}; do [[ -s display ]] && break; sleep .05; done
[[ -s display ]]
DISPLAY=":$(<display)"
export DISPLAY MESA_VK_WSI_DEBUG=sw
mkdir -p "$HOME/.config/fcitx5/conf"
# Keep both completion shortcuts available. Activate Hangul through D-Bus.
printf '[Hotkey/TriggerKeys]\n0=Control+Alt+F12\n' >"$HOME/.config/fcitx5/config"
echo 'UseOnTheSpot=True' >"$HOME/.config/fcitx5/conf/xim.conf"
cat >"$HOME/.config/fcitx5/profile" <<'PROFILE'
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
fcitx5 -D --disable=all --enable=keyboard,dbus,hangul,xcb,xim >fcitx.log 2>&1 &
gdbus wait --session --timeout 5 org.fcitx.Fcitx5

printf 'SELECT 10;\nSELECT 41 + 1 AS answer;\nSELECT 777;\n' > editor.sql
"$app" "$PWD/editor.sql" >app.log 2>&1 & host=$!
wid=$(timeout 15 xdotool search --sync --onlyvisible --name '^PondPilot$' | head -1)
[[ -n $wid ]]
xdotool windowfocus "$wid" mousemove --window "$wid" 420 142
sleep 0.7
xdotool click 1

check_saved() {
    # The application persists a bounded preview of real result rows. Checking
    # this independently catches both an incorrect run mode and a stale cache.
    "$node" - "$1" "${2:-result}" <<'NODE'
const fs = require('node:fs');
const file = process.env.XDG_STATE_HOME + '/pondpilot/workspace.json';
const expected = process.argv[2];
const field = process.argv[3];
const limit = Date.now() + 10000;
let actual;
function check() {
    if (fs.existsSync(file)) {
        const state = JSON.parse(fs.readFileSync(file, 'utf8'));
        const current = state.tabs[state.active];
        actual = field === 'lines' ? String(state.prefs.lines) :
            field === 'selection' ? current.info.anchor + ',' + current.info.caret :
            field === 'sql' ? current.sql : current.cache.rows[0]?.[0];
        if (actual === expected) return;
    }
    if (Date.now() > limit) throw Error('Expected ' + field + ' ' + expected + ', got ' + actual);
    setTimeout(check, 75);
}
check();
NODE
}

replace_sql() {
    printf %s "$1" | xclip -selection clipboard
    xdotool key ctrl+a ctrl+v
}
check_text() {
    xdotool key --delay 40 ctrl+a ctrl+c
    check_clipboard "$1"
}
check_line() {
    # Copy without a selection acknowledges focus returning from a picker
    # and verifies the destination without moving the insertion point.
    check_clipboard "$1" line
}
check_clipboard() {
    # X11 delivers ownership changes asynchronously. A fixed delay can
    # return the fixture pasted by replace_sql while Ctrl+C is still queued.
    local text='' limit=$((SECONDS + 5))
    while ((SECONDS < limit)); do
        # An IME may still be leaving the field when the first copy arrives.
        # Re-reading the same line is safe since it leaves the caret alone.
        if [[ ${2:-} == line ]]; then xdotool key --delay 40 ctrl+c; fi
        sleep .08
        text=$(timeout 1 xclip -selection clipboard -out) || continue
        if [[ $text == "$1" ]]; then return 0; fi
    done
    printf 'Expected editor %q, got %q\n' "$1" "$text" >&2
    return 1
}

xdotool key ctrl+Home Down ctrl+shift+Return
check_saved 42
sidebar=$("$node" -p "require(process.env.XDG_STATE_HOME + '/pondpilot/workspace.json').sidebar")
# Drag from the left edge of the SQL text across the first statement.
xdotool mousemove --window "$wid" "$((sidebar + 55))" 142 mousedown 1 \
    mousemove --window "$wid" "$((sidebar + 196))" 142 mouseup 1
xdotool key ctrl+shift+Return
check_saved 10
xdotool key ctrl+Return
check_saved 777
echo "Run selection, current statement and all statements passed"

toggle_columns() {
    xdotool key --delay 30 F1
    xdotool type --delay 25 'toggle column selection'
    check_text 'toggle column selection'
    xdotool key --delay 32 Return
}
columns=$'abcd\nefgh\nijkl'
replace_sql "$columns"
check_saved "$columns" sql
xdotool key --delay 32 ctrl+Home Right
toggle_columns
check_line 'abcd'
xdotool key --delay 32 shift+Down shift+Down shift+Right
check_line $'b\nf\nj'
xdotool type --delay 32 '='
check_saved $'a=cd\ne=gh\ni=kl' sql
xdotool key --delay 32 ctrl+z
check_saved "$columns" sql
check_line $'b\nf\nj'
toggle_columns
xdotool key --delay 32 Escape ctrl+Home Right
check_line 'abcd'
xdotool keydown shift keydown alt mousemove --window "$wid" "$((sidebar + 80))" 164 \
    mousedown 1 mousemove --window "$wid" "$((sidebar + 80))" 186 mouseup 1 keyup alt keyup shift
check_line $'bc\nfg\njk'
xdotool key --delay 32 Escape
echo "Column selection, pointer extension, replacement and single-step undo passed"

replace_sql 'SELECT * from abs'
xdotool key ctrl+space
sleep .3
xdotool key Return
xdotool type '('
check_text 'SELECT * from abs()'
replace_sql 'WITH sales AS (SELECT 1 AS n) SELECT sales.n FROM sales'
xdotool key Home
xdotool key --repeat 10 --delay 12 Right
sleep .5
xdotool key BackSpace
check_text 'WITH sale AS (SELECT 1 AS n) SELECT sale.n FROM sale'
xdotool key ctrl+z
check_text 'WITH sales AS (SELECT 1 AS n) SELECT sales.n FROM sales'
echo "DuckDB completion, linked CTE edits and undo passed"

replace_sql 'SELECT list_filte'
xdotool key ctrl+space
sleep .3
xdotool key ctrl+i ctrl+alt+space Next Prior ctrl+slash ctrl+i Return
check_text 'SELECT list_filter()'
sql=$'WITH words AS (\n  SELECT 1 AS n\n  UNION ALL SELECT 2\n  UNION ALL SELECT 3\n  UNION ALL SELECT 4\n)\nSELECT * FROM words'
replace_sql "$sql"
xdotool key ctrl+End ctrl+shift+F10 Next Right Left Prior Down Escape
xdotool type --delay 30 ';'
check_text "$sql;"
echo "Suggestion details and definition preview preserve SQL and caret position"

sql=$'WITH words AS (\n  SELECT 1 AS n\n)\nSELECT words.n\nFROM words'
replace_sql "$sql"
xdotool key --delay 32 ctrl+End shift+F12 F4 ctrl+k F2 Down ctrl+k F2 Escape
xdotool type --delay 30 ';'
check_text "$sql;"
replace_sql "$sql"
xdotool key --delay 33 ctrl+End shift+F12 Up ctrl+Return
xdotool type --delay 30 '?'
check_text $'WITH words AS (\n  SELECT 1 AS n\n)\nSELECT ?.n\nFROM words'
echo "Reference list, independent preview and same-document reveal passed"

sql=$'SELECT 1;\nSELECT 2;\nSELECT 3 FROM final_data'
replace_sql "$sql"
check_saved "$sql" sql
xdotool key --delay 32 ctrl+Home ctrl+shift+o
xdotool type --delay 28 'final'
check_text 'final'
xdotool key --delay 32 End Left Right Right Escape
check_line 'SELECT 3 FROM final_data'
xdotool type --delay 30 ';'
check_saved $'SELECT 1;\nSELECT 2;\n;SELECT 3 FROM final_data' sql
check_text $'SELECT 1;\nSELECT 2;\n;SELECT 3 FROM final_data'
replace_sql "$sql"
check_saved "$sql" sql
xdotool key --delay 32 ctrl+End ctrl+g
xdotool type --delay 28 -- '-2#8'
check_text '-2#8'
xdotool key --delay 32 Return
check_line 'SELECT 2;'
xdotool type --delay 30 '9'
check_saved $'SELECT 1;\nSELECT 92;\nSELECT 3 FROM final_data' sql
check_text $'SELECT 1;\nSELECT 92;\nSELECT 3 FROM final_data'
echo "Statement filter, background acceptance and negative line navigation passed"

replace_sql "CREATE SCHEMA sales; CREATE TABLE sales.orders(sales_region VARCHAR, sales_total INTEGER); INSERT INTO sales.orders VALUES ('West', 51); USE pondpilot.sales; SELECT sales_total FROM orders;"
xdotool key ctrl+Return
check_saved 51
replace_sql 'SELECT s.sales_t FROM orders s'
xdotool key Home
xdotool key --repeat 16 --delay 10 Right
xdotool key ctrl+space
sleep .25
xdotool key Return
check_text 'SELECT s.sales_total FROM orders s'
echo "Session schema and alias-aware completion passed"

xdotool windowsize "$wid" 850 550
sleep .25
replace_sql 'SELECT sales_total + 1 FROM orde'
xdotool key ctrl+space
sleep .3
xdotool key Tab
check_text 'SELECT sales_total + 1 FROM sales.orders'
xdotool key ctrl+Return
check_saved 52

# In a constrained viewport, an upward drag starts from five visible lines.
# Two lines leave too little room for a floating menu, so completion
# moves to the editor status strip.
xdotool mousemove --window "$wid" 550 312 mousedown 1
xdotool mousemove --window "$wid" 550 246
sleep .2
xdotool mouseup 1 mousemove --window "$wid" 420 142 click 1
check_saved 2 lines
replace_sql 'sel'
xdotool key ctrl+space
sleep .3
xdotool key Return
check_text 'SELECT'
xdotool windowsize "$wid" 1260 820
sleep .25
xdotool mousemove --window "$wid" 550 246 mousedown 1
xdotool mousemove --window "$wid" 550 378
sleep .2
xdotool mouseup 1 mousemove --window "$wid" 420 142 click 1
check_saved 8 lines
echo "Minimum-width table completion and compact editor completion passed"

replace_sql "SELECT 'x';"
xdotool key End Left Left shift+Left
fcitx5-remote -s hangul
sleep .3
[[ $(fcitx5-remote -n) == hangul ]]
xdotool key --delay 160 r k space
fcitx5-remote -s keyboard-us
sleep .25
check_text "SELECT '가 ';"
xdotool key ctrl+Return
check_saved '가 '
echo "Fcitx Hangul composition over an existing selection passed"

replace_sql "SELECT apple, berry, apple"
xdotool key ctrl+Home ctrl+f
# The debounce begins when the app receives the last character, which can
# lag behind xdotool on a busy host. Wait for the field's actual value first.
xdotool type --delay 25 'apple'
check_text apple
sleep .55
xdotool type --delay 25 'berry'
xdotool key --delay 36 Up alt+Down Up
check_text apple
xdotool key ctrl+h
xdotool type --delay 25 'first'
check_text first
sleep .55
xdotool type --delay 25 'second'
xdotool key alt+Up
check_text first
xdotool key --delay 36 ctrl+alt+Return Escape
check_saved "SELECT first, berry, first" sql
check_text "SELECT first, berry, first"
xdotool key ctrl+z
check_text "SELECT apple, berry, apple"
echo "Find and replace history, replace all and grouped undo passed"

replace_sql 'SELECT a,b FROM t'
check_saved 'SELECT a,b FROM t' sql
xdotool key ctrl+Home
xdotool key --repeat 8 --delay 24 Right
xdotool key --delay 46 ctrl+period Down ctrl+Return Escape
check_text 'SELECT a,b FROM t'
xdotool key ctrl+Home
xdotool key --repeat 8 --delay 24 Right
xdotool key --delay 46 ctrl+period ctrl+Return Return
check_saved 'SELECT a, b FROM t' sql
check_text 'SELECT a, b FROM t'
xdotool key ctrl+z
check_text 'SELECT a,b FROM t'
echo "Overlapping lint actions, preview, cancel, apply and undo passed"

# Start on a fresh model with no markers. Alt+F8 must stay there. F8
# and Shift+F8 should focus the first and last issues in the other tab.
check_saved 'SELECT a,b FROM t' sql
xdotool key --delay 35 ctrl+t
check_saved '' sql
xdotool key --delay 42 alt+F8
xdotool type --delay 32 ' '
check_saved ' ' sql
xdotool key --delay 42 ctrl+a BackSpace F8
check_saved 'SELECT a,b FROM t' sql
check_saved '0,6' selection
check_line 'SELECT'
xdotool key --delay 42 Escape ctrl+Next
check_saved '' sql
xdotool key --delay 42 shift+F8
check_saved 'SELECT a,b FROM t' sql
# The final LT_012 diagnostic has an empty span at byte 17. Moving
# to the previous marker should then select the comma at byte 8.
check_saved '17,17' selection
xdotool key --delay 42 alt+shift+F8
check_saved '8,9' selection
check_line ','
xdotool key --delay 42 Escape ctrl+Next
check_saved '' sql
xdotool key --delay 42 ctrl+w
check_saved 'SELECT a,b FROM t' sql
echo "Current-document and cross-script diagnostic navigation passed"

replace_sql "SELECT '<script>&🦆' AS name;"
xdotool key ctrl+a F1
xdotool type --delay 25 'syntax highlighting'
xdotool key Return
# Resolve the new owner before requesting a format unavailable on the
# previous plain-text selection.
for _ in {1..50}; do
    if timeout 1 xclip -selection clipboard -target TARGETS -out | grep -Fx 'text/html' >/dev/null; then break; fi
    sleep .08
done
html=$(timeout 3 xclip -selection clipboard -target text/html -out)
[[ $html == '<pre '* && $html == *'&lt;script&gt;&amp;🦆'* && $html != *'<script>'* ]]
targets=$(timeout 3 xclip -selection clipboard -target TARGETS -out)
grep -Fxq 'text/html' <<<"$targets"
grep -Fxq 'UTF8_STRING' <<<"$targets"
[[ $(timeout 3 xclip -selection clipboard -target UTF8_STRING -out) == "SELECT '<script>&🦆' AS name;" ]]
xdotool key ctrl+a BackSpace ctrl+v
check_text "SELECT '<script>&🦆' AS name;"
targets=$(timeout 3 xclip -selection clipboard -target TARGETS -out)
[[ $targets != *'text/html'* ]]
echo "Syntax-highlighted copy, plain SQL paste and replacement of both targets passed"
"$node" -e "process.stdout.write('-- comments with quotes, semicolons; and 🦆\\n'.repeat(20000) + 'SELECT 91497;')" | xclip -selection clipboard
xdotool key ctrl+a ctrl+v
sleep .6
xdotool key ctrl+End ctrl+shift+Return
check_saved 91497
echo "20,001-line Unicode clipboard paste and current statement passed"
xdotool key ctrl+q
wait "$host"
fcitx5-remote -e
