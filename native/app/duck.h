#pragma once

#include <duckdb.h>
#include <stdbool.h>
#include <stdint.h>
#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

// A workspace owns a DuckDB instance. Every handle, including the one returned by
// pond_workspace, owns one independent connection. Close all handles in any order.
// On an open failure, read the reason with pond_read(0, 0, ...) on the same thread.
uint64_t pond_workspace(const char *db_path);  // "" for a transient workspace
int64_t pond_workspace_error(char *dst, size_t cap);
// Load an installed extension into the workspace. Safe from any worker.
bool pond_remote_load(uint64_t id, const char *name);
const char *pond_authorities(uint64_t id);
// The addresses of an attached server. Cutting ends every wait for it.
bool pond_server_add(uint64_t id, const char *alias, const char *target);
void pond_server_remove(uint64_t id, const char *alias);
void pond_server_cut(uint64_t id, const char *alias);
int pond_server_reach(uint64_t id, const char *alias, bool (*stopped)(const void *), const void *data);
// Work that ignores a cancellation finishes on its own thread. That thread has
// to report its end. pond_leave ends the process if there still is one.
void pond_orphan(void *(*finish)(void *), void *data);
void pond_orphan_done(void);
void pond_leave(uint32_t code);
// A cancelled query that did not end. Close its handle and use another one.
bool pond_stuck(uint64_t id);
// Extensions that don't ship with the app. Download the archive at the URL
// (kind 0) to the partial file (kind 1), then install it.
// MotherDuck's extension downloads and loads another one. Wait up to 20
// seconds for running queries, then load it while no new one can start.
// Returns 1 when loaded, 0 on failure and -1 while a query is still running.
int pond_motherduck_load(uint64_t id, bool (*stopped)(const void *), const void *data);
// Hold the workspace open for queries on a worker of your own.
void pond_hold(uint64_t id);
void pond_let_go(uint64_t id);
bool pond_sqlite_file(const char *path);
uint64_t pond_plugin_bytes(const char *name); // 0 when installed or not published
bool pond_plugin_installed(const char *name);
// The address (0), the unfinished download (1) or the installed file (2).
int64_t pond_plugin_location(const char *name, uint32_t kind, char *dst, size_t cap);
bool pond_plugin_install(const char *name);
bool pond_plugin_remove(const char *name);
bool pond_remote_grant(uint64_t id, const char *url, bool add);
uint64_t pond_open(void);                     // pond_workspace("")
uint64_t pond_session(uint64_t anchor);
void pond_close(uint64_t id);

// Start one worker on an idle handle. Until pond_ready or pond_wait joins it,
// only poll, progress, partial reads (kind 14), cancel and close are allowed. Other tabs
// remain usable. Success means the worker started, not that its operation did.
bool pond_start(uint64_t id, const char *path, const char *sql, const char *filter,
                uint64_t sort, bool descending, uint64_t offset, uint64_t limit);
// Interactive reads hand off one complete first page before fetching more
// rows. Once kind 14 is nonzero, copy its cells then call pond_resume.
// Synchronous wait, cancel and close also release a pending handoff.
bool pond_start_grid(uint64_t id, const char *path, const char *sql, const char *filter,
                     uint64_t sort, bool descending, uint64_t offset, uint64_t limit, uint64_t visible);
void pond_resume(uint64_t id);
// Review is inert, on an idle tab. Show every kind-16 path and alias before
// approval. A negative count means review failed. Approval covers only the
// next run of exactly this SQL on this tab. Clear on dismissal or edit.
int64_t pond_review_attachments(uint64_t id, const char *sql);
// The next run only starts a query that reads local data and has no effects.
void pond_follow(uint64_t id);
// One statement that reads. The next run, if this is true, also looks at its
// plan, for what a macro or a view hides. Ask right before that run.
bool pond_reads(uint64_t id, const char *sql);
// The next run first looks for errors in this query, without running it. Its
// error gets the label in front. Several calls add up.
void pond_check_first(uint64_t id, const char *sql, const char *label);
bool pond_approve_attachments(uint64_t id);
void pond_clear_attachments(uint64_t id);
// path = approved local path, "alias:NAME", "alias:" to unbind, or "" to
// keep a still-valid binding. An empty script previews the path. Empty path and
// empty script together re-page the previous result. Sort is 1-based or 0.
// Local files and sheets register as pondpilot.main.<alias> for the life of
// this workspace. Reopen them explicitly to restore access after a restart.
bool pond_register(uint64_t id, const char *path, const char *alias, const char *sheet);
// Copy file arguments on an idle handle. Register all staged files with one
// transaction and metadata snapshot. The batch is consumed on join, even on
// failure. Clear an unsubmitted batch explicitly before retrying.
bool pond_stage(uint64_t id, const char *path, const char *alias, const char *sheet);
bool pond_register_batch(uint64_t id);
// Removes the staged files by their alias, all of them or none.
bool pond_remove_batch(uint64_t id);
void pond_clear_batch(uint64_t id);
bool pond_remove(uint64_t id, const char *alias);
// Pass any registered sheet alias. Remove all sheets at its registered
// path in one transaction, even when the workbook is no longer on disk.
bool pond_remove_workbook(uint64_t id, const char *alias);
bool pond_replace(uint64_t id, const char *old_alias, const char *path,
                  const char *alias, const char *sheet);
// Import a workbook (old_alias="") or refresh/relink an existing one
// (path="" keeps its path). Optional pond_stage entries for this workbook
// name sheets to retain or rename. An empty alias excludes the named sheet.
// An empty sheet reserves a nonempty alias for another pending source.
// Unmentioned live sheets keep their aliases. Discover new sheets in the
// same transaction and consume the staged hints on join, even on failure.
bool pond_workbook(uint64_t id, const char *old_alias, const char *path);
// A nonempty prefix names all unhinted sheets as prefix_sheet, including
// a single-sheet workbook. Explicit sheet names and exclusions still win.
bool pond_named_workbook(uint64_t id, const char *old_alias, const char *path, const char *prefix);
bool pond_describe(uint64_t id);
// A single read-only SELECT over pond_visible (current filter + sort, all rows).
// Results are separate from the active grid. See read kinds 11 and 12.
bool pond_inspect(uint64_t id, const char *sql);
void pond_wait(uint64_t id);
bool pond_ready(uint64_t id);
void pond_cancel(uint64_t id);
uint64_t pond_progress(uint64_t id); // permille, 0 when unknown

// Queue session defaults for the next run. Empty fields use the default.
// Queuing does not execute SQL or start a worker.
bool pond_restore(uint64_t id, const char *catalog, const char *schema, const char *search_path);
// Queue a comma-separated list of signed 1-based sort positions (e.g. "2,-3").
// An empty string reverts to pond_start's single-column sort.
bool pond_order(uint64_t id, const char *order);

uint64_t pond_count(uint64_t id, uint32_t kind);
int64_t pond_read(uint64_t id, uint32_t kind, uint64_t row, uint64_t col, char *dst, size_t cap);
// Count / read kinds
//  0 total row count / last error text
//  1 result column count / display name (preserves duplicate headings)
//  2 page row count / bounded preview of a cell, -1 denotes SQL NULL
//  3 bound source columns / name, type
//  4 workspace tables / qualified name, catalog, schema, name, table type
//  5 full cell (returns required capacity if too small)
//  6 result column types / logical type
//  7 session / catalog, schema, search path, used temporary objects or session settings
//  8 registered sources / alias, canonical path, sheet, qualified name
//  9 workspace columns / qualified table, column, logical type, primary key, not null, single-column unique
// 10 foreign keys / qualified source, column, qualified target, column
// 11 inspection column count / display name
// 12 inspection row count / cell
// 13 available schemas / catalog, schema
// 14 lower bound on streamed rows while a query is running. When nonzero,
//    kinds 1, 2 and 6 return immutable first-page data until resume or join.
//    The streaming cell preview uses the same display text as kind 19.
//    No other reads are allowed until the job completes.
// 15 skipped empty Excel sheets in the latest successful job, path and sheet
// 16 pending script attachments, absolute path and catalog alias
// 17 and 18 start and end (exclusive) of the failed statement in UTF-8 bytes
//           of the last submitted SQL. Both zero without a statement error.
// 19, 20 bounded preview and full grid text like 2 and 5, with nested values
//        serialized as compact JSON. Available after the worker joins.

// C helpers for export. Call only while the tab has no running worker, with
// exclusive ownership through completion. Free the SQL with free(). The other
// return values are borrowed until the next operation on this tab.
char *pond_result_sql(uint64_t id, uint64_t first, uint64_t count);
duckdb_connection pond_result_conn(uint64_t id);
const char *pond_result_name(uint64_t id, uint64_t col);
const char *pond_result_type(uint64_t id, uint64_t col);
bool pond_nested_type(const char *type);
// Positional references keep duplicate or user-supplied labels out of SQL.
#define POND_JSON_CELL "system.main.to_json(#%llu)::VARCHAR"
#define POND_CELL_SQL_BYTES 64
bool pond_protected_path(uint64_t id, const char *path);
// The same without waiting for an import that is still running. For the window
// only: check with pond_protected_path before replacing a file.
bool pond_known_path(uint64_t id, const char *path);
bool pond_result_revoked(uint64_t id);

#ifdef __cplusplus
}
#endif
