#!/usr/bin/env bash
# Run after setup.sh. Keep the pinned host and its own test inputs untouched.
set -euo pipefail
cd "$(dirname "$0")/.."
source packaging/fetch.sh
source macos/inputs.sh

stage=$(mktemp -d "${TMPDIR:?Set TMPDIR to a disk-backed location}/pondpilot-appkit.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
out=pkg/ui/pond_mac
manifest=pkg/ui/package.blood
base=$manifest
if [[ -f "$out/manifest.orig" ]]; then base=$out/manifest.orig; fi
if [[ $(<pkg/revision) != f3fc22cb0beab5bef698feaf274a7d472deb61af ]] ||
    ! matches_digest 11909de8ba39a7bd09509fad43313c8a4202e412b213f3eaeb5c573742e92103 "$base" ||
    ! matches_digest 1616704bbc8e0e95927ec6868622b6fb79fe3108b2fc33df37eee12bf6394b4f pkg/ui/mac/shell_mac.m ||
    ! matches_digest 7c09bab909945b6e97649999c73260d813ffac2852612eb5a0a073f2768c9492 pkg/ui/mac/a11y_mac.m; then
    echo 'Unexpected Blood UI files. Verify the pinned Blood 0.0.23 source before preparing AppKit.' >&2
    exit 1
fi
cp "$base" "$stage/manifest.orig"
cp pkg/ui/mac/{shell_mac.m,a11y_mac.m} macos/host.inc "$stage/"
patch -s -f -F 0 -d "$stage" -p1 < macos/blood-0.0.23.patch
sed -e 's|"mac/shell_mac.m"|"pond_mac/shell_mac.m"|' \
    -e 's|"mac/a11y_mac.m"|"pond_mac/a11y_mac.m"|' \
    -e 's|include_dirs: \["mac"\]|include_dirs: ["pond_mac", "mac"]|' \
    "$base" > "$stage/manifest.applied"
if ! cmp -s "$base" "$manifest" && ! cmp -s "$stage/manifest.applied" "$manifest" &&
    ! cmp -s "$out/manifest.applied" "$manifest"; then
    echo 'The generated Blood UI manifest was edited. Preserve or revert those edits first.' >&2
    exit 1
fi

mkdir -p .blood "$out"
if [[ ! -x .blood/resvg ]] || ! matches_digest "$resvg_sha" .blood/resvg; then
    fetch_renderer "${POND_PACKAGE_CACHE:-$PWD/.blood/package-cache}" "$stage/resvg"
    mv "$stage/resvg" .blood/resvg
fi
for file in manifest.orig host.inc shell_mac.m a11y_mac.m; do
    if ! cmp -s "$stage/$file" "$out/$file"; then cp "$stage/$file" "$out/$file"; fi
done
if ! cmp -s "$stage/manifest.applied" "$manifest"; then cp "$stage/manifest.applied" "$manifest"; fi
if ! cmp -s "$manifest" "$out/manifest.applied"; then cp "$manifest" "$out/manifest.applied"; fi
