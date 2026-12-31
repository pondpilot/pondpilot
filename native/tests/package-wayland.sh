#!/usr/bin/env bash
# Sourced by the private package test sessions, each with its own runtime dir.
start_wayland() {
    local work=$1 way sock
    unset DISPLAY XMODIFIERS MESA_VK_WSI_DEBUG
    printf 'xwayland disable\noutput * resolution %s\nseat seat0 fallback true\ndefault_border none\n' "$2" > "$work/sway.conf"
    WLR_BACKENDS=headless WLR_RENDERER=pixman WLR_HEADLESS_OUTPUTS=1 WLR_LIBINPUT_NO_DEVICES=1 \
        sway -c "$work/sway.conf" > "$work/sway.log" 2>&1 &
    compositor=$!
    for _ in {1..150}; do
        way=("$XDG_RUNTIME_DIR"/wayland-*)
        sock=("$XDG_RUNTIME_DIR"/sway-ipc.*.sock)
        if [[ -S ${way[0]} && -S ${sock[0]} ]]; then break; fi
        kill -0 "$compositor" 2>/dev/null || break
        sleep 0.05
    done
    [[ -S ${way[0]} && -S ${sock[0]} ]] || { cat "$work/sway.log"; exit 1; }
    export SWAYSOCK="${sock[0]}" WAYLAND_DISPLAY="${way[0]##*/}"
    # Hold a virtual keyboard on the seat before the application binds it.
    wtype -s 2700000 -k Shift_L > "$work/keys.log" 2>&1 &
    keys=$!
    kill -0 "$keys"
}
