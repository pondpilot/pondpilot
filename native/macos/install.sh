#!/bin/bash
# User-local installation. Only manage verified app bundles. Workspace files
# and the optional, separately licensed connector live outside both bundles.
set -euo pipefail
export LC_ALL=C
umask 077
source_app=$(cd "$(dirname "$0")" && pwd)/PondPilot.app
apps=${HOME:?}/Applications
app=$apps/PondPilot.app
previous=$apps/.PondPilot.previous
lock=$apps/.PondPilot.installing
checksums=Contents/Resources/SHA256SUMS

fail() {
    echo "$*" >&2
    exit 1
}

exists() { [[ -e $1 || -L $1 ]]; }

verify() (
    [[ ! -L $1 && -d $1 ]] && cd "$1" || exit 1
    [[ -f $checksums && -x Contents/MacOS/pondpilot && -x Contents/MacOS/resvg &&
       -s Contents/Frameworks/libduckdb.dylib && -s Contents/Resources/docs/VERSION ]] || exit 1
    [[ -z $(find . ! -type d ! -type f -print) ]] || exit 1
    # Reject unlisted files, duplicate names, parent traversal and absolute
    # paths before shasum opens anything or an older release can be removed.
    if grep -Ev '^[0-9a-f]{64}  Contents/[A-Za-z0-9_./+-]+$' "$checksums" ||
        grep -E '(^|/)\.\.?(/|$)' "$checksums"; then exit 1; fi
    local expected actual
    expected=$(cut -c 67- "$checksums" | sort)
    actual=$(find . -type f ! -path "./$checksums" -print | cut -c 3- | sort)
    [[ $expected == "$actual" ]] || exit 1
    shasum -a 256 -c "$checksums" >/dev/null
)

connector() {
    local file=motherduck.duckdb_extension
    local dir="$HOME/Library/Application Support/PondPilot/extensions/v2.0.1/osx_arm64"
    local digest='@PLUGIN_SHA256@' compressed='@PLUGIN_GZ_SHA256@'
    mkdir -p "$dir"
    if exists "$dir/$file"; then
        [[ ! -L "$dir/$file" && -f "$dir/$file" ]] || fail 'Unexpected MotherDuck destination.'
        printf '%s  %s\n' "$digest" "$dir/$file" | shasum -a 256 -c - || fail 'Preserve the existing MotherDuck file first.'
        return
    fi
    curl -fsSL --proto '=https' --proto-redir '=https' --retry 2 \
        "https://extensions.duckdb.org/v2.0.1/osx_arm64/$file.gz" -o "$lock/plugin.gz"
    printf '%s  %s\n' "$compressed" "$lock/plugin.gz" | shasum -a 256 -c -
    gzip -dc "$lock/plugin.gz" > "$lock/plugin"
    printf '%s  %s\n' "$digest" "$lock/plugin" | shasum -a 256 -c -
    ln "$lock/plugin" "$dir/$file"
}

action=${1:---install}
if (( $# > 1 )); then fail 'Expected one installer action.'; fi
case $action in
    --check|--install)
        verify "$source_app" || fail 'Package verification failed.'
        if [[ $action == --check ]]; then echo 'Package verified.'; exit 0; fi ;;
    --uninstall|--rollback|--motherduck) ;;
    *) fail 'Usage: ./install.sh [--check|--install|--rollback|--uninstall|--motherduck]' ;;
esac

mkdir -p "$apps"
mkdir "$lock" 2>/dev/null || fail "Another install is active or interrupted. Inspect $lock before retrying."
cleanup() {
    local status=$?
    trap - EXIT
    if (( status != 0 )); then
        if exists "$lock/active" && ! exists "$app"; then mv "$lock/active" "$app"; fi
        if exists "$lock/old" && ! exists "$previous"; then mv "$lock/old" "$previous"; fi
        if exists "$lock/active" || exists "$lock/old"; then
            echo "An interrupted update left a recovery copy in $lock." >&2
            exit "$status"
        fi
    fi
    rm -rf "$lock"
    exit "$status"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
for dir in "$app" "$previous"; do
    if exists "$dir" && ! verify "$dir"; then fail "Refusing to replace unverified files in $dir."; fi
done
case $action in
    --install)
        if exists "$app" && cmp -s "$app/$checksums" "$source_app/$checksums"; then
            echo 'This build is already installed.'
            exit 0
        fi
        cp -pR "$source_app" "$lock/new"
        verify "$lock/new" || fail 'The staged copy is incomplete.'
        if exists "$app"; then
            if exists "$previous"; then mv "$previous" "$lock/old"; fi
            mv "$app" "$lock/active"
        fi
        mv "$lock/new" "$app"
        if exists "$lock/active"; then mv "$lock/active" "$previous"; fi
        echo "Installed $app" ;;
    --rollback)
        [[ -d $app && -d $previous ]] || fail 'No previous build is available.'
        mv "$app" "$lock/active"
        mv "$previous" "$app"
        mv "$lock/active" "$previous"
        echo "Restored $app" ;;
    --uninstall)
        if exists "$app"; then mv "$app" "$lock/active"; fi
        if exists "$previous"; then mv "$previous" "$lock/old"; fi
        echo 'Removed the app and rollback copy. Workspace and user data retained.' ;;
    --motherduck) connector ;;
esac
