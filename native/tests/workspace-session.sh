#!/usr/bin/env bash
# Only run through workspace.sh under env -i and dbus-run-session.
set -euo pipefail
ulimit -c 0
[[ $HOME == "$PWD/home" && $XDG_RUNTIME_DIR == "$PWD/run" && $XDG_STATE_HOME == "$PWD/state" ]]
[[ -z ${DISPLAY:-} && -z ${WAYLAND_DISPLAY:-} && -z ${AT_SPI_BUS_ADDRESS:-} ]]
cleanup() {
    local pid
    for pid in $(jobs -pr); do kill "$pid" 2>/dev/null || :; done
    wait || :
}
trap cleanup EXIT

if [[ $XDG_SESSION_TYPE == wayland || -n $POND_PERF_GPU ]]; then
    renderer=pixman
    if [[ -n $POND_PERF_GPU ]]; then
        renderer=gles2
        export WLR_RENDER_DRM_DEVICE=$POND_PERF_GPU
    fi
    printf 'xwayland disable\nswaybg_command -\noutput * resolution 1400x930\nseat seat0 fallback true\ndefault_border none\n' >sway.conf
    WLR_BACKENDS=headless WLR_RENDERER=$renderer WLR_HEADLESS_OUTPUTS=1 WLR_LIBINPUT_NO_DEVICES=1 \
        sway -c "$PWD/sway.conf" >sway.log 2>&1 &
    for _ in {1..150}; do
        way=("$XDG_RUNTIME_DIR"/wayland-?)
        sock=("$XDG_RUNTIME_DIR"/sway-ipc.*.sock)
        if [[ -S ${way[0]} && -S ${sock[0]} ]]; then break; fi
        sleep 0.05
    done
    [[ -S ${way[0]} && -S ${sock[0]} ]]
    export SWAYSOCK="${sock[0]}" WAYLAND_DISPLAY="${way[0]##*/}"
    # Bind a virtual keyboard before the app enumerates seats.
    wtype -s 300000 -k Shift_L >wtype.log 2>&1 &
    if [[ $2 == performance && $XDG_SESSION_TYPE == wayland ]]; then
        # Keep a physical pointer equivalent bound for the scroll test.
        mkfifo pointer
        exec 7<>pointer
        ../bin/pointer "${way[0]}" scroll <&7 >pointer.log 2>&1 &
        for _ in {1..100}; do grep -qx ready pointer.log && break; sleep 0.05; done
        grep -qx ready pointer.log
    fi
fi
if [[ $XDG_SESSION_TYPE == x11 ]]; then
    if [[ -n $POND_PERF_GPU ]]; then
        Xwayland -geometry 1400x930 -displayfd 3 -nolisten tcp -noreset 3>display >xwayland.log 2>&1 &
        unset WAYLAND_DISPLAY
    else
        Xvfb -screen 0 1400x930x24 -displayfd 3 -nolisten tcp -noreset 3>display >xvfb.log 2>&1 &
        export MESA_VK_WSI_DEBUG=sw
    fi
    for _ in {1..150}; do [[ -s display ]] && break; sleep 0.05; done
    [[ -s display ]]
    DISPLAY=":$(<display)"
    export DISPLAY XMODIFIERS=@im=none
fi

export AT_SPI_BUS_ADDRESS="unix:path=$PWD/a11y.sock"
dbus-daemon --session --address="$AT_SPI_BUS_ADDRESS" --nofork --nopidfile >bus.log 2>&1 &
for _ in {1..100}; do [[ -S a11y.sock ]] && break; sleep 0.05; done
registry=/usr/lib/at-spi2-registryd
if [[ ! -x $registry ]]; then registry=/usr/libexec/at-spi2-registryd; fi
[[ -x $registry ]] || { echo 'Missing at-spi2-registryd' >&2; exit 1; }
"$registry" >registry.log 2>&1 &
gdbus wait --address "$AT_SPI_BUS_ADDRESS" --timeout 5 org.a11y.atspi.Registry
if [[ ! -L ../bin/pondpilot ]]; then export LD_LIBRARY_PATH=$PWD/../lib; fi
if [[ -f ../request.json && $2 == performance ]]; then export PYTHONPATH="$1/tests/coverage"; fi
uv run --offline --no-project --python /usr/bin/python3 python -B -u "$1/tests/$2.py"
