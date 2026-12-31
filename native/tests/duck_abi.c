// Executed by setup-duck.sh to reject a mismatched DuckDB installation before
// the GUI links, including binary-compatible-looking, incompatible headers.
#include "duck_bridge.h"
#include <string.h>

int main(void) {
    duckdb_database db = NULL;
    duckdb_connection conn = NULL;
    duckdb_extracted_statements statements = NULL;
    if (!pond_compatible() || duckdb_open(NULL, &db) || duckdb_connect(db, &conn))
        return 1;
    if (!pond_guard_client(conn, NULL, NULL)) return 1;
    if (duckdb_query(conn, "SET enable_external_access=false; SET lock_configuration=true", NULL)
        || !pond_allow(conn, NULL, 0)
        || duckdb_extract_statements(conn, "SELECT 1; CREATE TABLE probe(a INTEGER)", &statements) != 2)
        return 1;
    PondStatement read = pond_statement(statements, 0);
    PondStatement write = pond_statement(statements, 1);
    int error = read.kind != POND_SELECT || write.kind != POND_DDL || !write.name || strcmp(write.name, "probe");
    duckdb_destroy_extracted(&statements);
    duckdb_disconnect(&conn);
    duckdb_close(&db);
    return error;
}
