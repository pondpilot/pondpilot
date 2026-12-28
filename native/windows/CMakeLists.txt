cmake_minimum_required(VERSION 3.24)
project(PondPilotExtensions LANGUAGES C CXX)
set(CMAKE_CXX_STANDARD 17)
set(CMAKE_C_STANDARD 17)
set(duck "${base}/ducksrc")
set(ice "${base}/iceberg/src")
set(avro "${base}/avro/src")
set(avro_c "${base}/avro-c/lang/c/src")

include_directories(
    "${duck}/src/include" "${duck}/third_party/utf8proc/include"
    "${duck}/third_party/re2" "${duck}/third_party/mbedtls/include"
    "${duck}/third_party/fmt/include" "${duck}/third_party/fast_float"
    "${base}/deps/include" "${ice}/include")
add_compile_definitions(DUCKDB_STATIC_BUILD DUCKDB_BUILD_STATIC_EXTENSION _WIN32_WINNT=0x0A00 WINVER=0x0A00)

# Use DuckDB's generated registration ABI. Avro uses the v2 C extension
# interface from tools/cpp. Iceberg is a native C++ extension.
function(describe NAME ENTRY_NAME ENTRY_FIELD revision)
    set(ENTRY_DECLARATION "void ${ENTRY_NAME}(void *arg);")
    set(API_VERSION "\"v2.0.1\"")
    set(EXTENSION_VERSION "\"${revision}\"")
    configure_file("${duck}/extension/loader/extension_describe.c.in" "${NAME}_describe.c" @ONLY)
    target_sources("${NAME}_extension" PRIVATE "${CMAKE_CURRENT_BINARY_DIR}/${NAME}_describe.c")
endfunction()

# Build upstream's exact object list. Some .cpp files in the source tree
# are intentionally excluded. Share one precompiled DuckDB header.
add_subdirectory("${ice}" ice)
target_precompile_headers(iceberg_src PRIVATE <duckdb.hpp>)
foreach(unit IN LISTS ALL_OBJECT_FILES)
    string(REGEX REPLACE "^.*TARGET_OBJECTS:([^>]+)>$" "\\1" target "${unit}")
    if(NOT target STREQUAL "iceberg_src")
        target_precompile_headers(${target} REUSE_FROM iceberg_src)
    endif()
endforeach()
add_library(iceberg_extension STATIC ${ALL_OBJECT_FILES})
describe(iceberg iceberg_duckdb_cpp_init entry_cpp "${ICEBERG_REV}")

# Match the Windows branch of avro-c/lang/c/CMakeLists.txt.
set(LIBAVRO_VERSION "22:0:0")
add_subdirectory("${avro_c}" avro-c EXCLUDE_FROM_ALL)
target_include_directories(avro-static PRIVATE "${avro_c}")
target_compile_definitions(avro-static PRIVATE THREADSAFE _REENTRANT DEFLATE_CODEC SNAPPY_CODEC
    LZMA_CODEC LZMA_API_STATIC ZSTANDARD_CODEC BZIP2_CODEC)
add_library(avro_extension STATIC "${duck}/tools/cpp/duckdb_cpp.cpp"
    "${avro}/avro_extension.cpp" "${avro}/avro_common.cpp" "${avro}/avro_type.cpp"
    "${avro}/avro_reader.cpp" "${avro}/avro_copy.cpp" "${avro}/field_ids.cpp" "${avro}/avro_metadata.cpp")
target_include_directories(avro_extension PRIVATE "${duck}/tools/cpp" "${avro}/include" "${avro_c}")
target_compile_definitions(avro_extension PRIVATE DUCKDB_EXTENSION_NAME=avro DUCKDB_V2_API_ALLOW_UNSTABLE=1)
describe(avro avro_init_c_api_v2 entry_capi_v2 "${AVRO_REV}")
add_dependencies(avro_extension avro-static)
