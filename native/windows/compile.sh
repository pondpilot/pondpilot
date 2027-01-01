#!/usr/bin/env bash
# Invoked by build.sh from the frozen native/ tree.
set -euo pipefail
: "${stage:?}" "${cache:?}" "${jobs:?}" "${root:?}" "${version:?}"
native=$PWD
cd "$stage"
mkdir -p tool rtools gcc-tools winpthread duckdb ducksrc deps obj host helpers

tar xf "$cache/llvm-mingw-20261215-ucrt-ubuntu-22.04-x86_64.tar.xz" -C tool --strip-components=1
for part in cross base; do tar xf "$cache/rtools42-toolchain-libs-$part-5355.tar.zst" -C rtools; done
tar xf "$cache/duckdb-static-libs-windows-mingw.tar.gz" -C duckdb
tar xf "$cache/duckdb.tar.gz" -C ducksrc --strip-components=1 \
    duckdb-2.0.1/{src/include,tools/cpp,extension/loader,scripts/generate_static_extension_loader.py} \
    duckdb-2.0.1/third_party/{utf8proc/include,re2,fmt/include,fast_float,mbedtls/include}
unpack() {
    mkdir "$1"
    tar xf "$cache/$2" -C "$1" --strip-components=1
}
unpack zlib zlib-1.4.tar.xz
unpack expat expat-2.11.0.tar.xz
unpack libarchive libarchive-3.8.12.tar.xz
unpack readstat readstat-a000e9c88fee1a003a60b3a86ef5a0ed2b38e56e.tar.gz
unpack iconv win-iconv.tar.gz
unpack minizip-ng minizip-ng-4.0.7.tar.gz
unpack excel excel-81bb84b115.tar.gz
patch --fuzz=0 -s -d excel -p1 < "$native/patches/excel-handles.patch"

# Match the GCC C++ ABI, UCRT and winpthreads of DuckDB's MinGW release.
# Mixing the LLVM-MinGW thread runtime with this DuckDB archive can hang LOAD.
triplet=x86_64-w64-mingw32.static.posix
sysroot=$stage/rtools/$triplet
gcc=$stage/rtools/lib/gcc/$triplet/10.4.0
llvm=$stage/tool/x86_64-w64-mingw32
bin=$stage/tool/bin
cc=$bin/x86_64-w64-mingw32-clang
cxx=$stage/rtools/bin/$triplet-g++
ar=$bin/llvm-ar
rc=$bin/x86_64-w64-mingw32-windres
for util in as ld ar nm ranlib; do ln -s "$stage/rtools/bin/$triplet-$util" "gcc-tools/$util"; done
cp "$sysroot/include"/pthread*.h winpthread/
export PATH="$bin:$PATH"

# Use the Windows host from the exact emitted IR bundle. Keep the installed
# Blood SDK and the shared workspace completely untouched.
(
    cd "$native"
    export BLOOD_DB="$stage/store" BLOOD_CACHE_DIR="$stage/blood-cache" BLOOD_PKG_CACHE="$cache/blood-pkgs"
    export BLOOD_CPU=generic BLOOD_CC="$bin/clang"
    cp package.lock "$stage/package.lock"
    "$stage/blood/blood" pkg fetch
    "$stage/blood/blood" build pond.main --release --target x86_64-pc-windows-msvc --emit ir -o "$stage/ir"
    cmp package.lock "$stage/package.lock"
)
grep -Fxq 'target: x86_64-pc-windows-msvc' ir/MANIFEST.txt
patch -s --fuzz=0 -d ir/native/p0000/win -p1 < "$native/windows/blood-0.0.23.patch"
(
    cd obj
    printf '%s\0' ../ir/*.ll | xargs -0 -P"$jobs" -n2 "$cc" -Wno-override-module \
        -ffp-contract=off -ffunction-sections -fdata-sections -faddrsig -O2 -c
)

common=(-ffunction-sections -fdata-sections "-ffile-prefix-map=$stage=." -D_WIN32_WINNT=0x0A00 -DWINVER=0x0A00)
win=(-std=c23 -O2 "${common[@]}" -DWIN32_LEAN_AND_MEAN -DNOMINMAX -DUNICODE -D_UNICODE -DCOBJMACROS
     -I"$native/windows" -I"$stage/ir/native/p0000/win")
while read -r file; do
    "$cc" "${win[@]}" -c "ir/$file" -o "host/$(basename "$file").o"
done < <(awk '$1=="native-src:" {print $2}' ir/MANIFEST.txt)

# Never pick up a builder's system libraries through find_package or pkg-config.
build_library() {
    local src=$1
    shift
    cmake -G Ninja -S "$src" -B "$src-build" -DCMAKE_SYSTEM_NAME=Windows -DCMAKE_SYSTEM_PROCESSOR=AMD64 \
        -DCMAKE_C_COMPILER="$cc" -DCMAKE_CXX_COMPILER="$bin/x86_64-w64-mingw32-clang++" \
        -DCMAKE_AR="$ar" -DCMAKE_RC_COMPILER="$rc" \
        -DCMAKE_C_FLAGS="-ffile-prefix-map=$stage=. -D_WIN32_WINNT=0x0A00" \
        -DCMAKE_INSTALL_PREFIX="$stage/deps" -DCMAKE_BUILD_TYPE=Release \
        -DCMAKE_FIND_ROOT_PATH="$stage/deps;$llvm" -DCMAKE_FIND_ROOT_PATH_MODE_INCLUDE=ONLY \
        -DCMAKE_FIND_ROOT_PATH_MODE_LIBRARY=ONLY -DCMAKE_FIND_ROOT_PATH_MODE_PACKAGE=ONLY \
        -DCMAKE_FIND_ROOT_PATH_MODE_PROGRAM=NEVER -DBUILD_SHARED_LIBS=OFF \
        -DCMAKE_POLICY_VERSION_MINIMUM=3.5 -DFETCHCONTENT_FULLY_DISCONNECTED=ON "$@"
    cmake --build "$src-build" --parallel "$jobs" --target install
}
export PKG_CONFIG_LIBDIR="$stage/deps/lib/pkgconfig"
build_library zlib -DZLIB_BUILD_SHARED=OFF -DZLIB_BUILD_TESTING=OFF
build_library expat -DEXPAT_SHARED_LIBS=OFF -DEXPAT_BUILD_{DOCS,EXAMPLES,TESTS,TOOLS,FUZZERS,PKGCONFIG}=OFF
build_library libarchive -DENABLE_{OPENSSL,MD,LIBB2,LZ4,LZMA,ZSTD,BZip2,LIBXML2,BSDXML,EXPAT}=OFF \
    -DENABLE_{WIN32_XMLLITE,PCREPOSIX,PCRE2POSIX,CNG,TAR,CPIO,CAT,UNZIP,XATTR,ACL,ICONV,TEST}=OFF \
    -DENABLE_ZLIB=ON -DZLIB_ROOT="$stage/deps" -DZLIB_LIBRARY="$stage/deps/lib/libzs.a" -DPOSIX_REGEX_LIB=NONE

source "$native/windows/extensions.sh"

cpp=(-B"$stage/gcc-tools/" -std=c++17 -O1 -DDUCKDB_STATIC_BUILD "${common[@]}"
     -I"$stage/ducksrc/src/include" -I"$stage/ducksrc/third_party/utf8proc/include")
(
    cd helpers
    readstat=$stage/readstat/src
    "$cc" "${common[@]}" -std=gnu17 -O2 -DWINICONV_CONST= -DHAVE_ZLIB -I../deps/include \
        -I../iconv -I"$readstat" -c ../iconv/win_iconv.c "$readstat"/*.c "$readstat"/{sas,spss,stata}/*.c
    "$cc" "${common[@]}" -std=gnu17 -O2 -DHAVE_ZLIB -DZLIB_COMPAT -DMZ_ZIP_NO_ENCRYPTION \
        -DMZ_ZIP_NO_CRYPTO -I../deps/include -c \
        ../minizip-ng/{mz_crypt,mz_os,mz_os_win32,mz_strm,mz_strm_buf,mz_strm_mem,mz_strm_os_win32,mz_strm_split,mz_strm_zlib,mz_zip,mz_zip_rw}.c
    src=$stage/excel/src/excel
    printf '%s\0' "$native/app/"{duck_excel,duck_bridge}.cpp "$src"/numformat/*.cpp \
        "$src"/excel_extension.cpp "$src"/xlsx/{zip_file,read_xlsx,copy_xlsx}.cpp |
        xargs -0 -P"$jobs" -n1 "$cxx" "${cpp[@]}" -I"$stage" -I"$src/include" \
            -I"$src/numformat/include" -Wno-deprecated-declarations -c
)
app=("${win[@]}" -Wall -Wextra -Werror -DDUCKDB_STATIC_BUILD -DPOND_WINDOWS_STATIC_EXTENSIONS
     -DXML_STATIC -DLIBARCHIVE_STATIC
     -isystem "$stage/winpthread" -Iduckdb -Ideps/include -Ireadstat/src -I"$native/app")
native_c=("$native"/{app/{duck,duck_readstat,remote,vault,export},windows/{files,desktop,clipboard}}.c)
for src in "${native_c[@]}"; do
    "$cc" "${app[@]}" -c "$src" -o "helpers/$(basename "$src").o"
done
"$ar" rcs libpondwin.a helpers/*.o

# Keep both registration objects in the executable. Archiving them drops
# the static initializer and leaves core functions such as list_value absent.
uv run --offline --no-project --python "$(command -v python3)" python \
    ducksrc/scripts/generate_static_extension_loader.py -o loader.c \
    core_functions json parquet icu httplib loadable_extensions avro iceberg
"$cc" "${common[@]}" -O2 -DDUCKDB_STATIC_BUILD -Iduckdb -c loader.c -o loader.o
"$cxx" "${cpp[@]}" -c ducksrc/extension/loader/static_extension_autoregister.cpp -o register.o

runtime=()
link_pe() {
    local out=$1
    shift
    "$bin/ld.lld" -m i386pep -Bstatic --no-insert-timestamp --gc-sections --stack=8388608 -s \
        -o "$out" "$sysroot/lib/crt2.o" "$gcc/crtbegin.o" -L"$gcc" -L"$sysroot/lib" \
        -Lduckdb -Ldeps/lib -L. "$@" -lstdc++ -lmingw32 -lgcc -lmoldname -lmingwex \
        -lssp_nonshared -lssp -lmsvcrt -lpthread -ladvapi32 -lshell32 -luser32 -lkernel32 \
        -luserenv -lshlwapi -lversion -lole32 -loleaut32 -luuid -lsynchronization -liphlpapi \
        -lwinmm -lpsapi -lntdll -ldbghelp "$gcc/crtend.o" "$llvm/lib/libmingwex.a" "${runtime[@]}"
}
engine=(register.o loader.o -lpondwin -Lextension-build -lavro_extension -liceberg_extension \
        extension-build/avro-c/libavro.a -ljansson -lsnappy -lbz2 -lzstd -llzma -lroaring \
        -licu_extension -ljson_extension -lparquet_extension \
        -lcore_functions_extension -lduckdb_httplib -lduckdb_loadable_extensions -lduckdb_static \
        -lws2_32 -lrstrtmgr -lbcrypt -lcrypt32 -larchive -lexpat -lzs -lwindowscodecs)
graphics=(-ld3d12 -ldxgi -ldwrite -ldcomp -ldwmapi -limm32 "$llvm/lib/libdxguid.a" -lgdi32)
# Blood emits a generic blood0.exe version resource. Supply PondPilot metadata
# and preserve its UTF-8, long-path and asInvoker manifest in this executable.
cp "$native/windows/pondpilot.manifest" .
magick "$native/../public/assets/pwa-icons/512.png" -strip \
    -define icon:auto-resize=256,128,64,48,32,24,16 pondpilot.ico
sed -e "s/@VERSION@/$version/g" -e "s/@NUMBERS@/$(cut -d- -f1 <<<"$version" | tr . ,),0/g" \
    "$native/windows/pondpilot.rc" > pondpilot.rc
"$rc" -O res -i pondpilot.rc -o pondpilot.res
# The installer uses the wide Win32 APIs. Leave its ANSI code page at
# the shell default for legacy LinkInfo fields in Start menu shortcuts.
sed '/<activeCodePage /d' pondpilot.manifest > install.manifest
sed -e 's/"FileDescription", "PondPilot"/"FileDescription", "PondPilot Installer"/' \
    -e 's/"pondpilot.exe"/"install.exe"/' -e 's/"pondpilot.manifest"/"install.manifest"/' pondpilot.rc > install.rc
"$rc" -O res -i install.rc -o install.res
link_pe "$root/bin/pondpilot.exe" --subsystem windows -e mainCRTStartup \
    obj/*.o host/*.o pondpilot.res "${engine[@]}" "${graphics[@]}"
"$cc" "${win[@]}" -Wall -Wextra -Werror -municode -Wl,--no-insert-timestamp -Wl,--stack,8388608 \
    -s -static -o "$root/install.exe" "$native/windows/install.c" install.res -lbcrypt -ladvapi32 -lole32 -lshell32 -luuid
if [[ -n ${POND_WINDOWS_TESTS:-} ]]; then
    mkdir -p "$POND_WINDOWS_TESTS"
    # Instrument a second link of the application. The PE in the ZIP uses
    # the original renderer and unmodified DuckDB configuration above.
    "$cc" "${app[@]}" -c "$native/tests/windows-performance.c" -o performance.o
    link_pe "$POND_WINDOWS_TESTS/performance.exe" --subsystem windows -e mainCRTStartup \
        --wrap=ui_gpu_render --wrap=duckdb_open_ext performance.o obj/*.o host/*.o \
        pondpilot.res "${engine[@]}" "${graphics[@]}"
    # Use the sanitizer runtime from the pinned LLVM toolchain. Place its
    # supplemental UCRT archive last to preserve DuckDB's GCC startup ABI.
    # Only the C integration executables link these checked objects.
    mkdir checked
    # UBSan embeds diagnostic paths even with -ffile-prefix-map. Retain
    # app/duck.c etc. without the randomized staging directory.
    checks=(-fsanitize=undefined -fsanitize-undefined-strip-path-components=-2
            -fno-sanitize-recover=all -fno-rtlib-defaultlib)
    runtime=("$("$cc" -print-resource-dir)/lib/windows/libclang_rt.ubsan_standalone-x86_64.a" "$llvm/lib/libucrt.a")
    for src in "${native_c[@]}"; do
        "$cc" "${app[@]}" "${checks[@]}" -c "$src" -o "checked/$(basename "$src").o"
    done
    for test in duck_abi windows remote; do
        "$cc" "${app[@]}" "${checks[@]}" -c "$native/tests/$test.c" -o "$test.o"
        text=()
        if [[ $test == windows ]]; then text=(host/text_win.c.o -ldwrite); fi
        link_pe "$POND_WINDOWS_TESTS/$test.exe" "$test.o" checked/*.o ir/blood0.res "${engine[@]}" "${text[@]}" -lgdi32
    done
    runtime=()
    # The smoke test includes uia_win.c directly. Exercise the same patched
    # provider that the installed executable uses.
    cp "$native/pkg/ui/win/smoke_uia_win.c" ir/native/p0000/win/
    "$cc" "${win[@]}" -c ir/native/p0000/win/smoke_uia_win.c -o uia.o
    link_pe "$POND_WINDOWS_TESTS/uia.exe" uia.o -ldwmapi
    "$cc" "${common[@]}" -std=c23 -O2 -Wall -Wextra -Werror -static -Wl,--no-insert-timestamp \
        -s -o "$POND_WINDOWS_TESTS/uia-client.exe" "$native/tests/windows-uia.c" -lole32 -loleaut32 -luuid -luser32
fi
