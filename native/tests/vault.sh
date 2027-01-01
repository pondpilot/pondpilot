#!/usr/bin/env bash
# Uses a password store that exists only for this test, never the one of the user.
set -euo pipefail
cd "$(dirname "$0")/.."
dir=$(mktemp -d "${TMPDIR:?}/pondpilot-vault.XXXXXXXX")
trap 'rm -rf "$dir"' EXIT
mkdir -m 700 "$dir/home" "$dir/run"
flags=(-std=c23 -Wall -Wextra -Werror tests/vault.c app/vault.c -o "$dir/check")
if [[ $(uname -s) == Darwin ]]; then
    # This changes the default keychain, which nobody wants on their own Mac.
    [[ ${CI:-} == true ]] || { echo 'Runs on a Mac only in CI.' >&2; exit 2; }
    clang "${flags[@]}" -framework Security -framework CoreFoundation
    export HOME="$dir/home"
    mkdir -p "$HOME/Library/Preferences" "$HOME/Library/Keychains"
    security create-keychain -p throwaway "$HOME/Library/Keychains/test.keychain-db"
    security default-keychain -s "$HOME/Library/Keychains/test.keychain-db"
    security list-keychains -s "$HOME/Library/Keychains/test.keychain-db"
    security unlock-keychain -p throwaway "$HOME/Library/Keychains/test.keychain-db"
    "$dir/check"
    exit
fi
clang "${flags[@]}" -pthread
env -i HOME="$dir/home" XDG_RUNTIME_DIR="$dir/run" PATH=/usr/bin:/bin timeout 30 dbus-run-session -- bash -c '
    printf throwaway | gnome-keyring-daemon --unlock --components=secrets >/dev/null 2>&1
    "$1"' _ "$dir/check"
