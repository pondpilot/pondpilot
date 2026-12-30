#!/usr/bin/env bash
# Read Mach-O metadata with the Apple tools or their LLVM equivalents.
set -euo pipefail
export LC_ALL=C
otool=otool
lipo=lipo
if [[ $(uname -s) != Darwin ]]; then otool=llvm-otool; lipo=llvm-lipo; fi

inspect() {
    local file=$1 minos dependencies dep arch paths
    arch=$("$lipo" -archs "$file" | awk '{$1=$1; print}')
    minos=$("$otool" -l "$file" | awk '$1=="minos" {print $2}')
    if [[ $arch != arm64 || ! $minos =~ ^([0-9]+)(\.[0-9]+)*$ ]] ||
        ! awk -v v="$minos" 'BEGIN {exit !(v+0 <= 15)}'; then
        echo "Unexpected architecture or deployment target in $file ($arch, $minos)" >&2
        return 1
    fi
    dependencies=$("$otool" -L "$file" | awk 'NR>1 {print $1}')
    paths=$("$otool" -l "$file" | awk '$2=="LC_RPATH" {r=1} r && $1=="path" {print $2; r=0}')
    if [[ ${file##*/} == pondpilot ]]; then
        if [[ $paths != '@executable_path/../Frameworks' ]] ||
            ! grep -Fxq '@rpath/libduckdb.dylib' <<< "$dependencies"; then
            echo "Expected a relocatable DuckDB reference in $file" >&2
            return 1
        fi
    elif [[ -n $paths ]]; then
        echo "Unexpected vendor run path $paths in $file" >&2; return 1
    fi
    while read -r dep; do
        case "$dep" in
            /System/Library/*|/usr/lib/*|"@rpath/${file##*/}") ;;
            @rpath/libduckdb.dylib) [[ ${file##*/} == pondpilot ]] || return 1 ;;
            *) echo "Unexpected dependency $dep in $file" >&2; return 1 ;;
        esac
    done <<< "$dependencies"
    printf '%s\t%s\t%s\t%s\n' "${file##*/}" "$arch" "$minos" "$(paste -sd, - <<< "$dependencies")"
}

printf 'File\tArchitecture\tMinimum macOS\tInstall names\n'
if [[ $1 == --objects ]]; then
    shift
    for file in "$@"; do inspect "$file"; done
else
    cd "$1"
    inspect MacOS/pondpilot
    inspect MacOS/resvg
    inspect Frameworks/libduckdb.dylib
    for file in Frameworks/extensions/v2.0.1/osx_arm64/*.duckdb_extension; do inspect "$file"; done
fi
