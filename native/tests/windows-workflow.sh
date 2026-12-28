#!/usr/bin/env bash
# Sourced by windows-session.sh in a private prefix with the candidate active.
set -euo pipefail
: "${state:?}" "${session:?}" "${checks:?}"

wait_for_snapshot() {
    local i
    for ((i=0; i<120; i++)); do
        if [[ -s $session ]] && jq -e "$1" "$session" > /dev/null; then return; fi
        kill -0 "${app:?}"
        sleep 0.1
    done
    echo "Timed out waiting for saved workspace to match $1" >&2
    if [[ -s $session ]]; then
        jq -c '.tabs[.active] | {sql: .sql[:160], rows: [.cache.rows[:3][][:4]]}' "$session" >&2
    fi
    return 1
}

# The native Save dialog closes before the app flushes the recovery
# journal and publishes the file. Wait for both operations to finish.
wait_for_export() {
    local i
    for ((i=0; i<120; i++)); do
        if [[ -s $1 && ! -e $state/workspace.export ]] && ! compgen -G '.pondpilot-*' >/dev/null; then return; fi
        kill -0 "${app:?}"
        sleep 0.1
    done
    echo "Timed out waiting for $1 and export staging cleanup" >&2
    return 1
}

# Hold the actual owner past the old three-second Open With timeout. Start
# the delay only once the second launch has published its request. Pausing
# an idle owner keeps renderer startup time out of the forwarding deadline.
printf 'CREATE TABLE never_a AS SELECT 4' > 'One 1.sql'
printf 'CREATE TABLE never_b AS SELECT 9' > 'Two 2.sql'
sha256sum 'One 1.sql' 'Two 2.sql' > slow-originals
launch "$PACKAGE" "$(winepath -w "$PWD/One 1.sql")"
: "${app:?}" "${window:?}"
wait_for_snapshot '[.tabs[].sql] == ["CREATE TABLE never_a AS SELECT 4"]'
cp "$state/workspace.owner" "$WORK/slow-owner"
second_path=$(winepath -w "$PWD/Two 2.sql")
(
    trap 'kill -CONT "$app" 2>/dev/null || :' EXIT
    kill -STOP "$app"
    timeout -k 5 20 wine "$checks/windows.exe" shell "$second_path" &
    sender=$!
    for _ in {1..100}; do
        [[ -s $state/workspace.open ]] && break
        kill -0 "$sender"
        sleep 0.05
    done
    [[ -s $state/workspace.open ]]
    sleep 5
    [[ -s $state/workspace.open ]]
    kill -CONT "$app"
    trap - EXIT
    wait "$sender"
)
wait_for_snapshot '[.tabs[].sql] == ["CREATE TABLE never_a AS SELECT 4", "CREATE TABLE never_b AS SELECT 9"] and
    all(.tabs[]; .cache.rows == [] and .info.versions == [])'
cmp "$state/workspace.owner" "$WORK/slow-owner"
[[ ! -e $state/workspace.open && ! -e $state/workspace.takeover ]]
[[ $(xdotool search --onlyvisible --name '^PondPilot$') == "$window" ]]
query "select count(*) from duckdb_tables() where table_name in ('never_a','never_b')"
wait_for_snapshot '.tabs[.active].cache.rows == [["0"]]'
close_app
sha256sum -c --quiet slow-originals
mv "$state" "$WORK/slow-owner-state"
printf '%s\n' 'Slow Open With kept both scripts in one window and executed neither'

# Exercise several registered Open With launches while a real owner is
# running. The SQL file and ZIP are imports. Execute only the active query.
printf 'id,units\n1,2\n2,4\n' > cold.csv
printf 'id,units\n1,5\n2,7\n' > warm.csv
printf 'CREATE TABLE unwanted AS SELECT 888' > dormant.sql
"$PYTHON" -m zipfile -c 'Script archive.zip' dormant.sql
"$WORK/linux/duckdb" -init /dev/null rates.duckdb -c 'create table prices as select * from (values (1, 3), (2, 5)) t(id, price)'
printf '%s' "select sum(c.units*w.units*r.price) as total, (select count(*) from duckdb_tables() where table_name='unwanted') as executed from cold c join warm w using(id) join rates.main.prices r using(id)" > 'Ångström 2 🦆.sql'
sha256sum cold.csv warm.csv rates.duckdb 'Script archive.zip' 'Ångström 2 🦆.sql' > handoff-originals
launch shell "$(winepath -w "$PWD/cold.csv")"
: "${window:?}" "${pane_left:?}" "${pane_center:?}"
cp "$state/workspace.owner" "$WORK/first-owner"
for input in warm.csv rates.duckdb 'Script archive.zip' 'Ångström 2 🦆.sql'; do
    timeout -k 5 15 wine "$checks/windows.exe" shell "$(winepath -w "$PWD/$input")"
    cmp "$state/workspace.owner" "$WORK/first-owner"
    [[ ! -e $state/workspace.open && ! -e $state/workspace.takeover ]]
    [[ $(xdotool search --onlyvisible --name '^PondPilot$') == "$window" ]]
done

wine "$PACKAGE/bin/pondpilot.exe" > "$WORK/takeover.log" 2>&1 &
second=$!
for _ in {1..80}; do
    other=$(xdotool search --onlyvisible --name '^PondPilot$' | grep -vx "$window" || :)
    [[ $other ]] && break
    kill -0 "$second"
    sleep .25
done
[[ $other ]]
xdotool windowactivate --sync "$other"
sleep 1.2
timeout -k 5 30 wine "$checks/uia-client.exe" takeover
key Escape
wait "$second"
cmp "$state/workspace.owner" "$WORK/first-owner"
xdotool windowactivate --sync "$window"
key ctrl+s
sleep 0.5
key ctrl+Return
wait_for_snapshot '.tabs[.active].cache.rows == [["170","0"]]'

# Export via the real dialog, then read the result back in the same app.
click_button export
sleep 0.6
click_button parquet
sleep 0.6
click 625 335
key ctrl+a
type_text "$(winepath -w "$PWD/grid_values.parquet")"
key Return
wait_for_export grid_values.parquet

# Select the cold and warm tables in Compare, then choose Full outer join.
key ctrl+alt+c
sleep 0.8
click "$((pane_left + 110))" 199
sleep 0.5
click "$((pane_left + 104))" 214
sleep 0.8
click "$((pane_center + 146))" 199
sleep 0.5
click "$((pane_left + 104))" 253
sleep 1
click "$((pane_left + 120))" 700
sleep 0.6
click 1184 121
sleep 0.7
click "$((pane_left + 152))" 196
sleep 2
timeout -k 5 15 wine "$checks/windows.exe" shell "$(winepath -w "$PWD/grid_values.parquet")"
# Open With acknowledges the handoff before the file preview finishes.
wait_for_snapshot '.tabs[.active] | .info.binding == "grid_values" and .cache.rows == [["170","0"]]'
query 'select total, executed from grid_values'

# Serve a real read-only database over the isolated loopback interface.
# An ATTACH statement opens a review. No connection should precede approval.
"$WORK/linux/duckdb" -init /dev/null service.duckdb -c \
    'create table fees as select * from (values (1, 1), (2, 2)) t(id, amount)'
"$PYTHON" "$NATIVE/tests/windows-remote.py" --serve > "$WORK/catalog.log" 2>&1 &
server=$!
for _ in {1..100}; do
    [[ -s $WORK/catalog-port ]] && break
    kill -0 "$server"
    sleep 0.1
done
url="http://127.0.0.1:$(< "$WORK/catalog-port")/service.duckdb"
attach="ATTACH '$url' AS service (READ_ONLY)"
review_catalog() {
    # A busy restored editor can still be consuming the URL when xdotool
    # returns. Wait for the whole statement before requesting the review.
    key ctrl+t
    sleep 0.7
    type_text "$attach"
    wait_for_snapshot ".tabs[.active].sql == \"$attach\""
    key ctrl+Return
    sleep 2
    [[ ! -e $WORK/catalog-read ]]
}
review_catalog
click "$((pane_center + 222))" 762
sleep 2
[[ -e $WORK/catalog-read ]]
rm "$WORK/catalog-read"
click "$((pane_center + 328))" 762
sleep 2.5
[[ -e $WORK/catalog-read ]]
click "$((pane_center + 344))" 80
sleep 0.6
join='select sum(c.units*r.price+f.amount) as cost from cold c join rates.main.prices r using(id) join service.main.fees f using(id)'
query "$join"

# The two tabs must be able to use the same temporary table name. Running
# the second statement of a failed batch must roll back the first statement.
query 'create table audit as select 7 as n; create temp table per_tab as select 11 as v; select v from per_tab'
query 'create temp table per_tab as select 22 as v; select v from per_tab'
printf 'insert into audit values(99);\nselect * from missing_windows_relation' > batch.sql
timeout -k 5 15 wine "$checks/windows.exe" shell "$(winepath -w "$PWD/batch.sql")"
key ctrl+Return
sleep 2
timeout -k 5 45 wine "$checks/uia-client.exe" batch
query 'select count(*), sum(n) from audit'
close_app
check_workflow() {
    # Parquet has no exact 128-bit integer primitive. The HUGEINT aggregate
    # must round-trip as text and the BIGINT count must keep its type.
    jq -e --rawfile sql 'Ångström 2 🦆.sql' --arg url "$url" '
        any(.tabs[]; .sql == $sql and .cache.types == ["HUGEINT","BIGINT"] and .cache.rows == [["170","0"]] and
            any(.info.versions[]; .kind == "manual" and .content == $sql)) and
        any(.tabs[]; .sql == "CREATE TABLE unwanted AS SELECT 888" and .cache.rows == [] and .info.versions == []) and
        any(.tabs[]; .sql == "select total, executed from grid_values" and
            .cache.types == ["VARCHAR","BIGINT"] and .cache.rows == [["170","0"]]) and
        any(.tabs[]; .info.kind == "comparison" and
            (.info.comparison | .keys == ["id"] and .algorithm == "join" and .summary.available and
                .summary.modified == 2 and .summary.changes == [2] and (.summary.partial | not)) and
            .cache.rows == [["Modified","1","2","5","Modified"],["Modified","2","4","7","Modified"]]) and
        any(.remotes[]; .url == $url and .alias == "service" and .auth == "none") and
        any(.tabs[]; .cache.headers == ["cost"] and .cache.rows == [["29"]]) and
        any(.tabs[]; .cache.headers == ["v"] and .cache.rows == [["11"]]) and
        any(.tabs[]; .cache.headers == ["v"] and .cache.rows == [["22"]]) and
        any(.tabs[]; .sql == "select count(*), sum(n) from audit" and .cache.rows == [["1","7"]])' "$session" >/dev/null
    sha256sum -c --quiet handoff-originals
}
check_workflow
printf '%s\n' 'Open With, archive import, manual version, Parquet, comparison, remote join and isolated tabs passed'

# Change only the loopback fixture while closed, then reconnect explicitly.
"$WORK/linux/duckdb" -init /dev/null service.duckdb -c 'update fees set amount=amount+10'
rm "$WORK/catalog-read"
launch "$PACKAGE"
review_catalog
click "$((pane_center + 328))" 762
sleep 2.5
[[ -e $WORK/catalog-read ]]
click "$((pane_center + 344))" 80
sleep 0.6
query "$join"
wait_for_snapshot '.tabs[.active].cache.rows == [["49"]]'
click_button csv
choose '^Save' "$PWD/refreshed.csv"
wait_for_export refreshed.csv
printf 'cost\n49' | cmp - refreshed.csv
close_app
kill "$server"
server=
check_workflow
jq -e 'any(.tabs[]; .cache.headers == ["cost"] and .cache.rows == [["49"]])' "$session" >/dev/null
mv "$state" "$WORK/open-with"
printf '%s\n' 'Restored results and comparison, reconnected to the modified catalog, exported the updated total'

# While the UI is idle, neither a manual save nor a synchronous query
# should be necessary for the save and folder workers to make progress.
printf 'SELECT 42' > edit.sql
mkdir -p 'Folder 2/subfolder'
printf 'rows\n4\n9\n' > 'Folder 2/subfolder/units.csv'
sha256sum edit.sql 'Folder 2/subfolder/units.csv' > folder-originals
BLOOD_THREADS=1 launch "$PACKAGE" "$(winepath -w "$PWD/edit.sql")"
click "$((pane_left + 190))" 142
key ctrl+End
type_text '+1'
wait_for_snapshot '.tabs[.active] | .sql == "SELECT 42+1" and
    any(.info.versions[]; .kind == "auto" and .content == "SELECT 42+1")'
key ctrl+alt+f
choose '^Select Folder$' "$PWD/Folder 2"
wait_for_snapshot '[.sources[].alias] == ["units"]'
printf 'price\n3\n' > 'Folder 2/subfolder/prices.csv'
sha256sum 'Folder 2/subfolder/prices.csv' >> folder-originals
wait_for_snapshot 'any(.sources[]; .alias == "prices")'
query 'select sum(rows * price) from units cross join prices'
close_app
jq -e --arg root "Z:$PWD/Folder 2" '
    .folders == [$root] and ([.sources[].alias] | sort) == ["prices", "units"] and
    all(.sources[]; .folder == $root and .path == ($root + "/subfolder/" + .alias + ".csv")) and
    .tabs[.active].cache.rows == [["39"]]' "$session" > /dev/null
sha256sum -c --quiet folder-originals
mv "$state" "$WORK/folder-state"
printf '%s\n' 'Idle autosave, focused Add Folder, recursive discovery and unique folder membership passed'

# A local ATTACH must suspend the whole batch, even the statements before
# ATTACH. Dismiss it once, then approve from the original tab and read back.
"$WORK/linux/duckdb" -init /dev/null 'Rates 2.duckdb' -c 'create table prices as select 17 as n'
printf "CREATE TABLE ran AS SELECT 1 AS v; ATTACH 'Z:%s/Rates 2.duckdb' AS approved (READ_ONLY); SELECT n FROM approved.main.prices" \
    "$PWD" > review.sql
sha256sum 'Rates 2.duckdb' review.sql > review-originals
launch "$PACKAGE" "$(winepath -w "$PWD/review.sql")"
key ctrl+Return
sleep 1
timeout -k 5 30 wine "$checks/uia-client.exe" attach > /dev/null
key Escape
sleep 0.5
query "select count(*) from duckdb_tables() where table_name = 'ran'"
wait_for_snapshot '.tabs[.active].cache.rows == [["0"]]'
key ctrl+Page_Up
sleep 0.5
key ctrl+Return
sleep 1
click_button attach
wait_for_snapshot '.tabs[.active].cache.rows == [["17"]]'
query 'select v from ran'
wait_for_snapshot '.tabs[.active].cache.rows == [["1"]]'
cp "$state/workspace.owner" "$WORK/crashed-owner"
kill -KILL "$app"
status=0
wait "$app" 2>/dev/null || status=$?
app=
[[ $status == 137 ]]
cmp "$WORK/crashed-owner" "$state/workspace.owner"
launch "$PACKAGE"
if cmp -s "$WORK/crashed-owner" "$state/workspace.owner"; then
    echo 'Failed to reclaim the workspace after process death' >&2
    exit 1
fi
query "select v+1, (select count(*) from duckdb_databases() where database_name = 'approved') from ran"
# Closing cancels an active query. Verify the recovery result before
# requesting quit and check it again in the final persisted workspace.
wait_for_snapshot '.tabs[.active].cache.rows == [["2","0"]]'
close_app
jq -e 'any(.tabs[]; .sql == "select v from ran" and .cache.rows == [["1"]]) and
    .tabs[.active].cache.rows == [["2","0"]]' "$session" > /dev/null
sha256sum -c --quiet review-originals
mv "$state" "$WORK/attach-state"
printf '%s\n' 'Local database review, cancellation, approval and crash recovery without retained access passed'
