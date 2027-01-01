#pragma once

#include "duck.h"

#ifdef __cplusplus
extern "C" {
#endif

// 0 when DuckDB does not publish the extension for this platform.
uint64_t pond_plugin_download_bytes(const char *name);
// NULL for an extension of DuckDB, which all come from one place.
const char *pond_plugin_url(const char *name);
// Signed by the DuckDB community instead of DuckDB, and without a fixed size.
bool pond_plugin_community(const char *name);
bool pond_plugin_unpack(const char *name, const char *archive, const char *staged);
// Safe while other sessions run queries, unless nested is set. A nested
// extension loads another one itself, which DuckDB's own access setting has to
// permit. No query may run until this returns. Loading twice is harmless.
bool pond_plugin_load(duckdb_connection conn, const char *name, const char *path, bool nested, char *error, size_t size);
// Only for a library inside of the application, which the signature of the application covers.
bool pond_plugin_load_ours(duckdb_connection conn, const char *name, const char *path, char *error, size_t size);

#ifdef __cplusplus
}
#endif
