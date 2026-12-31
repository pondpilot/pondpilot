#!/usr/bin/env bash
set -euo pipefail
# Blood 0.0.23 forbids inline assembly in fetched C dependencies. The Linux UI
# host uses it for ELF library declarations, so use local workspace packages.
rev=f3fc22cb0beab5bef698feaf274a7d472deb61af
if [[ -f pkg/revision && $(cat pkg/revision) == "$rev" ]]; then exit 0; fi
if [[ -e pkg ]]; then echo 'Move the existing native/pkg aside before installing Blood UI.' >&2; exit 1; fi
stage=$(mktemp -d "${TMPDIR:?Set TMPDIR to a disk-backed location}/pondpilot.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
source packaging/fetch.sh
archive="${POND_PACKAGE_CACHE:-$stage}/blood-src.tar.gz"
fetch_checked "https://codeload.github.com/anomalyco/blood/tar.gz/$rev" \
    c60354962c04f70e8a442c07977edf244d5383e2d626469df023f9e4fc55b4f9 "$archive"
cp "$archive" "$stage/blood.tar.gz"
cd "$stage"
# Leave out independent UI packages outside the desktop dependency graph.
tar -xzf blood.tar.gz --strip-components=1 \
    --exclude="blood-$rev/pkg/ui/"{android,desktop,examples,inbox,terminal,web} \
    "blood-$rev"/{pkg/abi,pkg/verify,pkg/ui,LICENSE,THIRD-PARTY-NOTICES.md,UNICODE-LICENSE.txt}
mv LICENSE THIRD-PARTY-NOTICES.md UNICODE-LICENSE.txt pkg/
# The guide example provides WindowHost. It needs a named entry once ui.app
# has a local dependent, even when testing only the application.
awk '{print} /^    name: "ui.app"$/ {print "    entry: \"ui.app.guide.main\""}' pkg/ui/app/package.blood > app.blood
mv app.blood pkg/ui/app/package.blood
echo "$rev" > pkg/revision
mv pkg "$OLDPWD/"
