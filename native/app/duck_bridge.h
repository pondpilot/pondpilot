#pragma once
#include <duckdb.h>
#include <stdint.h>
#include <stddef.h>
#include <stdbool.h>

#ifdef __cplusplus
extern "C" {
#endif

// DuckDB 2.0.1 offers locked, live allow-list changes and parsed statement
// metadata in C++ only. Keep those version-dependent calls in one translation
// unit and verify the exact ABI at setup and launch.
bool pond_compatible(void);
// Iceberg can return cached rows after a failed namespace listing. Only the
// HTTP status of this endpoint's lookup is exposed to the connector.
duckdb_state pond_iceberg_query(duckdb_connection conn, const char *endpoint, const char *sql,
                                duckdb_result *out, int *http_status);
#define POND_FILE_VIEW_TAG "io.pondpilot.file-view/v1"
bool pond_create_file_view(duckdb_connection conn, const char *sql, duckdb_result *out);
// Sets how many bytes of a streamed result can wait for the reader and returns
// what it was before. Zero takes a share of the memory limit.
uint64_t pond_stream_limit(duckdb_connection conn, uint64_t bytes);
bool pond_stream(duckdb_connection conn, const char *sql, duckdb_result *out);
typedef struct PondPreview PondPreview;
bool pond_add_snapshot_scan(duckdb_connection conn);
void pond_forget_snapshot(duckdb_connection conn);
void pond_forget_found(duckdb_connection conn);
// Never raises a limit that is already lower.
bool pond_limit_memory(duckdb_connection conn);
uint64_t pond_memory_goal(void);
// File blocks that DuckDB keeps in case a query needs them again. Dropping
// them leaves results, and any query that is running, alone.
uint64_t pond_cached_bytes(duckdb_connection conn);
void pond_drop_cache(duckdb_connection conn);
PondPreview *pond_preview_new(uint64_t visible);
void pond_preview_resume(PondPreview *p, bool consumed);
void pond_preview_free(PondPreview *p);
uint64_t pond_partial_count(PondPreview *p, uint32_t kind);
const char *pond_partial_value(PondPreview *p, uint32_t kind, uint64_t row, uint64_t col, size_t *len);
// A large result that only reads stored rows. Each page runs the view again
// instead of copying every row first. Release both strings with free().
typedef struct {
    char *view;
    // The same columns without the query's filter, sort and limit. Set when the
    // last column of both, pond_rowid, numbers the rows of one table.
    char *source;
    bool filtered;  // has fewer rows than its table
    bool sorted;    // and in another order
    bool selective; // reaching a late page has to visit the ones before it
} PondLive;
// Pass NULL for live to always keep a snapshot. When live->view is set there
// is no snapshot, and the preview holds the first rows.
bool pond_capture(duckdb_connection conn, const char *sql, PondPreview *p, uint64_t limit, PondLive *live,
                  char *error, size_t error_length);
bool pond_add_excel(duckdb_database db);
bool pond_add_readstat(duckdb_database db, duckdb_connection conn);
// Credentials for remote connections take effect, and stop applying, at once.
// Use CREATE TEMPORARY SECRET ... IN pondpilot.
bool pond_add_secrets(duckdb_connection conn);
// The MotherDuck plug-in takes its token as a setting, once per workspace.
// A rejected token can be corrected. Returns 0 when ready, 1 on failure and 2
// if another token has already connected.
int pond_motherduck_session(duckdb_connection conn, const char *token);
// Replace the plug-in's functions that reveal tokens. They exist only after its
// first request, so call this before making any catalog available to tabs.
bool pond_motherduck_seal(duckdb_connection conn);
// Database servers stay hidden from DuckDB's own catalog functions. Those read
// every attached database, so one server that stops answering would also hold up
// each query on local data. The app lists their tables in this catalog instead.
#define POND_SERVERS "__pondpilot_servers"
bool pond_add_servers(duckdb_connection conn);
// DuckDB refuses these attachments while external access is off. Allows it for
// this statement, on this connection only.
duckdb_state pond_attach_server(duckdb_connection conn, const char *sql, duckdb_result *out);
// Reads the tables of an attached server and replaces what the app listed. The
// secret is the one that the server was attached with.
bool pond_list_server(duckdb_connection conn, const char *alias, const char *secret, char *error, size_t size);
// snowflake_query and databricks_query send any statement as it is, and neither
// service has read-only transactions. Call this after loading an extension.
// From then on both take a single SELECT only.
bool pond_guard_warehouse(duckdb_connection conn, const char *kind, const char *authorities);
// The same for the functions of SQL Server's extension.
bool pond_guard_mssql(duckdb_connection conn);
bool pond_forget_server(duckdb_connection conn, const char *alias);
bool pond_guard_client(duckdb_connection conn, duckdb_connection owner, const char *managed);
bool pond_track_result(duckdb_connection conn, bool enabled);
bool pond_revoked_file(duckdb_connection conn);
typedef struct {
    uint64_t device, file;
    bool present;
} PondFileId;
typedef struct {
    const char *path;
    PondFileId id;
} PondReadGrant;
bool pond_same_path(const char *selected, const char *resolved);
bool pond_private_file(const char *path, const char *db, const char *clipboard_alias,
                       const char *const *files, size_t count);
bool pond_allow(duckdb_connection conn, const PondReadGrant *paths, size_t count);
char *pond_attachment_path(const char *literal);
bool pond_attach_file(duckdb_connection conn, const char *sql, const char *path, PondFileId file,
                      PondFileId wal, duckdb_result *out);
// Remember the identities of explicitly selected catalogs after a script.
// Otherwise verify those identities without issuing remote metadata queries.
bool pond_search_catalogs(duckdb_connection conn, bool remember);

typedef enum {
    POND_INVALID,
    POND_SELECT,
    POND_DISPLAY,
    POND_USE,
    POND_SESSION,
    POND_WRITE,
    POND_DDL,
    POND_COMMENT,
    POND_UTILITY,
    POND_ATTACH,
    POND_DETACH,
    POND_CHECKPOINT
} PondKind;

typedef struct {
    size_t line;
    size_t start, end;  // half-open UTF-8 byte offsets in the submitted SQL
} PondLocation;

typedef struct {
    PondKind kind;
    const char *text;      // borrowed until prepare_extracted or destroy_extracted
    const char *name;      // target identifier of a DDL operation
    const char *path;      // literal path for ATTACH
    const char *rename_to; // optional RENAME target
    size_t first_token;
    PondLocation location;
    bool session_local;
} PondStatement;

PondStatement pond_statement(duckdb_extracted_statements extracted, uint64_t index);
bool pond_statement_reads(duckdb_connection conn, const char *sql);
#define POND_NOT_FOLLOWED "This step cannot follow the cursor. Run it to see its data."
bool pond_statement_follows(duckdb_connection conn, const char *sql, char *error, size_t size);
#define POND_ONLY_READS "A PRQL query can only read data. Use a SQL query for other statements."
bool pond_statement_harmless(duckdb_connection conn, const char *sql, char *error, size_t size);
// The same, and the statement can be planned. Otherwise `error` says why not.
bool pond_statement_plans(duckdb_connection conn, const char *sql, char *error, size_t size);
bool pond_parse_error_location(duckdb_connection conn, const char *sql, uint64_t *statement, PondLocation *location);

// Adapt only the owned type returned by duckdb_column_logical_type. Preserve
// exact integers which DuckDB's default Parquet writer would round.
// Read every row of a search once. The preview takes the first full page. The
// last column of all rows becomes the session's snapshot.
bool pond_collect_rows(duckdb_connection conn, const char *sql, PondPreview *p, uint64_t limit,
                       char *error, size_t error_length);
bool pond_parquet_type(duckdb_logical_type type);
// Registers export_rows() on another instance. It reads a streamed result, one
// thread at a time, and converts its columns on all of them. The order stays.
typedef duckdb_data_chunk (*PondNextChunk)(void *data, const char **error);
bool pond_parquet_rows(duckdb_connection conn, duckdb_result *result, const char *const *names, uint64_t count,
                       PondNextChunk next, void (*converted)(void *data, uint64_t rows), void *data);
bool pond_parquet_vector(duckdb_vector source, duckdb_vector target, idx_t rows);

#ifdef __cplusplus
}
#endif
