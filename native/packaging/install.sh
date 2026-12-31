#!/usr/bin/env bash
# Per-user XDG registration for the unpacked Linux archive.
set -euo pipefail
export LC_ALL=C
umask 022

app=io.pondpilot.PondPilot
action=${1:---install}
[[ $# -le 1 || ( $action == --check-motherduck && $# == 2 ) ]] || { echo 'Specify one action.' >&2; exit 2; }
here=$(dirname "$(realpath "$0")")
data=${XDG_DATA_HOME:-$HOME/.local/share}
bin=$HOME/.local/bin
root=$data/pondpilot-desktop
marker="PondPilot Linux user installation 1"
core=2.0.1
extension=bin/extensions/v$core/linux_amd64/motherduck.duckdb_extension
plugin_version=@PLUGIN_VERSION@
motherduck=@PLUGIN_SHA256@
compressed=@PLUGIN_GZ_SHA256@
sample=regional_sales_metrics_2024.csv
sample_path=share/pondpilot/sample-data/$sample

fail() { echo "$*" >&2; exit 1; }
[[ $HOME == /* && $data == /* && "$HOME$data" != *[[:cntrl:]]* ]] ||
    fail 'Use absolute HOME and XDG_DATA_HOME paths without control characters.'

# Vendor metadata may spell the core version with dots or hyphens. Only
# the pinned core or its exact approved build can select this artifact.
# Never append a supplied version or suffix to a path or download URL.
motherduck_url() {
    local dashed=${core//./-}
    case ${1#v} in
        "$core"|"$dashed"|"$plugin_version"|"$dashed${plugin_version#"$core"}") ;;
        *) fail 'Unsupported MotherDuck version for this PondPilot release.' ;;
    esac
    printf 'https://extensions.duckdb.org/%s.gz\n' "${extension#bin/extensions/}"
}

verified() {
    [[ ! -L $1 && ! -L $1/SHA256SUMS && -f $1/SHA256SUMS && -x $1/bin/pondpilot ]] &&
        (cd "$1" && sha256sum --quiet --check SHA256SUMS)
}

file_hash() {
    local sum
    sum=$(sha256sum < "$1")
    printf '%.64s' "$sum"
}

check_runtime() {
    verified "$1" || fail 'Package contents changed. Extract a fresh copy.'
    local libs
    libs=$(ldd -r "$1/bin/pondpilot" 2>&1) || fail "$libs"
    [[ "$libs" != *"not found"* && "$libs" != *"undefined symbol"* ]] || fail "$libs"
    if [[ $action != --check && -e "$root/current" ]]; then return; fi
    local tool
    for tool in gsettings rsvg-convert wl-copy xclip xdg-open curl; do
        if ! command -v "$tool" >/dev/null; then
            echo "Optional desktop helper $tool is missing. See README.md for its features." >&2
        fi
    done
}

# The release key binds a directory to its manifest. Only verified releases
# under this dedicated prefix are eligible for upgrade, rollback or deletion.
release_id() {
    printf 'release-%s' "$(file_hash "$1/SHA256SUMS")"
}
is_release() {
    [[ $1 =~ ^release-[a-f0-9]{64}$ && ! -L "$root/$1" && -f "$root/$1/SHA256SUMS" &&
       $(release_id "$root/$1") == "$1" ]]
}

# Never claim an unrelated command or launcher. All registered links point
# through one stable location, so the release switch also changes the assets.
paths=("$bin/pondpilot" "$bin/pondpilot-manage" "$data/applications/pondpilot.desktop"
       "$data/mime/packages/$app.xml")
targets=("$root/current/bin/pondpilot" "$root/current/install.sh" "$root/launcher.desktop"
         "$root/current/share/mime/packages/$app.xml")
for spec in scalable/svg 192x192/png 512x512/png; do
    icon="icons/hicolor/${spec%/*}/apps/$app.${spec#*/}"
    paths+=("$data/$icon")
    targets+=("$root/current/share/$icon")
done
ours() {
    [[ -L "${paths[$1]}" && $(readlink "${paths[$1]}") == "${targets[$1]}" ]]
}
refresh() {
    if command -v update-mime-database >/dev/null; then update-mime-database "$data/mime"; fi
    if command -v update-desktop-database >/dev/null; then update-desktop-database "$data/applications"; fi
}

remove_release() {
    local dir=$root/$1 file sum
    is_release "$1" || return 0
    if ! verified "$dir" || [[ -n $(cd "$dir" && find . -type l ! -path "./$sample_path" -print -quit) ]]; then
        echo "Keeping modified release at $dir" >&2
        return 0
    fi
    # Extra files (including user data) never appear in this manifest.
    while read -r sum file; do
        [[ "$sum" =~ ^[a-f0-9]{64}$ && $file == ./* && "$file" != */../* ]] || fail 'Invalid manifest.'
        rm -f -- "$dir/$file"
    done < "$dir/SHA256SUMS"
    if [[ -f "$dir/$extension" && $(file_hash "$dir/$extension") == "$motherduck" ]]; then
        rm -f "$dir/$extension"
    fi
    rm -f "$dir/SHA256SUMS"
    find "$dir" -depth -type d -empty -delete
}

# Workspaces remember the canonical path of the sample CSV. Older versions
# must survive release cleanup if a future package changes the sample.
link_sample() {
    local file=$1/$sample_path sum target
    sum=$(file_hash "$file")
    target=$root/resources/$sum
    [[ ! -L "$root/resources" && ! -L "$target" && ! -L "$target/$sample" ]] ||
        fail 'Unexpected link in installed sample data.'
    mkdir -p "$target"
    if [[ -e "$target/$sample" ]]; then
        [[ -f "$target/$sample" && $(file_hash "$target/$sample") == "$sum" ]] ||
            fail "Keeping modified sample at $target/$sample"
        rm "$file"
    else
        mv -T "$file" "$target/$sample"
        chmod 444 "$target/$sample"
    fi
    ln -s "$target/$sample" "$file"
}

remove_samples() {
    local dir
    [[ ! -L "$root/resources" ]] || return 0
    for dir in "$root"/resources/*; do
        [[ -d "$dir" && ! -L "$dir" && ${dir##*/} =~ ^[a-f0-9]{64}$ &&
           ! -L "$dir/$sample" && -f "$dir/$sample" && $(file_hash "$dir/$sample") == "${dir##*/}" ]] ||
            continue
        rm "$dir/$sample"
        rmdir "$dir" 2>/dev/null || :
    done
    rmdir "$root/resources" 2>/dev/null || :
}

# Install just the files covered by the manifest, even if the unpacked
# archive contains a previous launch's output or extra shared libraries.
copy_release() {
    local sum file
    local -a files=(SHA256SUMS)
    while read -r sum file; do
        [[ $sum =~ ^[a-f0-9]{64}$ && $file == ./* && $file != */../* && -f $here/$file ]] ||
            fail 'Invalid manifest.'
        files+=("$file")
    done < "$here/SHA256SUMS"
    mkdir "$stage/pkg"
    (cd "$here" && cp --parents -p -- "${files[@]}" "$stage/pkg/")
    verified "$stage/pkg" || fail 'The staged release is incomplete.'
    link_sample "$stage/pkg"
}

case "$action" in
    --check) check_runtime "$here"; echo "Verified PondPilot $(<"$here/VERSION")"; exit ;;
    --check-motherduck)
        url=$(motherduck_url "${2-}")
        verified "$here" || fail 'Package contents changed. Extract a fresh copy.'
        printf 'MotherDuck v%s\n%s\n%s  %s.gz\n%s  %s\n' "$plugin_version" "$url" \
            "$compressed" "${extension##*/}" "$motherduck" "${extension##*/}"
        exit ;;
    --install) check_runtime "$here" ;;
    --rollback|--uninstall|--motherduck) ;;
    *) fail 'Usage: install.sh [--install|--check|--rollback|--uninstall|--motherduck|--check-motherduck VERSION]' ;;
esac
if [[ $action == --install || $action == --rollback ]]; then
    for i in "${!paths[@]}"; do
        path=${paths[i]}
        if [[ -e "$path" || -L "$path" ]]; then ours "$i" || fail "Refusing to replace $path"; fi
    done
fi
if [[ -e $root || -L $root ]]; then
    [[ -d $root && ! -L $root && ! -L $root/.owner && -f $root/.owner && $(<"$root/.owner") == "$marker" ]] ||
        fail "Refusing to modify an unrelated location at $root"
elif [[ $action != --install ]]; then
    fail "No managed install under $root"
else
    mkdir -p "$data"
    mkdir "$root"
    echo "$marker" > "$root/.owner"
fi
# A concurrent switch could otherwise remove a newly staged release.
exec 9< "$root"
flock -n 9 || fail 'Another PondPilot installer is active.'

# Both links are staged before switching current. If the installer dies
# between renames, the absence of the staged current link records the
# completed switch and the next invocation can finish the rollback link.
finish_stage() {
    local dir=$1
    if [[ ! -L "$dir/current" && -L "$dir/previous" ]]; then
        is_release "$(readlink "$dir/previous")" || fail 'Invalid pending rollback release.'
        mv -Tf "$dir/previous" "$root/previous"
    fi
    rm -rf -- "$dir"
}
for pending in "$root"/.install.????????; do
    # Only reclaim private scratch directories carrying the same owner
    # inode. A matching name or a copy of the marker is insufficient.
    [[ -d $pending && ! -L $pending && ! -L $pending/.owner && $pending/.owner -ef $root/.owner ]] || continue
    finish_stage "$pending"
done

if [[ $action == --uninstall ]]; then
    for i in "${!paths[@]}"; do
        if ours "$i"; then rm -- "${paths[i]}"; fi
    done
    for dir in "$root"/release-*; do remove_release "${dir##*/}"; done
    remove_samples
    rm -f "$root"/{current,previous,launcher.desktop,.owner}
    rmdir "$root" 2>/dev/null || echo "Kept unrelated or modified files in $root"
    refresh
    echo 'Removed PondPilot. Workspaces and user data were preserved.'
    exit
fi

current=$(readlink "$root/current" || true)
if [[ -n "$current" ]]; then is_release "$current" || fail 'Invalid active release.'; fi
if [[ $action == --motherduck ]]; then
    [[ -n "$current" ]] || fail 'Install PondPilot before installing the optional plug-in.'
    dir=$root/$current
    version=
    while IFS=$'\t' read -r component pin _; do
        if [[ $component == MotherDuck ]]; then version=$pin; break; fi
    done < "$dir/share/doc/pondpilot/COMPONENTS.tsv"
    url=$(motherduck_url "$version")
    if [[ -e "$dir/$extension" || -L "$dir/$extension" ]]; then
        [[ ! -L "$dir/$extension" && -f "$dir/$extension" && $(file_hash "$dir/$extension") == "$motherduck" ]] ||
            fail "Refusing to replace the existing file at $dir/$extension"
        echo 'The verified MotherDuck plug-in is already installed.'
        exit
    fi
    if ! command -v curl >/dev/null || ! command -v gzip >/dev/null; then
        fail 'Optional installation of MotherDuck requires curl and gzip.'
    fi
    stage=$(mktemp -d "$root/.plugin.XXXXXXXX")
    trap 'rm -rf "$stage"' EXIT
    # Only invoked explicitly, never during application startup or an upgrade.
    echo 'Downloading the MotherDuck plug-in under https://motherduck.com/terms-of-service/'
    curl --disable -fsSL --retry 2 --proto '=https' --proto-redir '=https' \
        "$url" -o "$stage/plugin.gz"
    (cd "$stage" && echo "$compressed  plugin.gz" | sha256sum -c -)
    gzip -dc "$stage/plugin.gz" > "$stage/plugin"
    [[ $(file_hash "$stage/plugin") == "$motherduck" ]] || fail 'Unexpected MotherDuck plug-in digest.'
    mv -T "$stage/plugin" "$dir/$extension"
    exit
fi
stage=$(mktemp -d "$root/.install.XXXXXXXX")
trap 'finish_stage "$stage"' EXIT
ln "$root/.owner" "$stage/.owner"

if [[ $action == --rollback ]]; then
    next=$(readlink "$root/previous" || true)
    is_release "$next" || fail 'No previous release available.'
    check_runtime "$root/$next"
else
    next=$(release_id "$here")
    if [[ -e "$root/$next" || -L "$root/$next" ]]; then
        if ! is_release "$next" || ! verified "$root/$next"; then fail 'The target release was modified.'; fi
    else
        copy_release
        if [[ -n "$current" && -f "$root/$current/$extension" && $(file_hash "$root/$current/$extension") == "$motherduck" ]]; then
            cp "$root/$current/$extension" "$stage/pkg/$extension"
        fi
        mv -T "$stage/pkg" "$root/$next"
    fi
fi
# Desktop Entry Exec uses double quotes, two levels of backslash escaping,
# and percent field codes. GIO checks the first word before expanding %%.
# Keep special paths in a separate argument. No shell evaluates the input.
exe=$bin
exe=${exe//\\/\\\\}
exe=${exe//\"/\\\"}
exe=${exe//\$/\\\$}
exe=${exe//\`/\\\`}
exe=${exe//\\/\\\\}
exe=${exe//%/%%}
while IFS= read -r line; do
    if [[ $line != Exec=* ]]; then printf '%s\n' "$line"
    elif [[ $bin == *[%=]* ]]; then printf 'Exec=/usr/bin/env -C "%s" ./pondpilot %%F\n' "$exe"
    else printf 'Exec="%s/pondpilot" %%F\n' "$exe"
    fi
done < "$root/$next/share/applications/pondpilot.desktop" > "$stage/launcher.desktop"
if command -v desktop-file-validate >/dev/null; then desktop-file-validate "$stage/launcher.desktop"; fi
mv -T "$stage/launcher.desktop" "$root/launcher.desktop"
ln -s "$next" "$stage/current"
if [[ -n "$current" && "$current" != "$next" ]]; then
    ln -s "$current" "$stage/previous"
fi
mv -Tf "$stage/current" "$root/current"
finish_stage "$stage"
trap - EXIT
for i in "${!paths[@]}"; do
    path=${paths[i]}
    mkdir -p "$(dirname "$path")"
    if ! ours "$i"; then ln -s "${targets[i]}" "$path"; fi
done
refresh
previous=$(readlink "$root/previous" || true)
for dir in "$root"/release-*; do
    if [[ "${dir##*/}" != "$next" && "${dir##*/}" != "$previous" ]]; then remove_release "${dir##*/}"; fi
done
echo "PondPilot $(<"$root/current/VERSION") is available at $bin/pondpilot"
