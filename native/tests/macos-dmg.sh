#!/usr/bin/env bash
# Check what a user downloads: the image, the app on it, and that the hardened
# runtime still lets DuckDB load its own extensions.
set -euo pipefail
[[ $# == 2 && $1 == *.dmg ]] || { echo 'Usage: bash tests/macos-dmg.sh /path/to/PondPilot.dmg TEAM_ID' >&2; exit 2; }
work=$(mktemp -d "${TMPDIR:?}/pondpilot-dmg.XXXXXXXX")
pid=
cleanup() {
    [[ -z $pid ]] || kill "$pid" 2>/dev/null || :
    hdiutil detach "$work/image" -quiet 2>/dev/null || :
    rm -rf "$work"
}
trap cleanup EXIT
xcrun stapler validate "$1"
mkdir "$work/image" "$work/home" "$work/state"
hdiutil attach "$1" -readonly -nobrowse -noautoopen -mountpoint "$work/image" -quiet
[[ $(readlink "$work/image/Applications") == /Applications ]]
ditto "$work/image/PondPilot.app" "$work/PondPilot.app"
app=$work/PondPilot.app
xcrun stapler validate "$app"
codesign --verify --deep --strict "$app"
codesign --display --verbose=4 "$app" 2>&1 | grep -Fx "TeamIdentifier=$2"
spctl --assess --type execute --verbose=4 "$app"

env -i HOME="$work/home" XDG_STATE_HOME="$work/state" TMPDIR="$work" PATH=/usr/bin:/bin LANG=en_US.UTF-8 \
    "$app/Contents/MacOS/pondpilot" --headless-render "$work/frame.png" --frames 100000 \
    "$app/Contents/Resources/sample-data/regional_sales_metrics_2024.csv" > "$work/log" 2>&1 &
pid=$!
for _ in {1..150}; do
    loaded=$(lsof -a -p "$pid" -d txt -Fn 2>/dev/null | grep -Eo '(httpfs|avro)\.duckdb_extension$' | sort -u | paste -sd ' ' - || :)
    [[ $loaded != 'avro.duckdb_extension httpfs.duckdb_extension' ]] || { echo "Loaded $loaded"; exit; }
    kill -0 "$pid" 2>/dev/null || break
    sleep 0.2
done
cat "$work/log" >&2
echo "The signed app did not load both extensions. Loaded: ${loaded:-none}" >&2
exit 1
