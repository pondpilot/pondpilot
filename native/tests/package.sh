#!/usr/bin/env bash
# Real install, release switches, window launch and removal in a private home.
# A fresh network namespace and a tool allow-list keep the offline test honest.
set -euo pipefail
ulimit -c 0
if [[ $# == 0 || $# -gt 2 || ! -f $1 || ( $# == 2 && $2 != --workflow && $2 != --formats ) ]]; then
    echo 'Usage: bash tests/package.sh /path/to/archive.tar.gz [--workflow|--formats]' >&2
    exit 2
fi
archive=$(realpath "$1")
tools=(bwrap Xvfb xdotool sway swaymsg wtype flock desktop-file-validate update-mime-database update-desktop-database)
if [[ $# == 2 ]]; then
    tools+=(dbus-daemon dbus-uuidgen gdbus gio xclip wl-paste wl-copy rsvg-convert uv "${POND_DUCKDB_CLI:-duckdb}")
    if [[ ${POND_INSTALLED_SCENARIO:-} == workspace ]]; then tools+=(xprop); fi
    pressure=false
    if [[ $2 == --formats ]] || { [[ ${POND_INSTALLED_SCENARIO:-} == workspace && -n ${POND_INSTALLED_EVIDENCE:-} ]] &&
        grep -Fq '"storage.disk-full"' "$POND_INSTALLED_EVIDENCE/workspace.json"; }; then
        tools+=(truncate mkfs.ext4 fuse2fs fusermount3 mountpoint)
        pressure=true
    fi
    if [[ -n ${POND_INSTALLED_EVIDENCE:-} ]]; then tools+=(grim); fi
else
    tools+=(xprop gio jq)
fi
for cmd in "${tools[@]}"; do
    command -v "$cmd" >/dev/null || { echo "Missing package test dependency $cmd" >&2; exit 1; }
done
driver=${VK_DRIVER_FILES:-}
if [[ -z $driver ]]; then
    for json in /usr/share/vulkan/icd.d/lvp*.json; do [[ ! -f $json ]] || driver=$json; done
fi
[[ -f $driver ]] || { echo 'Set VK_DRIVER_FILES to a Mesa lavapipe ICD JSON for the isolated test.' >&2; exit 1; }
# Development runs can use one display. Recorded runs always set both.
read -ra modes <<<"${POND_INSTALLED_MODES:-x11 wayland}"
for mode in "${modes[@]}"; do [[ $mode == x11 || $mode == wayland ]] || { echo "Unknown display $mode" >&2; exit 2; }; done
work=$(mktemp -d "${TMPDIR:?Set TMPDIR to a disk-backed location}/pondpilot-install.XXXXXXXX")
cleanup() {
    if [[ -n ${xpid:-} ]]; then kill "$xpid" 2>/dev/null || :; wait "$xpid" 2>/dev/null || :; fi
    if [[ -n ${fs_pid:-} ]]; then
        if mountpoint -q "$work/full"; then fusermount3 -u "$work/full"; fi
        kill "$fs_pid" 2>/dev/null || :
        wait "$fs_pid" 2>/dev/null || :
        if mountpoint -q "$work/full"; then echo "Still mounted: $work/full" >&2; return 1; fi
    fi
    rm -rf "$work"
}
trap cleanup EXIT
home="$work/Offline User's 100%"
mkdir -m700 "$work"/{archive,runtime,tmp,run} "$home"
if [[ -f $archive.sha256 ]]; then (cd "$(dirname "$archive")" && sha256sum -c "$(basename "$archive").sha256"); fi
tar -xzf "$archive" -C "$work/archive" --strip-components=1
# The build ID is derived from the exact source archive, including desktop adapters.
# Check that the portal picker reached both the source distribution and the executable.
snapshot=$work/archive/share/doc/pondpilot/native-source.tar.gz
digest=$(sha256sum < "$snapshot")
[[ $(<"$work/archive/VERSION") == *"-native.${digest:0:12}" ]] ||
    { echo 'Build ID does not match the bundled source snapshot.' >&2; exit 1; }
tar -xOzf "$snapshot" native/desktop/picker.c > "$work/picker.c"
for file in "$work/picker.c" "$work/archive/bin/pondpilot"; do
    LC_ALL=C grep -aFq 'org.freedesktop.portal.FileChooser' "$file" ||
        { echo "Missing portal file picker in $file" >&2; exit 1; }
done
# Keep the bound X11 socket alive across restarts in the private namespace.
Xvfb -displayfd 3 -screen 0 1320x860x24 -nolisten tcp -noreset 3>"$work/display" > "$work/xvfb.log" 2>&1 &
xpid=$!
# A loaded machine can take many seconds. Its log also lists the display
# numbers it tried, which is not an error.
for _ in {1..750}; do [[ ! -s $work/display ]] && kill -0 "$xpid" 2>/dev/null || break; sleep 0.04; done
[[ -s $work/display ]] || { cat "$work/xvfb.log"; echo 'Xvfb did not start within 30 seconds.' >&2; exit 1; }
display=$(<"$work/display")
socket="/tmp/.X11-unix/X$display"
box=(bwrap --unshare-all --die-with-parent --new-session --clearenv --proc /proc --dev /dev
    --bind "$work" "$work" --chdir "$work/run" --ro-bind "$socket" "$socket"
    --symlink usr/bin /bin --setenv PATH /usr/bin:/bin --setenv LC_ALL C.UTF-8
    --setenv HOME "$home" --setenv XDG_DATA_HOME "$home/.local/share"
    --setenv XDG_STATE_HOME "$home/.local/state" --bind "$work/runtime" /runtime --setenv XDG_RUNTIME_DIR /runtime
    --setenv DISPLAY ":$display" --setenv TMPDIR "$work/tmp" --setenv VK_DRIVER_FILES "$driver")
for path in /usr/lib /usr/lib64 /lib /lib64 /usr/share /etc/{fonts,ld.so.cache,localtime,xdg,vulkan,ssl}; do
    [[ ! -e "$path" ]] || box+=(--ro-bind "$path" "$path")
done
# Also support a private, unpacked software driver outside the system prefix.
library=$(sed -nE 's/.*"library_path"[[:space:]]*:[[:space:]]*"([^"]*)".*/\1/p' "$driver")
for path in "$driver" "$library"; do
    if [[ "$path" == /* && "$path" != /usr/* ]]; then box+=(--ro-bind "$path" "$path"); fi
done
for tool in bash sh env grep sed awk sort tr head tail dirname cat cp mv rm mkdir rmdir ln realpath chmod gio flock \
            readlink mktemp sha256sum find xargs ldd sleep timeout touch cmp wc xdotool xprop sway swaymsg wtype jq desktop-file-validate \
            update-mime-database update-desktop-database rsvg-convert wl-copy wl-paste gsettings; do
    file=/usr/bin/$tool
    if [[ -x "$file" ]]; then box+=(--ro-bind "$file" "$file"); fi
done
if command -v xclip >/dev/null; then box+=(--ro-bind "$(command -v xclip)" /usr/bin/xclip); fi
cp "$(dirname "$0")/package-wayland.sh" "$work/"
if [[ $# == 1 || ${POND_INSTALLED_SCENARIO:-} == lifecycle ]]; then
    cp "$(dirname "$0")/activation-rename.sh" "$work/"
    if [[ -n ${POND_PREVIOUS_PACKAGE:-} ]]; then
        previous=$(realpath "$POND_PREVIOUS_PACKAGE")
        (cd "$(dirname "$previous")" && sha256sum -c "$(basename "$previous").sha256")
        mkdir "$work/previous"
        tar -xzf "$previous" -C "$work/previous" --strip-components=1
        if cmp -s "$work/archive/bin/pondpilot" "$work/previous/bin/pondpilot"; then
            echo 'The previous package must have a different PondPilot executable.' >&2
            exit 1
        fi
    fi
fi
if [[ $# == 1 ]]; then
    cp "$(dirname "$0")/package-session.sh" "$work/"
    "${box[@]}" /bin/bash "$work/package-session.sh" "$work" </dev/null
    exit
fi

# Prepare fixtures outside the sandbox. The installed app has no DuckDB
# CLI or compiler, and can only reach the loopback fixture inside its netns.
cli=$(command -v "${POND_DUCKDB_CLI:-duckdb}")
duck=(env -i HOME="$work" TMPDIR="$work/tmp" PATH=/usr/bin:/bin "$cli" -no-agent -init /dev/null -bail)
[[ $("${duck[@]}" --version) == 'v2.0.1 '* ]] || { echo 'Expected DuckDB CLI 2.0.1' >&2; exit 1; }
"${duck[@]}" "$work/run/rates.duckdb" -c \
    'CREATE TABLE prices(id BIGINT PRIMARY KEY, multiplier BIGINT); INSERT INTO prices VALUES (1,10),(2,20),(3,30);'
for offset in 0 10; do
    "${duck[@]}" "$work/run/service$offset.duckdb" -c \
        "CREATE TABLE fees AS SELECT i AS id, i + $offset AS amount FROM range(1,4) t(i);"
done
uv_path=$(uv run --offline --no-project --python /usr/bin/python3 python -c 'import os; print(os.environ["UV"])')
# D-Bus EXTERNAL authentication requires a user record. Give the sandbox
# its own identity without sharing accounts, machine ID or bus sockets.
printf "tester:x:%s:%s:Test user:%s:/bin/bash\n" "$UID" "$(id -g)" "$home" >"$work/passwd"
printf "tester:x:%s:\n" "$(id -g)" >"$work/group"
dbus-uuidgen >"$work/machine-id"
for file in passwd group machine-id; do box+=(--ro-bind "$work/$file" "/etc/$file"); done
box+=(--ro-bind "$uv_path" /usr/bin/uv --ro-bind "$(realpath /usr/bin/python3)" /usr/bin/python3)
for tool in dbus-daemon gdbus; do box+=(--ro-bind "$(command -v "$tool")" "/usr/bin/$tool"); done
if [[ -x /usr/libexec/at-spi2-registryd ]]; then
    box+=(--ro-bind /usr/libexec/at-spi2-registryd /usr/libexec/at-spi2-registryd)
fi
cp "$(dirname "$0")"/{installed.sh,workspace.py,coverage/installed_evidence.py} "$work/"
if [[ -n ${POND_INSTALLED_EVIDENCE:-} ]]; then
    # Keep the host evidence directory out of the sandbox. Only the fresh
    # case headers go in, and both displays must finish before exporting.
    cp "$POND_INSTALLED_EVIDENCE/request.json" "$work/"
    box+=(--ro-bind "$(command -v grim)" /usr/bin/grim)
fi
if [[ $pressure == true ]]; then
    # Attach a private disk image for an actual ENOSPC without passing a
    # FUSE device, mount helper or any host runtime directory into the app.
    [[ -w /dev/fuse ]] || { echo 'The disk pressure test needs a user-accessible /dev/fuse' >&2; exit 1; }
    mkdir "$work/full"
    truncate -s 16M "$work/full.img"
    mkfs.ext4 -q -m 0 -O ^has_journal -E "root_owner=$UID:$(id -g)" "$work/full.img"
    fuse2fs -f -s "$work/full.img" "$work/full" >"$work/fuse.log" 2>&1 &
    fs_pid=$!
    for _ in {1..100}; do mountpoint -q "$work/full" && break; sleep 0.05; done
    mountpoint -q "$work/full" || { cat "$work/fuse.log"; exit 1; }
    box+=(--bind "$work/full" "$work/full")
fi
if [[ $2 == --formats ]]; then
    # Host-only readers create the inputs and verify the finished outputs.
    reader=(uv run --no-project --python /usr/bin/python3 --with pyarrow==23.0.1
        --with openpyxl==3.1.5 --with markdown-it-py==4.0.0
        python -B "$(dirname "$0")/installed_formats.py")
    "${reader[@]}" --prepare "$work" "$cli"
    cp "$(dirname "$0")"/{installed_formats.py,installed_format_evidence.py} "$work/"
    "${box[@]}" /bin/bash "$work/installed.sh" "$work" x11 wayland </dev/null
    "${reader[@]}" --verify "$work" "$cli"
    if [[ -n ${POND_INSTALLED_EVIDENCE:-} ]]; then
        for mode in x11 wayland; do
            mkdir "$POND_INSTALLED_EVIDENCE/$mode"
            cp -R "$work/$mode-formats/evidence/." "$work/$mode-conversions/evidence/." "$POND_INSTALLED_EVIDENCE/$mode/"
        done
    fi
    exit
fi
cp "$(dirname "$0")"/{installed.py,remote.py,coverage/installed_overwrite.py} "$work/"
evidence_scenario=workflow
if [[ ${POND_INSTALLED_SCENARIO:-} == lifecycle ]]; then
    [[ -d $work/previous && -f $archive.sha256 && -f $work/request.json ]]
    [[ ! -e $POND_INSTALLED_EVIDENCE/x11 && ! -e $POND_INSTALLED_EVIDENCE/wayland ]]
    evidence_scenario=lifecycle
    sha256sum < "$archive" > "$work/archive.sha256"
    sha256sum < "$previous" > "$work/previous.sha256"
    cp "$(dirname "$0")"/{lifecycle.py,coverage/installed_provenance.py} "$work/"
elif [[ -n ${POND_INSTALLED_EVIDENCE:-} && ${POND_INSTALLED_SCENARIO:-} == sources ]]; then
    evidence_scenario=sources
    # The private GTK portal uses an isolated icon decoder.
    box+=(--ro-bind "$(command -v bwrap)" /usr/bin/bwrap)
    uv run --no-project --python /usr/bin/python3 --with pyarrow==23.0.1 --with openpyxl==3.1.5 \
        python -B "$(dirname "$0")/coverage/installed_sources.py" --prepare "$work" "$cli"
    cp "$(dirname "$0")"/coverage/{installed_sources.py,installed_source_web.py,installed_grid.py,installed_sql.py} "$work/"
elif [[ -n ${POND_INSTALLED_EVIDENCE:-} && ${POND_INSTALLED_SCENARIO:-} =~ ^(editor|bindings|clipboard|chart|schema|compare|settings|navigation|remote|workspace|session|access|library|readers)$ ]]; then
    evidence_scenario=$POND_INSTALLED_SCENARIO
    if [[ $evidence_scenario == workspace ]]; then
        # Stop the installed child at real filesystem publication boundaries.
        # The compiler and test source stay outside the private desktop.
        "${CC:-clang}" -std=c23 -Wall -Wextra -Werror -O2 -fPIC -shared \
            "$(dirname "$0")/workspace-crash.c" -ldl -o "$work/crash.so"
    elif [[ $evidence_scenario == session ]] && grep -Fq '"session.claim-failure"' "$POND_INSTALLED_EVIDENCE/session.json"; then
        "${CC:-clang}" -std=c23 -Wall -Wextra -Werror -O2 -fPIC -shared \
            "$(dirname "$0")/session-failure.c" -ldl -o "$work/session-failure.so"
    elif [[ $evidence_scenario == readers ]]; then
        uv run --offline --no-project --python /usr/bin/python3 \
            python -B "$(dirname "$0")/coverage/installed_readers.py" --prepare "$work" "$cli"
    elif [[ $evidence_scenario == access ]]; then
        cp "$(dirname "$0")/coverage/installed_sources.py" "$work/access_sources.py"
    elif [[ $evidence_scenario == library ]]; then
        box+=(--ro-bind "$(command -v bwrap)" /usr/bin/bwrap)
        cp "$(dirname "$0")/coverage/installed_sources.py" "$work/library_sources.py"
    elif [[ $evidence_scenario == schema ]]; then
        uv run --no-project --python /usr/bin/python3 --with pyarrow==23.0.1 --with openpyxl==3.1.5 \
            python -B "$(dirname "$0")/coverage/installed_schema.py" --prepare "$work" "$cli"
    elif [[ $evidence_scenario == navigation ]]; then
        box+=(--ro-bind "$(command -v bwrap)" /usr/bin/bwrap)
        cp "$(dirname "$0")/coverage/installed_sources.py" "$work/navigation_sources.py"
        if [[ -n ${POND_NAVIGATION_ORCA_ROOT:-} ]]; then
            box+=(--ro-bind "$POND_NAVIGATION_ORCA_ROOT" /opt/pond-orca)
        fi
    elif [[ $evidence_scenario == settings ]]; then
        box+=(--ro-bind /usr/bin/curl /usr/bin/curl --ro-bind /usr/bin/openssl /usr/bin/openssl)
    elif [[ $evidence_scenario == clipboard || $evidence_scenario == editor ]]; then
        box+=(--ro-bind "$(command -v bwrap)" /usr/bin/bwrap)
        box+=(--ro-bind /usr/bin/fcitx5 /usr/bin/fcitx5 --ro-bind /usr/bin/fcitx5-remote /usr/bin/fcitx5-remote)
        uv run --offline --no-project --python /usr/bin/python3 \
            python -B "$(dirname "$0")/coverage/installed_clipboard.py" --prepare "$work" "$cli"
        if [[ $evidence_scenario == editor ]]; then
            cp "$(dirname "$0")/coverage/installed_clipboard.py" "$work/"
            uv run --offline --no-project --python /usr/bin/python3 \
                python -B "$(dirname "$0")/coverage/installed_editor.py" --prepare "$work" "$cli"
        fi
    elif [[ $evidence_scenario == remote ]]; then
        uv run --offline --no-project --python /usr/bin/python3 \
            python -B "$(dirname "$0")/coverage/installed_remote.py" --prepare "$work" "$cli"
        # Only this isolated fixture namespace gets test trust roots. The
        # Quack server is a separate process, outside the application's PATH.
        box+=(--ro-bind "$work/remote-hosts" /etc/hosts --ro-bind "$work/remote-nsswitch" /etc/nsswitch.conf
              --ro-bind "$work/remote-ca.pem" "$(readlink -f /etc/ssl/certs/ca-certificates.crt)"
              --setenv SSL_CERT_FILE "$work/remote-ca.pem" --ro-bind "$cli" "$work/remote-server")
    fi
    if [[ $evidence_scenario == readers || $evidence_scenario == remote ]]; then
        cp "$(dirname "$0")/coverage/installed_provenance.py" "$work/"
    fi
    cp "$POND_INSTALLED_EVIDENCE/$evidence_scenario.json" "$(dirname "$0")"/coverage/{installed_"$evidence_scenario".py,installed_grid.py,installed_sql.py} "$work/"
elif [[ -n ${POND_INSTALLED_EVIDENCE:-} && ${POND_INSTALLED_SCENARIO:-} == grid ]]; then
    evidence_scenario=grid
    cp "$POND_INSTALLED_EVIDENCE/grid.json" "$(dirname "$0")"/coverage/{installed_grid.py,installed_sql.py} "$work/"
elif [[ -n ${POND_INSTALLED_EVIDENCE:-} && -f $POND_INSTALLED_EVIDENCE/sql.json ]]; then
    evidence_scenario=sql
    cp "$POND_INSTALLED_EVIDENCE/sql.json" "$(dirname "$0")"/coverage/{installed_sql.py,statements.tsv} "$work/"
    "${duck[@]}" "$work/run/approved.duckdb" -c \
        'CREATE TABLE probe AS SELECT 42 AS answer; CREATE TABLE items AS SELECT 1 AS id;'
fi
"${box[@]}" /bin/bash "$work/installed.sh" "$work" "${modes[@]}" </dev/null
if [[ -n ${POND_INSTALLED_EVIDENCE:-} ]]; then
    for mode in "${modes[@]}"; do
        [[ ! -e $POND_INSTALLED_EVIDENCE/$mode ]]
        cp -R "$work/$mode-$evidence_scenario/evidence" "$POND_INSTALLED_EVIDENCE/$mode"
        if [[ $evidence_scenario == workflow ]]; then
            cp -R "$work/$mode-interruption/evidence/export.overwrite" \
                "$work/$mode-crash/evidence/release.crash" "$POND_INSTALLED_EVIDENCE/$mode/"
        fi
    done
fi
