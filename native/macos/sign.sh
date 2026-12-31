#!/usr/bin/env bash
# Sign, notarize and staple a tested package, and put it on a disk image.
# The certificate has to be in an unlocked keychain already.
set -euo pipefail
if [[ $# != 2 || $1 != *.zip || $2 != *.dmg || $(uname -sm) != 'Darwin arm64' ]]; then
    echo 'Usage on Apple Silicon: bash macos/sign.sh /path/to/pondpilot-macos-arm64.zip /path/to/PondPilot.dmg' >&2
    exit 2
fi
: "${APPLE_TEAM_ID:?}" "${APPLE_ID:?}" "${APPLE_APP_SPECIFIC_PASSWORD:?}"
source=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
dest=$(cd "$(dirname "$2")" && pwd)/$(basename "$2")
here=$(cd "$(dirname "$0")" && pwd)
stage=$(mktemp -d "${TMPDIR:?}/pondpilot-sign.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT

identity=$(security find-identity -v -p codesigning |
    awk -v team="($APPLE_TEAM_ID)" '/Developer ID Application/ && index($0, team) {print $2; exit}')
[[ -n $identity ]] || { echo "No Developer ID Application certificate for team $APPLE_TEAM_ID." >&2; exit 1; }

notarize() {
    local result=$stage/notary.json id status
    local account=(--apple-id "$APPLE_ID" --password "$APPLE_APP_SPECIFIC_PASSWORD" --team-id "$APPLE_TEAM_ID")
    # The status decides, so that a refusal still gets to its log.
    xcrun notarytool submit "$1" "${account[@]}" --wait --timeout 30m --output-format json > "$result" || :
    id=$(plutil -extract id raw -o - "$result") || { cat "$result" >&2; return 1; }
    status=$(plutil -extract status raw -o - "$result")
    echo "Notarization of $(basename "$1"): $status ($id)"
    # Also after a success. Apple lists what it will refuse in the future.
    xcrun notarytool log "$id" "${account[@]}" || :
    [[ $status == Accepted ]]
}

ditto -x -k "$source" "$stage/package"
mkdir "$stage/image"
app=$stage/image/PondPilot.app
mv "$stage/package/PondPilot/PondPilot.app" "$app"
# Signing changes the program files. The seal of the bundle replaces this list.
rm "$app/Contents/Resources/SHA256SUMS"
sign=(codesign --force --timestamp --options runtime --sign "$identity")
for library in "$app"/Contents/Frameworks/*; do "${sign[@]}" "$library"; done
"${sign[@]}" "$app/Contents/MacOS/resvg"
"${sign[@]}" --entitlements "$here/entitlements.plist" "$app"

codesign --verify --deep --strict --verbose=2 "$app"
details=$(codesign --display --verbose=4 "$app" 2>&1)
grep -Fxq "TeamIdentifier=$APPLE_TEAM_ID" <<< "$details" || { echo 'Signed by the wrong team.' >&2; exit 1; }
grep -Eq 'flags=.*\(.*runtime.*\)' <<< "$details" || { echo 'The hardened runtime is off.' >&2; exit 1; }

ditto -c -k --keepParent "$app" "$stage/PondPilot.zip"
notarize "$stage/PondPilot.zip"
xcrun stapler staple "$app"
spctl --assess --type execute --verbose=4 "$app"

ln -s /Applications "$stage/image/Applications"
hdiutil create -volname PondPilot -srcfolder "$stage/image" -fs HFS+ -format ULFO "$stage/PondPilot.dmg"
codesign --force --timestamp --sign "$identity" "$stage/PondPilot.dmg"
notarize "$stage/PondPilot.dmg"
xcrun stapler staple "$stage/PondPilot.dmg"
spctl --assess --type open --context context:primary-signature --verbose=4 "$stage/PondPilot.dmg"
mv "$stage/PondPilot.dmg" "$dest"
(cd "$(dirname "$dest")" && shasum -a 256 "$(basename "$dest")") | tee "$dest.sha256"
