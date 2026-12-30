#!/usr/bin/env bash
# Invoked by desktop.sh under env -i and dbus-run-session.
set -euo pipefail
ulimit -c 0
mode=$1
bin=$2
[[ $HOME == "$PWD/home" && $XDG_RUNTIME_DIR == "$PWD/run" && -z ${DISPLAY:-} && -z ${WAYLAND_DISPLAY:-} ]]
cleanup() {
    local pid
    for pid in $(jobs -pr); do kill "$pid" 2>/dev/null || :; done
    wait || :
}
trap cleanup EXIT
await_log() {
    for _ in {1..150}; do
        if grep -Fq "$2" "$1" 2>/dev/null; then return; fi
        sleep 0.05
    done
    echo "Missing '$2' in $1" >&2
    exit 1
}

if [[ $mode == x11 ]]; then
    Xvfb -screen 0 1280x720x24 -displayfd 3 -nolisten tcp -noreset 3>display >xvfb.log 2>&1 &
    await_log display ''
    DISPLAY=":$(<display)"
    export DISPLAY MESA_VK_WSI_DEBUG=sw XMODIFIERS=@im=fcitx
    addons=xcb,xim
    # Exercise the real Settings portal separately from the in-memory backend.
    export GSETTINGS_BACKEND=keyfile
    mkdir -p "$HOME/.config/xdg-desktop-portal"
    printf '[preferred]\ndefault=none\norg.freedesktop.impl.portal.Settings=gtk\n' >"$HOME/.config/xdg-desktop-portal/portals.conf"
    dbus-update-activation-environment DISPLAY GSETTINGS_BACKEND
    gsettings set org.gnome.desktop.interface color-scheme prefer-dark
    GSETTINGS_BACKEND=memory "$bin/theme" >theme.log 2>&1 & theme=$!
    await_log theme.log 'portal dark'
    gsettings set org.gnome.desktop.interface color-scheme prefer-light
    wait "$theme"
    grep -Fx 'portal light' theme.log
else
    printf 'xwayland disable\noutput * resolution 1280x720\nseat seat0 fallback true\ndefault_border none\n' >sway.conf
    WLR_BACKENDS=headless WLR_RENDERER=gles2 WLR_HEADLESS_OUTPUTS=1 WLR_LIBINPUT_NO_DEVICES=1 \
        WLR_RENDER_DRM_DEVICE="${WLR_RENDER_DRM_DEVICE:-/dev/dri/renderD128}" sway -c "$PWD/sway.conf" >sway.log 2>&1 &
    for _ in {1..150}; do
        way=("$XDG_RUNTIME_DIR"/wayland-?)
        sock=("$XDG_RUNTIME_DIR"/sway-ipc.*.sock)
        if [[ -S ${way[0]} && -S ${sock[0]} ]]; then break; fi
        sleep 0.05
    done
    [[ -S ${way[0]} && -S ${sock[0]} ]]
    export SWAYSOCK="${sock[0]}" WAYLAND_DISPLAY="${way[0]##*/}"
    # Hold a keyboard and pointer on the seat before the clients bind.
    wtype -s 65000 -k Shift_L >wtype.log 2>&1 &
    mkfifo pointer
    exec 7<>pointer
    "$bin/pointer" "${way[0]}" <&7 >pointer.log 2>&1 & pointer=$!
    await_log pointer.log ready
    addons=wayland,waylandim
fi

# Exercise the exact common UI text boundary with a second toolkit owning
# each side in turn. Follow the oversize rejection with a small direct transfer.
"$bin/ownership" "$mode"
mkfifo clip-control
exec 8<>clip-control
XMODIFIERS=@im=none "$bin/host" clipboard <&8 >clip-host.log 2>&1 & host=$!
await_log clip-host.log ready
if [[ $mode == x11 ]]; then
    target=$(xdotool search --sync --onlyvisible --name '^PondDropTarget$')
    xdotool windowfocus "$target"
else
    wtype -k Shift_L
fi
read_from_gtk() {
    local provider=$1 command=$2 bytes log sender
    bytes=$(wc -c <clip.txt)
    log=clip-$provider-$bytes.log
    "$bin/clipboard" "$provider" >"$log" 2>&1 & sender=$!
    await_log "$log" ready
    if [[ $mode == wayland ]]; then swaymsg -q '[title="^PondDropTarget$"] focus'; fi
    sleep 0.15
    printf '%s' "$command" >&8
    await_log clip-host.log "$command $bytes"
    if [[ $command == t ]]; then await_log "$log" sending; fi
    grep -Fxq sending "$log"
    # A late reply can close the GTK process when the requestor is gone.
    if [[ $command == t ]]; then kill "$sender" 2>/dev/null || :; else kill "$sender"; fi
    wait "$sender" || :
}
# The deadline starts at conversion, after GTK has advertised its targets.
# Accept a slow owner, reject a stalled one and accept the next selection.
printf 'SELECT 73 AS marker' >clip.txt
read_from_gtk delayed r
read_from_gtk stalled t
printf 'SELECT 83 AS replacement' >clip.txt
read_from_gtk write r
for size in 4194305 67108864 67108865 521; do
    { printf 'A🦆'; head -c "$((size - 9))" /dev/zero | tr '\000' Q; printf '中Z'; } >clip.txt
    printf w >&8
    await_log clip-host.log "w $size"
    if ((size <= 67108864)); then
        timeout 12 "$bin/clipboard" read
        if [[ $mode == wayland ]]; then
            swaymsg -q '[title="^PondDropTarget$"] focus'
            wl-paste --type 'text/plain;charset=utf-8' --no-newline | cmp clip.txt -
        fi
    fi
    read_from_gtk write r
done
# An HTML request needs INCR on X11 and several pipe writes on Wayland.
# The same selection must still paste pristine SQL into a text-only peer.
printf "SELECT '<🦆&>' AS name;\n" >clip.txt
{ printf '<pre>'; head -c 1048576 /dev/zero | tr '\000' Q; printf '&lt;🦆&amp;&gt;</pre>'; } >clip.html
printf h >&8
await_log clip-host.log "h $(wc -c <clip.txt)"
timeout 12 "$bin/clipboard" read-rich
if [[ $mode == wayland ]]; then
    swaymsg -q '[title="^PondDropTarget$"] focus'
    wl-paste --type 'text/html' --no-newline | cmp clip.html -
fi
printf 'ordinary copy' >clip.txt
printf w >&8
await_log clip-host.log "w $(wc -c <clip.txt)"
timeout 12 "$bin/clipboard" read-plain
printf q >&8
wait "$host"
exec 8>&-
rm clip.txt clip.html clip-control
echo "$mode clipboard HTML, plain text, paste, 64 MiB limit and recovery passed"
echo "$mode delayed clipboard conversion, stalled owner and subsequent paste passed"

export AT_SPI_BUS_ADDRESS="unix:path=$PWD/a11y.sock"
dbus-daemon --session --address="$AT_SPI_BUS_ADDRESS" --nofork --nopidfile >bus.log 2>&1 &
for _ in {1..100}; do [[ -S a11y.sock ]] && break; sleep 0.05; done
registry=/usr/lib/at-spi2-registryd
if [[ ! -x $registry ]]; then registry=/usr/libexec/at-spi2-registryd; fi
"$registry" >registry.log 2>&1 &
gdbus wait --address "$AT_SPI_BUS_ADDRESS" --timeout 5 org.a11y.atspi.Registry

mkdir -p "$HOME/.config/fcitx5/conf"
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
fcitx5 -D --disable=all --enable=keyboard,dbus,hangul,"$addons" >fcitx.log 2>&1 &
gdbus wait --session --timeout 5 org.fcitx.Fcitx5
env -u NO_AT_BRIDGE G_DEBUG=fatal-criticals "$bin/host" >host.log 2>&1 & host=$!
await_log host.log ready
if [[ $mode == x11 ]]; then
    target=$(xdotool search --sync --onlyvisible --name '^PondDropTarget$')
    grep -Fxq "parent x11:$(printf '%x' "$target")" host.log
    xdotool windowfocus "$target"
else
    grep -Eq '^parent wayland:.+$' host.log
fi
sleep 0.3
"$bin/access"
await_log host.log 'action 1 fedcba9876543210'
grep -Fxq 'action 2 fedcba9876543210' host.log

fcitx5-remote -s hangul
sleep 0.3
[[ $(fcitx5-remote -n) == hangul ]]
# Wait for each preedit before sending the next key. Composition updates
# can be coalesced if the host hasn't read the previous preedit yet.
compose_key() {
    if [[ $mode == x11 ]]; then
        xdotool key "$1"
    else
        wtype -k "$1"
    fi
    await_log host.log "$2"
}
compose_key r 'preedit ㄱ'
compose_key k 'preedit 가'
compose_key space 'commit 가'
grep -Fxq 'preedit ㄱ' host.log
grep -Fxq 'preedit 가' host.log
fcitx5-remote -s keyboard-us
# Preserve shifted punctuation as a shortcut plus a Shift modifier. A
# plain shifted key still emits the translated character with an active IME.
if [[ $mode == x11 ]]; then
    xdotool key --delay 80 alt+q ctrl+shift+bracketleft ctrl+shift+bracketright \
        ctrl+shift+backslash ctrl+shift+1 alt+shift+period alt+shift+i alt+z shift+bracketleft
else
    wtype -M alt -k q -m alt -M ctrl -M shift -k bracketleft -k bracketright \
        -k backslash -k 1 -m ctrl -M alt -k period -k i -m shift -k z -m alt -k braceleft
fi
for chord in '113 mods 4' '91 mods 3' '93 mods 3' '92 mods 3' '49 mods 3' '46 mods 6' '105 mods 6' '122 mods 4'; do
    await_log host.log "key $chord"
done
await_log host.log 'text 123'
if grep -Eq '^text (113|62|105|73|122)$' host.log; then echo 'An Alt shortcut inserted text'; exit 1; fi

# On Wayland, GTK 3's drag source stops serving its own clipboard after a
# drop. Keep a separate owner alive while the same data device receives both.
if [[ $mode == wayland ]]; then
    wl-copy --foreground --type 'text/plain;charset=utf-8' 'Clipboard 🦆' >clipboard.log 2>&1 &
fi
mkdir 'Folder démo'
printf 'name,id\nSample,1\n' >'test #.csv'
"$bin/source" "$PWD/Folder démo" "$PWD/test #.csv" >source.log 2>&1 &
await_log source.log ready
sleep 0.3
if [[ $mode == x11 ]]; then
    source_id=$(xdotool search --sync --onlyvisible --name '^PondDragSource$')
    xdotool windowmove "$source_id" 850 0 windowfocus "$target"
    xdotool mousemove 100 100 click 3 click 2 click 1 click 7
fi
for drag in 1 2; do
    if [[ $mode == x11 ]]; then
        xdotool mousemove 950 100 mousedown 1 sleep 0.1 mousemove 920 100 sleep 0.2 \
            mousemove 780 100 sleep 0.2 mousemove 480 100 sleep 0.2 mousemove 320 100 sleep 0.2 mouseup 1
    else
        printf g >&7
    fi
    await_log source.log "done $drag"
done
if [[ $mode == x11 ]]; then
    xdotool windowfocus "$target" key ctrl+q
else
    wait "$pointer"
    swaymsg -q '[title="^PondDropTarget$"] focus'
    wtype -M ctrl -k q -m ctrl
fi
await_log host.log closed
wait "$host"
fcitx5-remote -e
[[ $(grep -Fxc 'action 1 fedcba9876543210' host.log) == 1 ]]
[[ $(grep -Fxc 'commit 가' host.log) == 1 ]]
grep -Eq '^scroll -[1-9][0-9]* 0$' host.log
diff -u <(printf '%s\n' 'down 1 mods 0' 'up 1 mods 0' 'down 2 mods 0' 'up 2 mods 0' \
    'down 0 mods 0' 'up 0 mods 0' "drop $PWD/Folder démo" "drop $PWD/test #.csv" "drop $PWD/test #.csv") \
    <(grep -E '^(down|up|drop) ' host.log)
echo "$mode input, file and directory transfer, clipboard and shutdown passed"
