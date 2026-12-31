#!/usr/bin/env bash
# Fetch build inputs by digest.
matches_digest() {
    local check
    if command -v sha256sum >/dev/null; then check=$(sha256sum < "$2"); else check=$(shasum -a 256 < "$2"); fi
    [[ ${check%% *} == "$1" ]]
}

fetch_checked() {
    local url=$1 digest=$2 dst=$3
    if [[ -f "$dst" ]] && matches_digest "$digest" "$dst"; then return; fi
    local part
    mkdir -p "$(dirname "$dst")"
    part=$(mktemp "${TMPDIR:?Set TMPDIR to a disk-backed location}/pondpilot-fetch.XXXXXXXX")
    if ! curl -fsSL --retry 2 --proto '=https' --proto-redir '=https' "$url" -o "$part" ||
       ! matches_digest "$digest" "$part"; then
        rm -f "$part"
        echo "Failed to fetch or verify $url" >&2
        return 1
    fi
    chmod 644 "$part"
    mv "$part" "$dst"
}
