#!/usr/bin/env bash
# Called by package.sh --workflow or --formats inside its private network and display sessions.
set -euo pipefail
work=$1
shift
[[ $HOME == "$work/Offline User's 100%" && $PWD == "$work/run" && $XDG_RUNTIME_DIR == /runtime ]]
[[ $(wc -l < /proc/net/route) == 1 && -z ${WAYLAND_DISPLAY:-} ]]
for command in blood cc clang gcc duckdb; do
    if command -v "$command"; then echo "Unexpected runtime tool $command" >&2; exit 1; fi
done
"$work/archive/install.sh"
mkdir "$work/bin"
ln -s "$HOME/.local/bin/pondpilot" "$work/bin/pondpilot"
export XDG_SESSION_TYPE=x11 GDK_BACKEND=x11
export GSETTINGS_BACKEND=memory GIO_USE_VFS=local MESA_VK_WSI_DEBUG=sw LP_NUM_THREADS=4 XMODIFIERS=@im=none
export AT_SPI_BUS_ADDRESS=unix:path=/runtime/a11y.sock DBUS_SESSION_BUS_ADDRESS=unix:path=/runtime/bus

cleanup() {
    local pid
    for pid in $(jobs -pr); do kill "$pid" 2>/dev/null || :; done
    wait || :
    if (( $1 )); then tail -n 25 "$work/run"/*.log "$PWD"/*.log >&2 || :; fi
}
trap 'cleanup "$?"' EXIT

# No service activation, portals or desktop processes from the user's session.
cat >bus.conf <<'EOF'
<busconfig>
 <type>session</type>
 <listen>unix:tmpdir=/runtime</listen>
 <auth>EXTERNAL</auth>
 <policy context="default">
  <allow send_destination="*" eavesdrop="true"/>
  <allow eavesdrop="true"/>
  <allow own="*"/>
 </policy>
</busconfig>
EOF
for socket in bus a11y.sock; do
    dbus-daemon --config-file="$PWD/bus.conf" --address="unix:path=/runtime/$socket" --nofork --nopidfile \
        >"$socket.log" 2>&1 &
    for _ in {1..100}; do [[ ! -S /runtime/$socket ]] || break; sleep 0.05; done
    [[ -S /runtime/$socket ]]
done
registry=/usr/lib/at-spi2-registryd
if [[ ! -x $registry ]]; then registry=/usr/libexec/at-spi2-registryd; fi
"$registry" >registry.log 2>&1 &
gdbus wait --address "$AT_SPI_BUS_ADDRESS" --timeout 5 org.a11y.atspi.Registry
# shellcheck source=tests/package-wayland.sh
source "$work/package-wayland.sh"
scenarios=(simultaneous open-with interruption crash workflow)
runner=installed.py
limit=180
if [[ -f $work/lifecycle.py ]]; then
    scenarios=(lifecycle)
    runner=lifecycle.py
    limit=480
elif [[ -f $work/installed_formats.py ]]; then
    scenarios=(formats conversions)
    runner=installed_formats.py
    limit=1200
elif [[ -f $work/installed_sources.py ]]; then
    scenarios=(sources)
    runner=installed_sources.py
    limit=1800
elif [[ -f $work/grid.json ]]; then
    scenarios=(grid)
    runner=installed_grid.py
    limit=1800
elif [[ -f $work/sql.json ]]; then
    scenarios=(sql)
    runner=installed_sql.py
    limit=1200
else
    for suite in editor bindings clipboard chart schema compare settings navigation remote workspace session access library readers; do
        if [[ -f $work/installed_$suite.py ]]; then
            scenarios=("$suite")
            runner=installed_$suite.py
            limit=1800
            break
        fi
    done
fi
for mode; do
    if [[ $mode == wayland ]]; then
        export XDG_SESSION_TYPE=wayland GDK_BACKEND=wayland
        start_wayland "$work" 1360x1440
    fi
    for scenario in "${scenarios[@]}"; do
        mkdir "$work/$mode-$scenario"
        cd "$work/$mode-$scenario"
        cp "$work/run"/*.duckdb .
        export XDG_STATE_HOME="$PWD/state"
        echo "Checking installed PondPilot $scenario on $mode"
        args=()
        case $scenario in
            simultaneous|open-with|interruption|crash|formats|conversions|lifecycle) args+=("--$scenario") ;;
        esac
        timeout -k 5 "$limit" uv run --offline --no-project --python /usr/bin/python3 python -B -u "$work/$runner" "${args[@]}"
        find "$PWD" -type f \( -name '*.csv' -o -name '*.sql' -o -name '*.zip' -o -name '*.duckdb' \
            -o -name 'exported.*' -o -name workspace.json -o -name pondpilot.db \) -exec sha256sum {} + >>"$work/preserved"
    done
done
"$HOME/.local/bin/pondpilot-manage" --uninstall
sha256sum --check --quiet "$work/preserved"
