// Load the exact Excel sources pinned in setup-duck.sh. The external v2.0.1
// release leaks a file allocation on every successful scan and an open file
// on malformed archives. patches/excel-handles.patch fixes both lifetimes.
#include "duck_bridge.h"
#include <duckdb/main/capi/capi_internal.hpp>
#include "excel_extension.hpp"

bool pond_add_excel(duckdb_database db) {
    try {
        auto &database = *reinterpret_cast<duckdb::DatabaseWrapper *>(db)->database;
        database.LoadStaticExtension<duckdb::ExcelExtension>();
        return true;
    } catch (...) {
        return false;
    }
}
