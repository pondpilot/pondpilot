#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
cc=${CC:-clang}
cxx=${CXX:-clang++}
case "$(uname -sm)" in
    "Linux x86_64") platform=linux_amd64 ;;
    "Darwin arm64") platform=osx_arm64 ;;
    MINGW*|MSYS*|UCRT64*|CLANG64*)
        platform=windows_amd64
        if "$cc" -dM -E -x c - </dev/null | grep '^#define __MINGW32__ ' >/dev/null; then
            platform=windows_amd64_mingw
            echo 'DuckDB 2.0.1 does not publish signed MinGW builds of Avro, Iceberg or MotherDuck.' >&2
        fi ;;
    *) echo "Unsupported native DuckDB platform: $(uname -sm)" >&2; exit 1 ;;
esac
out="$PWD/.blood"
mkdir -p "$out"
build=$(mktemp -d "${TMPDIR:?Set TMPDIR to a disk-backed location}/pondpilot-duck.XXXXXXXX")
trap 'rm -rf "$build"' EXIT
verify() {
    if command -v sha256sum >/dev/null; then
        printf '%s  %s\n' "$1" "$2" | sha256sum -c - >/dev/null
    else
        printf '%s  %s\n' "$1" "$2" | shasum -a 256 -c - >/dev/null
    fi
}
# Build the reader and writer from the same source as DuckDB's v2.0.1
# extension. Fix its file handle lifetimes without enabling unsigned plugins.
# minizip-ng and the build flags follow that revision's vcpkg manifest.
download() {
    local file=$1 checksum=$2 url=$3
    if [[ -f "$out/$file" ]] && verify "$checksum" "$out/$file"; then return; fi
    curl -fsSL --retry 2 "$url" -o "$build/$file"
    verify "$checksum" "$build/$file"
    mv "$build/$file" "$out/"
}
if [[ ! -f "$out/Excel.a" || setup-duck.sh -nt "$out/Excel.a" ||
      patches/excel-handles.patch -nt "$out/Excel.a" || app/duck_excel.cpp -nt "$out/Excel.a" ||
      ! -f "$out/Excel-LICENSE" || ! -f "$out/minizip-ng-LICENSE" ]]; then
    download excel-81bb84b115.tar.gz 840369a044e750ea52ddc34e8dec1571454831210d8d53e9300770002d547cff \
        https://codeload.github.com/duckdb/duckdb-excel/tar.gz/81bb84b115
    download minizip-ng-4.0.7.tar.gz a87f1f734f97095fe1ef0018217c149d53d0f78438bcb77af38adc21dff2dfbc \
        https://codeload.github.com/zlib-ng/minizip-ng/tar.gz/refs/tags/4.0.7
    download utf8proc.hpp 6c08e5287360acf5eb7278b4109a37c22bea1162279146aeabcacf76db633783 \
        https://raw.githubusercontent.com/duckdb/duckdb/v2.0.1/third_party/utf8proc/include/utf8proc.hpp
    mkdir -p "$build/excel" "$build/minizip-ng" "$build/excel-objects"
    tar -xzf "$out/excel-81bb84b115.tar.gz" --strip-components=1 -C "$build/excel"
    tar -xzf "$out/minizip-ng-4.0.7.tar.gz" --strip-components=1 -C "$build/minizip-ng"
    patch -s -d "$build/excel" -p1 < patches/excel-handles.patch
    src="$build/excel/src/excel"
    os=posix
    if [[ $platform == windows_amd64* ]]; then os=win32; fi
    adapter="$PWD/app/duck_excel.cpp"
    (
        cd "$build/excel-objects"
        "$cc" -std=gnu17 -O2 -fPIC -DHAVE_ZLIB -DZLIB_COMPAT -DMZ_ZIP_NO_ENCRYPTION -DMZ_ZIP_NO_CRYPTO \
            -c "$build/minizip-ng/"{mz_crypt,mz_os,mz_os_$os,mz_strm,mz_strm_buf,mz_strm_mem,mz_strm_os_$os,mz_strm_split,mz_strm_zlib,mz_zip,mz_zip_rw}.c
        flags=(-std=c++17 -O2 -fPIC -I"$build" -I"$out" -I"$src/include" -I"$src/numformat/include")
        "$cxx" "${flags[@]}" -Wall -Wextra -Werror -c "$adapter"
        "$cxx" "${flags[@]}" -Wno-deprecated-declarations -c "$src"/numformat/*.cpp \
            "$src"/excel_extension.cpp "$src"/xlsx/{zip_file,read_xlsx,copy_xlsx}.cpp
        ar rcs "$build/Excel.a" ./*.o
    )
    {
        echo 'DuckDB Excel 81bb84b115 with PondPilot file handle lifetime fixes'
        cat "$build/excel/LICENSE"
        echo 'DuckDB utf8proc header'
        sed -n '1,/^ \*\//p' "$out/utf8proc.hpp"
        echo 'DuckDB Excel number formatting (Apache Software Foundation)'
        cat "$src/numformat/LICENSE"
    } > "$build/Excel-LICENSE"
    mv "$build/Excel-LICENSE" "$out/"
    mv "$build/minizip-ng/LICENSE" "$out/minizip-ng-LICENSE"
    mv "$build/Excel.a" "$out/"
fi

# The community read_stat archive published under v2.0.1 was built for
# v1.5.5's unstable ABI. Build the same ReadStat revision as PondPilot Web
# directly into the app, keeping unsigned DuckDB extensions disabled.
driver_url=https://github.com/adbc-drivers/snowflake/releases/download/go/v1.11.0/
prql_url=https://github.com/PRQL/prql/releases/download/0.13.14/prqlc-0.13.14-
readstat=a000e9c88fee1a003a60b3a86ef5a0ed2b38e56e
if [[ ! -e "$out/libpondduck.a" || ! -e "$out/readstat-$readstat" ||
      ! -e "$out/readstat.h" || ! -e "$out/ReadStat-LICENSE" || ! -e "$out/check-duck" ||
      setup-duck.sh -nt "$out/libpondduck.a" || app/duck_bridge.cpp -nt "$out/libpondduck.a" ||
      app/duck_bridge.h -nt "$out/libpondduck.a" || app/duck_plugins.cpp -nt "$out/libpondduck.a" ||
      app/duck_plugins.tsv -nt "$out/libpondduck.a" || app/prql_compiler.tsv -nt "$out/libpondduck.a" ||
      app/community_plugins.tsv -nt "$out/libpondduck.a" || app/snowflake_driver.tsv -nt "$out/libpondduck.a" || duck-extensions.sha256 -nt "$out/libpondduck.a" || app/duck_readstat.c -nt "$out/libpondduck.a" ||
      tests/duck_abi.c -nt "$out/libpondduck.a" || "$out/Excel.a" -nt "$out/libpondduck.a" ]]; then
    # The app downloads these itself. Give it the pins for this platform.
    awk -v platform="$platform" 'NR == FNR { sum[$2] = $1; next }
        $1 == platform { file = $1 "/" $2 ".duckdb_extension"
            if (!sum[file] || !sum[file ".gz"]) { print "Missing pin for " file > "/dev/stderr"; exit 1 }
            printf "{\"%s\", %s, \"%s\", \"%s\"},\n", $2, $3, sum[file ".gz"], sum[file] }' \
        duck-extensions.sha256 app/duck_plugins.tsv > "$build/plugins.inc"
    awk -v platform="$platform" -v url="$prql_url" '$1 == platform {
        printf "{\"prql\", %s, \"%s\", \"%s\", \"%s%s\", program},\n", $2, $3, $4, url, $5 }' app/prql_compiler.tsv >> "$build/plugins.inc"
    awk -v platform="$platform" -v url="$driver_url" '$1 == platform {
        printf "{\"snowflake_driver\", %s, \"%s\", \"%s\", \"%s%s\", driver},\n", $2, $3, $4, url, $5 }' app/snowflake_driver.tsv >> "$build/plugins.inc"
    awk -v platform="$platform" '$1 == platform { printf "{\"%s\", %s, nullptr, nullptr},\n", $2, $3 }' \
        app/community_plugins.tsv >> "$build/plugins.inc"
    if ! "$cxx" -std=c++17 -O2 -fPIC -Wall -Wextra -Werror -c app/duck_bridge.cpp -o "$build/bridge.o" ||
       ! "$cxx" -std=c++17 -O2 -fPIC -Wall -Wextra -Werror -I"$build" -c app/duck_plugins.cpp -o "$build/plugins.o" ||
       ! "$cc" -std=c23 -O2 -Iapp -c tests/duck_abi.c -o "$build/abi.o" ||
       ! "$cxx" "$build/abi.o" "$build/bridge.o" -lduckdb -o "$build/check-duck" ||
       ! "$build/check-duck"; then
        echo "PondPilot requires DuckDB 2.0.1 with matching C and C++ headers and a compatible C++ ABI." >&2
        exit 1
    fi
    mkdir -p "$build/readstat" "$build/objects"
    download "readstat-$readstat.tar.gz" 49ecd70fe44985b8106dee16cad5207bfdc108a9ad27cb6778fdbd26ccd46cc5 \
        "https://codeload.github.com/WizardMac/ReadStat/tar.gz/$readstat"
    tar -xzf "$out/readstat-$readstat.tar.gz" --strip-components=1 -C "$build/readstat"
    src="$build/readstat/src"
    (
        cd "$build/objects"
        "$cc" -std=gnu17 -O2 -fPIC -DHAVE_ZLIB -I"$src" -c "$src"/*.c "$src"/{sas,spss,stata}/*.c
    )
    "$cc" -std=c23 -Wall -Wextra -Werror -O2 -fPIC -I"$src" -c app/duck_readstat.c -o "$build/objects/adapter.o"
    cp "$out/Excel.a" "$build/libpondduck.a"
    ar rcs "$build/libpondduck.a" "$build/bridge.o" "$build/plugins.o" "$build/objects"/*.o
    mv "$build/check-duck" "$out/"
    mv "$build/readstat/LICENSE" "$out/ReadStat-LICENSE"
    mv "$src/readstat.h" "$out/"
    mv "$build/libpondduck.a" "$out/"
    touch "$out/readstat-$readstat"
elif ! "$out/check-duck"; then
    echo "DuckDB library mismatch. Reinstall the pinned DuckDB 2.0.1 development package." >&2
    exit 1
fi

# Each pair pins both the download and the extracted bytes. Check the latter
# on every cache hit. DuckDB also verifies the signature at load time.
extensions="$out/extensions/v2.0.1/$platform"
mkdir -p "$extensions"
while read -r checksum path; do
    read -r binary extracted
    if [[ $path != "$extracted.gz" ]]; then
        echo "Mismatched extension checksums for $path and $extracted." >&2
        exit 1
    fi
    [[ $path == "$platform/"* ]] || continue
    name=${path##*/}
    if [[ ${POND_SKIP_MOTHERDUCK:-0} == 1 && $name == motherduck.duckdb_extension.gz ]]; then continue; fi
    file=$extensions/${name%.gz}
    if [[ -f "$file" ]] && verify "$binary" "$file"; then continue; fi
    curl -fsSL --retry 2 "https://extensions.duckdb.org/v2.0.1/$path" -o "$build/$name"
    verify "$checksum" "$build/$name"
    gzip -dc "$build/$name" > "$build/extension"
    verify "$binary" "$build/extension"
    mv "$build/extension" "$file"
done < duck-extensions.sha256

# The tests need the PRQL compiler. The packages leave it out, as the app
# downloads the same file when somebody writes the first PRQL query.
read -r _ _ checksum binary asset < <(grep "^$platform"$'\t' app/prql_compiler.tsv)
prqlc=$out/extensions/prqlc-0.13.14/prqlc
if [[ $platform == windows_amd64* ]]; then prqlc=$prqlc.exe; fi
if [[ ! -f "$prqlc" ]] || ! verify "$binary" "$prqlc"; then
    curl -fsSL --retry 2 "$prql_url$asset" -o "$build/$asset"
    verify "$checksum" "$build/$asset"
    mkdir -p "$build/prqlc" "${prqlc%/*}"
    if [[ $asset == *.zip ]]; then unzip -q "$build/$asset" -d "$build/prqlc"; else tar -xzf "$build/$asset" -C "$build/prqlc"; fi
    verify "$binary" "$build/prqlc/${prqlc##*/}"
    mv "$build/prqlc/${prqlc##*/}" "$prqlc"
fi
