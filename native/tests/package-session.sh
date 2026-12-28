#!/usr/bin/env bash
# Called by package.sh inside a networkless sandbox with a private home.
set -euo pipefail
work=$1
[[ "$HOME" == "$work/Offline User's 100%" && "$XDG_DATA_HOME" == "$HOME/.local/share" &&
   "$XDG_STATE_HOME" == "$HOME/.local/state" && "$PWD" == "$work/run" ]]
for cmd in blood cc clang gcc; do
    if command -v "$cmd"; then echo 'A developer tool leaked into the runtime.' >&2; exit 1; fi
done
[[ $(wc -l < /proc/net/route) == 1 ]]
root=$XDG_DATA_HOME/pondpilot-desktop
bin=$HOME/.local/bin
id=io.pondpilot.PondPilot
entry=$XDG_DATA_HOME/applications/pondpilot.desktop
state=$XDG_STATE_HOME/pondpilot/workspace.json
pkg=$work/archive
if [[ -d $work/previous ]]; then pkg=$work/previous; fi

"$pkg/install.sh" --check
[[ -z $(find "$pkg" -name motherduck.duckdb_extension) ]]
for ext in avro iceberg httpfs quack ducklake; do
    [[ -s "$pkg/bin/extensions/v2.0.1/linux_amd64/$ext.duckdb_extension" ]]
done
mkdir -p "$bin"
echo 'preexisting unrelated command' > "$bin/pondpilot"
if "$pkg/install.sh" > "$work/conflict.log" 2>&1; then exit 1; fi
grep -q 'Refusing to replace' "$work/conflict.log"
grep -qx 'preexisting unrelated command' "$bin/pondpilot"
rm "$bin/pondpilot"
touch "$pkg/lib/extra.so"
"$pkg/install.sh"
[[ ! -e "$root/current/lib/extra.so" ]]
rm "$pkg/lib/extra.so"
"$pkg/install.sh"
desktop-file-validate "$entry"
grep -Fq '%%/.local/bin" ./pondpilot %F' "$entry"
grep -Fq 'application/x-duckdb:*.duckdb' "$XDG_DATA_HOME/mime/globs2"
for type in text/csv application/json application/sql application/zip application/x-duckdb; do
    grep -Fq "$type=pondpilot.desktop;" "$XDG_DATA_HOME/applications/mimeinfo.cache"
done
[[ ! -e "$HOME/.config/mimeapps.list" && ! -e "$XDG_DATA_HOME/applications/mimeapps.list" ]]
# Supply a real alternate CSV handler and select it before any upgrades.
mkdir -p "$HOME/.config"
handler=$XDG_DATA_HOME/applications/other-csv.desktop
printf '[Desktop Entry]\nType=Application\nName=CSV reader\nExec=/usr/bin/cat %%f\nMimeType=text/csv;\n' > "$handler"
desktop-file-validate "$handler"
update-desktop-database "$XDG_DATA_HOME/applications"
printf '[Default Applications]\ntext/csv=other-csv.desktop;\n' > "$HOME/.config/mimeapps.list"
sha256sum "$handler" "$HOME/.config/mimeapps.list" > "$work/handler.sha256"
check_handler() {
    sha256sum --check --quiet "$work/handler.sha256"
    gio mime text/csv > "$work/handlers"
    head -n 1 "$work/handlers" | grep -Fq 'other-csv.desktop'
}
check_handler
[[ -s "$XDG_DATA_HOME/icons/hicolor/512x512/apps/$id.png" ]]
first=$(readlink "$root/current")
if flock -n "$root" "$bin/pondpilot-manage" --uninstall > "$work/concurrent.log" 2>&1; then exit 1; fi
grep -q 'Another PondPilot installer' "$work/concurrent.log"
[[ $(readlink "$root/current") == "$first" ]]
if "$bin/pondpilot-manage" --motherduck > "$work/missing.log" 2>&1; then exit 1; fi
grep -q 'requires curl and gzip' "$work/missing.log"
[[ ! -e "$root/current/bin/extensions/v2.0.1/linux_amd64/motherduck.duckdb_extension" ]]
sample=$root/current/share/pondpilot/sample-data/regional_sales_metrics_2024.csv
[[ -s "$sample" && -x "$bin/pondpilot" && -s "$root/current/share/pondpilot/fonts/NotoEmoji.ttf" ]]
stable_sample=$(realpath "$sample")
[[ "$stable_sample" == "$root"/resources/* ]]
script="$work/Sales' review 50%.sql"
sql='SELECT count(*) AS installed_rows FROM pondpilot.main.regional_sales_metrics_2024'
printf '%s' "$sql" > "$script"
rows=$(awk 'END { print NR-1 }' "$stable_sample")
# Run the current renderer diagnostic against the installed candidate.
# An upgrade starts with an older executable that predates the recovery hint.
check_missing_renderer() {
    local status=0
    cmp "$work/archive/bin/pondpilot" "$bin/pondpilot"
    VK_DRIVER_FILES="$work/no-driver.json" XDG_STATE_HOME="$work/no-renderer" \
        timeout -k 1 10 "$bin/pondpilot" "$sample" "$script" > "$work/no-renderer.log" 2>&1 || status=$?
    if [[ $status != 2 ]] || ! grep -iEq 'no adapter|no device|no suitable graphics adapter' "$work/no-renderer.log" ||
        ! grep -Fq 'Check your Wayland or X11 session and Vulkan driver' "$work/no-renderer.log"; then
        cat "$work/no-renderer.log"; exit 1
    fi
    if [[ -e "$work/no-renderer/pondpilot/workspace.json" ]]; then
        echo "A failed launch saved unseen documents" >&2; exit 1
    fi
}
if [[ ! -d $work/previous ]]; then check_missing_renderer; fi
[[ ! -e "$state" ]]

await_state() {
    for _ in {1..120}; do
        if [[ -s "$state" ]] && jq -e --arg sample "$stable_sample" --arg sql "$sql" --arg rows "$rows" --arg phase "$1" '
            .version == 1 and any(.sources[]; .path == $sample) and
            (.tabs[.active] | .sql == $sql and
                if $phase == "import" then .cache.rows == [] and .info.versions == []
                else .cache.headers == ["installed_rows"] and .cache.rows == [[$rows]] and
                    any(.info.versions[]; .kind == "run" and .content == $sql)
                end)' "$state" >/dev/null; then return; fi
        sleep 0.05
    done
    echo "Expected workspace condition $1" >&2
    cat "$work/launch.log" >&2
    if [[ -s "$state" ]]; then jq '{version, active, sources, tabs: [.tabs[] | {sql, cache, info}]}' "$state" >&2; fi
    exit 1
}

await_binding() {
    for _ in {1..150}; do
        if jq -e --argjson index "$1" --arg value "$2" --arg phase "${3:-run}" '
            if $phase == "preview" then
                .active == $index and .tabs[$index].cache.rows[0][0] == $value
            else
                .tabs[$index] | .cache.rows == [[$value]] and any(.info.versions[]; .kind == "run")
            end
        ' "$legacy/workspace.json" >/dev/null; then return; fi
        sleep 0.05
    done
    echo "Migrated tab $1 did not run against its original file." >&2
    jq '[.tabs[] | {sql, binding:.info.binding, versions:.info.versions, rows:.cache.rows[:2]}]' "$legacy/workspace.json" >&2
    exit 1
}

# Exercise the installed app on both supported Linux display protocols.
cleanup_apps() {
    for process in ${pid:-} ${keys:-} ${compositor:-}; do kill "$process" 2>/dev/null || :; done
}
trap cleanup_apps EXIT
# shellcheck source=tests/package-wayland.sh
source "$work/package-wayland.sh"

# GIO hands off to its own child. Get its PID from the X11 window.
run_app() {
    local window='' lib release
    release=$(readlink "$root/current")
    if [[ $1 == desktop ]]; then
        gio launch "$entry" "$sample" "$script" > "$work/launch.log" 2>&1 ||
            { cat "$work/launch.log"; exit 1; }
    elif [[ $1 == launcher ]]; then
        gio launch "$entry" > "$work/launch.log" 2>&1 || { cat "$work/launch.log"; exit 1; }
    else
        "$bin/pondpilot" > "$work/launch.log" 2>&1 &
        pid=$!
    fi
    for _ in {1..200}; do
        if [[ $1 == wayland ]]; then
            window=$(swaymsg -t get_tree -r | jq -r --argjson pid "$pid" \
                '.. | objects | select(.pid == $pid and .app_id == "pondpilot" and .visible) | .id')
        else
            window=$(xdotool search --onlyvisible --name 'PondPilot' 2>/dev/null | head -1 || :)
        fi
        [[ -z $window ]] || break
        [[ -z ${pid:-} ]] || kill -0 "$pid" 2>/dev/null || break
        sleep 0.05
    done
    [[ -n $window ]] || { echo 'PondPilot did not open a window' >&2; cat "$work/launch.log"; exit 1; }
    if [[ $1 == desktop || $1 == launcher ]]; then pid=$(xdotool getwindowpid "$window"); fi
    sleep 1
    for lib in libduckdb.so libwgpu_native.so; do
        grep -Fq "$root/$release/lib/$lib" "/proc/$pid/maps"
    done
    for ext in avro iceberg httpfs quack ducklake; do
        grep -Fq "$root/$release/bin/extensions/v2.0.1/linux_amd64/$ext.duckdb_extension" "/proc/$pid/maps" ||
            { echo "Extension $ext did not load" >&2; cat "$work/launch.log"; exit 1; }
    done
    if [[ $1 == wayland ]]; then
        wtype -M ctrl -k q -m ctrl
    else
        xprop -id "$window" WM_CLASS | grep -Fq '"pondpilot", "Pondpilot"'
        xdotool windowfocus "$window"
        if [[ $1 == desktop ]]; then
            # File-manager multi-select should import the SQL without running
            # it, then execute against the actual CSV on an explicit keypress.
            await_state import
            xdotool key --clearmodifiers ctrl+Return
            await_state result
        elif [[ $1 == bindings ]]; then
            xdotool key --clearmodifiers ctrl+Return
            await_binding 1 6
            xdotool key --clearmodifiers ctrl+1
            # Opening the first tab starts its file preview asynchronously.
            await_binding 0 "2024-01" preview
            xdotool key --clearmodifiers ctrl+Return
            await_binding 0 "$rows"
        fi
        xdotool key --clearmodifiers ctrl+q
    fi
    for _ in {1..200}; do
        kill -0 "$pid" 2>/dev/null || break
        sleep 0.05
    done
    if kill -0 "$pid" 2>/dev/null; then echo 'App did not close' >&2; cat "$work/launch.log"; exit 1; fi
    if [[ $1 != desktop && $1 != launcher ]]; then wait "$pid"; fi
    pid=
}
run_app desktop
await_state result
cp "$state" "$work/pre-upgrade.json"

# Interpose only on the atomic rename in the sandbox. Kill the installer
# itself so EXIT traps cannot mask a stale stage or a broken rollback link.
activation_test() {
    local point status old_previous expected sum
    old_previous=$(readlink "$root/previous" || :)
    sum=$(sha256sum < "$pkg/SHA256SUMS")
    expected=release-${sum:0:64}
    [[ $expected != "$first" ]]
    mkdir "$work/intercept" "$root/.install.personal"
    cp "$root/.owner" "$root/.install.personal/.owner"
    cp "$work/activation-rename.sh" "$work/intercept/mv"
    chmod +x "$work/intercept/mv"
    for point in before after; do
        status=0
        { PATH="$work/intercept:$PATH" POINT=$point bash -c \
            'export INSTALLER_PID=$$; exec "$1/install.sh"' -- "$pkg" || status=$?; } >"$work/$point.log" 2>&1
        [[ $status == 137 && -f $work/intercept/$point ]] || { cat "$work/$point.log"; exit 1; }
        flock -n "$root" bash -c :
        if [[ $point == before ]]; then
            [[ $(readlink "$root/current") == "$first" && $(readlink "$root/previous" || :) == "$old_previous" ]]
        else
            [[ $(readlink "$root/current") == "$expected" ]]
            cmp "$pkg/bin/pondpilot" "$bin/pondpilot"
        fi
        (cd "$root/current" && sha256sum --check --quiet SHA256SUMS)
        cmp "$work/pre-upgrade.json" "$state"
        check_handler
        run_app launcher
        await_state result
        cp "$state" "$work/pre-upgrade.json"
    done
    "$pkg/install.sh"
    [[ $(readlink "$root/current") == "$expected" && $(readlink "$root/previous") == "$first" ]]
    cmp "$root/.owner" "$root/.install.personal/.owner"
    rm "$root/.install.personal/.owner"
    rmdir "$root/.install.personal"
    [[ -z $(find "$root" -name '.install.*' -print -quit) ]]
    echo 'Verified interrupted installation immediately before and after activation with offline desktop restarts.'
}

if [[ -d $work/previous ]]; then
    # Verify a real change of executable in both directions with one live
    # workspace. Also test manifest failures and release pruning below.
    pkg=$work/archive
    activation_test
    candidate=$(readlink "$root/current")
    [[ $candidate != "$first" && $(readlink "$root/previous") == "$first" ]]
    cmp "$pkg/bin/pondpilot" "$bin/pondpilot"
    check_missing_renderer
    cmp "$work/pre-upgrade.json" "$state"
    run_app restart
    await_state result
    "$bin/pondpilot-manage" --rollback
    [[ $(readlink "$root/current") == "$first" ]]
    cmp "$work/previous/bin/pondpilot" "$bin/pondpilot"
    run_app restart
    await_state result
    "$bin/pondpilot-manage" --rollback
    [[ $(readlink "$root/current") == "$candidate" ]]
    run_app restart
    await_state result
    cp "$state" "$work/pre-upgrade.json"
    first=$candidate
    echo "Verified installed upgrade and rollback from $(<"$work/previous/VERSION") to $(<"$pkg/VERSION")."
fi

# The optional vendor plug-in is excluded from the archive. Resolve only
# its approved release, even on a disconnected machine without curl.
manager=$bin/pondpilot-manage
approved=$("$manager" --check-motherduck v2.0.1)
[[ $approved == "MotherDuck v2.0.1-"* ]]
release=${approved%%$'\n'*}
release=${release#MotherDuck v2.0.1}
for input in v2-0-1 "2.0.1$release" "v2-0-1$release"; do
    [[ $("$manager" --check-motherduck "$input") == "$approved" ]]
done
grep -Fxq 'https://extensions.duckdb.org/v2.0.1/linux_amd64/motherduck.duckdb_extension.gz' <<< "$approved"
[[ $(grep -Ec '^[a-f0-9]{64}  motherduck\.duckdb_extension(\.gz)?$' <<< "$approved") == 2 ]]
for input in '' v2.0.1/other 'v2-0-1?other' 'v2.0.1-foo#bar' v2.0.1-unpinned v1.5.2; do
    if "$manager" --check-motherduck "$input" > "$work/version.log" 2>&1; then exit 1; fi
    grep -Fq 'Unsupported MotherDuck version' "$work/version.log"
done
[[ -z $(find "$root" -name motherduck.duckdb_extension) ]]
echo 'Verified offline MotherDuck version resolution and rejection with no plug-in installed.'

# A changed build ID creates a distinct release. A mismatched manifest must
# fail before it can change the active release or overwrite the previous one.
candidate_sample=$(realpath "$sample")
version=$(<"$pkg/VERSION")
cp "$pkg/SHA256SUMS" "$work/original.manifest"
cp "$candidate_sample" "$work/original.sample"
cp "$pkg/lib/libduckdb.so" "$work/original.library"
echo 'damaged component' >> "$pkg/lib/libduckdb.so"
if "$pkg/install.sh" > "$work/rejected-library.log" 2>&1; then exit 1; fi
grep -Fq 'lib/libduckdb.so: FAILED' "$work/rejected-library.log"
[[ $(readlink "$root/current") == "$first" ]]
cmp "$work/original.library" "$root/current/lib/libduckdb.so"
mv "$work/original.library" "$pkg/lib/libduckdb.so"
echo "$version-package-test-update" > "$pkg/VERSION"
if "$pkg/install.sh" > "$work/rejected.log" 2>&1; then exit 1; fi
[[ $(readlink "$root/current") == "$first" ]]
rebuild_manifest() {
    (cd "$pkg" && find . -type f ! -name SHA256SUMS -print0 | sort -z | xargs -0 sha256sum > "$work/checksums")
    mv "$work/checksums" "$pkg/SHA256SUMS"
}
rebuild_manifest
if [[ -d $work/previous ]]; then "$pkg/install.sh"; else activation_test; fi
[[ $(readlink "$root/current") != "$first" && $(readlink "$root/previous") == "$first" ]]
[[ $(realpath "$sample") == "$candidate_sample" ]]
"$bin/pondpilot-manage" --rollback
[[ $(readlink "$root/current") == "$first" ]]
"$bin/pondpilot-manage" --rollback
echo "$version-package-test-latest" > "$pkg/VERSION"
echo >> "$pkg/share/pondpilot/sample-data/regional_sales_metrics_2024.csv"
rebuild_manifest
"$pkg/install.sh"
[[ ! -e "$root/$first" && -s "$stable_sample" && $(realpath "$sample") != "$candidate_sample" ]]
cmp "$work/pre-upgrade.json" "$state"
check_handler
run_app restart
await_state result

# Old unversioned workspaces had one path per script. Exercise migration
# independently of the clean install and preserve its byte-for-byte backup.
legacy="$work/prototype/pondpilot"
mkdir -m700 "$work/prototype" "$legacy"
printf 'id,units\nA,1\nB,5\n' > "$work/units.csv"
jq -n --arg a "$stable_sample" --arg b "$work/units.csv" \
    '{tabs:[{path:$a,sql:"SELECT count(*) FROM data"},{path:$b,sql:"SELECT sum(units) FROM data"}],active:1,light:true}' \
    > "$work/prototype.json"
cp "$work/prototype.json" "$legacy/workspace.json"
XDG_STATE_HOME="$work/prototype" run_app legacy
cmp "$work/prototype.json" "$legacy/workspace.before-v1.json"
jq -e --slurpfile old "$work/prototype.json" '
    .version == 1 and .active == 1 and .light and
    ([.tabs[] | {sql, path}] == $old[0].tabs) and
    ([.tabs[].info.id] | unique | length == 2) and
    ([.tabs[].info.binding] | sort == ["regional_sales_metrics_2024", "units"]) and
    all(.tabs[]; .info.versions == [])' "$legacy/workspace.json" >/dev/null
XDG_STATE_HOME="$work/prototype" run_app bindings
cmp "$work/prototype.json" "$legacy/workspace.before-v1.json"
cp "$legacy/workspace.json" "$work/migrated.json"
start_wayland "$work" 1320x860
run_app wayland
await_state result
cp "$state" "$work/pre-removal.json"
database=$XDG_STATE_HOME/pondpilot/pondpilot.db
[[ -s "$database" ]]
cp "$database" "$work/pre-removal.db"
"$bin/pondpilot-manage" --uninstall
[[ ! -e "$bin/pondpilot" && ! -L "$bin/pondpilot-manage" && ! -L "$entry" && ! -e "$root" ]]
[[ ! -L "$XDG_DATA_HOME/mime/packages/$id.xml" ]]
[[ ! -L "$XDG_DATA_HOME/icons/hicolor/512x512/apps/$id.png" ]]
cmp "$work/pre-removal.json" "$state"
cmp "$work/pre-removal.db" "$database"
cmp "$work/prototype.json" "$legacy/workspace.before-v1.json"
cmp "$work/migrated.json" "$legacy/workspace.json"
check_handler

# Reinstall the untouched package and actually reopen both workspaces.
printf '%s\n' "$version" > "$pkg/VERSION"
mv "$work/original.manifest" "$pkg/SHA256SUMS"
cp "$work/original.sample" "$pkg/share/pondpilot/sample-data/regional_sales_metrics_2024.csv"
if [[ $candidate_sample != "$stable_sample" ]]; then "$work/previous/install.sh"; fi
"$pkg/install.sh"
cmp "$work/pre-removal.json" "$state"
cmp "$work/pre-removal.db" "$database"
run_app wayland
await_state result
XDG_STATE_HOME="$work/prototype" run_app wayland
await_binding 0 "$rows"
await_binding 1 6
cmp "$work/prototype.json" "$legacy/workspace.before-v1.json"
check_handler
"$bin/pondpilot-manage" --uninstall
check_handler
echo 'Verified offline install, GIO launch, X11, Wayland, migration, integrity rejection, upgrade, rollback, removal and reinstall with both workspaces and user defaults intact.'
