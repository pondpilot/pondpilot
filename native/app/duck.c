#define _GNU_SOURCE
#include "duck.h"
#include "duck_bridge.h"
#include "duck_plugins.h"
#include <archive.h>
#include <archive_entry.h>
#include <expat.h>
#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <pthread.h>
#include <stdarg.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>
#if defined(__linux__)
#include <sched.h>
#endif

#if defined(__APPLE__)
#include <mach-o/dyld.h>
#define POND_PLATFORM "osx_arm64"
#elif defined(_WIN32)
#include <io.h>
#include <windows.h>
#include <pond_windows_files.h>
#ifdef __MINGW32__
#define POND_PLATFORM "windows_amd64_mingw"
#else
#define POND_PLATFORM "windows_amd64"
#endif
#else
#define POND_PLATFORM "linux_amd64"
#endif

// libcurl can consult the environment independently of DuckDB. Do this in
// the application process before Blood, DuckDB or a connector starts threads.
// The user-selected PondPilot proxy is an explicit URL, independent of these.
__attribute__((constructor)) static void isolate_proxy_environment(void) {
    static const char *const names[] = {
        "http_proxy", "HTTP_PROXY", "https_proxy", "HTTPS_PROXY", "all_proxy", "ALL_PROXY"
    };
    for (size_t i = 0; i < sizeof(names) / sizeof(*names); i++) {
#ifdef _WIN32
        int error = _putenv_s(names[i], "");
#else
        int error = unsetenv(names[i]);
#endif
        if (error) {
            fputs("PondPilot could not isolate its network settings.\n", stderr);
            _Exit(EXIT_FAILURE);
        }
    }
}

typedef struct Chunk {
    duckdb_data_chunk data;
    struct Chunk *next;
} Chunk;

typedef struct {
    duckdb_result result;
    Chunk *chunks;
    idx_t rows;
    idx_t *display; // optional raw-column to formatted-column mapping
} Rows;

typedef struct Source {
    char *alias, *path, *sheet, *qualified;
    PondFileId id, wal;
    uint64_t generation;
    bool database;
    struct Source *next;
} Source;

typedef struct Grant {
    char *url;
    size_t references;
    struct Grant *next;
} Grant;

typedef struct PendingDetach {
    char *restore, *detach;
    struct PendingDetach *next;
} PendingDetach;

// The workspace tracks script-owned attachments by catalog identity.
// A NULL path is an in-memory catalog. Neither form is an explorer grant.
typedef struct Attachment {
    char *alias, *path, *oid;
    PondFileId id, wal;
    bool added, removed;
    struct Attachment *next;
} Attachment;

typedef struct {
    char *sql;
    duckdb_extracted_statements statements;
    idx_t count;
    Attachment *files;
    bool approved;
} AttachmentReview;

typedef struct {
    duckdb_database db;
    atomic_size_t owners;
    // Hold mutation before taking the catalog write lock. Per-tab reads
    // may collect metadata concurrently, but never across a registry swap.
    pthread_mutex_t mutation, registry;
    pthread_rwlock_t catalog;
    atomic_uint writers;
    Source *sources;
    Attachment *attachments;
    Grant *remote;
    struct Server *servers;
    char *db_path, *scratch, *ca;
    PondFileId ca_id;
    // SQL commits invalidate snapshots without waiting on metadata readers.
    // Source registry swaps still hold the catalog write lock.
    // A write changes the rows of live results. A checkpoint can also give the
    // rows of a table other numbers, so it counts as one for an index.
    _Atomic uint64_t revision, writes, checkpoints;
    atomic_uint checkpointing;
    uint64_t next_detach;
    pthread_mutex_t loading;
    // Queries share it. Only a nested extension load takes it alone.
    pthread_rwlock_t gate;
    uint32_t extensions;
    char load_error[512];
    // Returns cached file blocks to the system once the workspace is idle.
    pthread_t keeper;
    pthread_mutex_t idle;
    pthread_cond_t wake;
    duckdb_connection cache;
    bool keeping, used, closing;
    atomic_uint active;
} Workspace;

typedef enum {
    RUN, PAGE, REGISTER, REGISTER_BATCH, REMOVE, REMOVE_WORKBOOK, REPLACE, WORKBOOK, REMOVE_BATCH, DESCRIBE, INSPECT
} Operation;
typedef enum { Q_WORKING, Q_INTERRUPTING, Q_FINISHING, Q_DONE } QueryPhase;

typedef struct {
    Rows tables, columns, links, schemas;
    Source *sources;
    uint64_t revision;
} Metadata;

typedef struct {
    Workspace *workspace;
    duckdb_connection conn;
    duckdb_connection cleanup;
    PendingDetach *detach;
    AttachmentReview review;
    bool changing_attachments;
    Source *batch, *batch_tail, *skipped;
    PondPreview *partial;
    atomic_bool first_page;
    Rows page, schema, session, inspection;
    Metadata catalog; // tab-owned snapshot, immutable until the next worker
    pthread_t thread;
    _Atomic QueryPhase phase;
    atomic_bool cancelled;
    uint64_t cancelled_at, cut_at; // the second is when it stops waiting for a server
    bool running;
    Operation op;
    char *path, *alias, *sheet, *old_alias, *sql, *filter, *order;
    char *restore_db, *restore_schema, *restore_path;
    char *binding;
    uint64_t binding_generation;
    uint64_t checked; // one more than the revision that the defaults and the binding were valid for
    char **names, **types;
    uint64_t width, sort, offset, limit, total;
    bool descending, counted, preview, has_result, committed;
    // A live result reads its rows again for every page. Writes by any tab
    // can change how many there are.
    bool live, keyed, selective;
    uint64_t writes, rows;
    bool numbered, sorted, filtered, reordered;
    char *views; // what the views over the rows were made for
    char *indexed; // the filter and order that pond_rows was built for
    PondLocation failure;
    bool used_session_state;
    bool follow, following; // see pond_follow. The second one is for the run that goes on now.
    bool untouched; // this run ended before it replaced the previous result
    bool only_reads, must_read; // see pond_reads. The second one is for the run that goes on now.
    struct Check { char *sql, *label; struct Check *next; } *checks, *checking; // see pond_check_first, likewise
    char error[4096];
} Query;

static _Thread_local char open_error[1024];

static char *formatted(const char *format, va_list args) {
    va_list measure;
    va_copy(measure, args);
    int n = vsnprintf(NULL, 0, format, measure);
    va_end(measure);
    if (n < 0) return NULL;
    char *s = malloc((size_t)n + 1);
    if (s) vsnprintf(s, (size_t)n + 1, format, args);
    return s;
}

static char *format(const char *pattern, ...) {
    va_list args;
    va_start(args, pattern);
    char *s = formatted(pattern, args);
    va_end(args);
    return s;
}

// SQL strings in DDL cannot use bound parameters. Identifiers and literals
// require different delimiters, but both double embedded delimiter bytes.
static char *quote(const char *s, char delimiter) {
    if (!s || strlen(s) > (SIZE_MAX - 3) / 2) return NULL;
    char *out = malloc(strlen(s) * 2 + 3);
    if (!out) return NULL;
    char *p = out;
    *p++ = delimiter;
    for (; *s; ++s) {
        if (*s == delimiter) *p++ = delimiter;
        *p++ = *s;
    }
    *p++ = delimiter;
    *p = 0;
    return out;
}

static char *literal(const char *s) { return quote(s, '\''); }
static char *identifier(const char *s) { return quote(s, '"'); }

static char *canonical(const char *path) {
#ifdef _WIN32
    return pond_win_canonical(path);
#else
    return realpath(path, NULL);
#endif
}

static bool fail(Query *q, const char *reason) {
    snprintf(q->error, sizeof(q->error), "%s", reason && *reason ? reason : "DuckDB query failed.");
    return false;
}

static void release(Rows *r) {
    free(r->display);
    while (r->chunks) {
        Chunk *chunk = r->chunks;
        r->chunks = chunk->next;
        duckdb_destroy_data_chunk(&chunk->data);
        free(chunk);
    }
    duckdb_destroy_result(&r->result);
    *r = (Rows){0};
}

// Output projections contain VARCHAR or NULL. Storage belongs to the chunk
// chain and is released only when the tab starts its next request or closes.
static duckdb_string_t *cell(Rows *r, idx_t row, idx_t col) {
    if (row >= r->rows || col >= duckdb_column_count(&r->result)) return NULL;
    for (Chunk *c = r->chunks; c; c = c->next) {
        idx_t n = duckdb_data_chunk_get_size(c->data);
        if (row < n) {
            duckdb_vector v = duckdb_data_chunk_get_vector(c->data, col);
            uint64_t *valid = duckdb_vector_get_validity(v);
            if (valid && !duckdb_validity_row_is_valid(valid, row)) return NULL;
            return (duckdb_string_t *)duckdb_vector_get_data(v) + row;
        }
        row -= n;
    }
    return NULL;
}

static char *cell_string(Rows *r, idx_t row, idx_t col) {
    duckdb_string_t *v = cell(r, row, col);
    return v ? strndup(duckdb_string_t_data(v), duckdb_string_t_length(*v)) : NULL;
}

static bool interrupted(Query *q) {
    return atomic_load(&q->cancelled) && atomic_load(&q->phase) != Q_FINISHING;
}

// Keep the complete metadata private until EOF, but fetch it incrementally.
// Cancelling a read must release both DuckDB's stream and any batches already
// copied to this tab. The next request may reuse the same connection.
static bool read_rows(Query *q, const char *sql, Rows *out, duckdb_error_type *error) {
    release(out);
    if (interrupted(q)) return false;
    duckdb_result *r = &out->result;
    if (pond_stream(q->conn, sql, r)) {
        Chunk **tail = &out->chunks;
        duckdb_data_chunk data;
        while (!interrupted(q) && (data = duckdb_fetch_chunk(*r))) {
            *tail = calloc(1, sizeof(Chunk));
            if (!*tail) {
                duckdb_destroy_data_chunk(&data);
                release(out);
                return fail(q, "Out of memory while reading results.");
            }
            (*tail)->data = data;
            out->rows += duckdb_data_chunk_get_size(data);
            tail = &(*tail)->next;
        }
        if (!interrupted(q) && !duckdb_result_error(r)) return true;
    }
    if (error) *error = duckdb_result_error_type(r);
    fail(q, interrupted(q) ? "Query cancelled." : duckdb_result_error(r));
    release(out);
    return false;
}

static bool execute(Query *q, const char *sql, Rows *out) {
    if (out) return read_rows(q, sql, out, NULL);
    if (interrupted(q)) return false;
    duckdb_result discard = {0};
    bool ok = duckdb_query(q->conn, sql, &discard) == DuckDBSuccess;
    if (!ok) fail(q, duckdb_result_error(&discard));
    duckdb_destroy_result(&discard);
    return ok;
}

static bool query(Query *q, Rows *out, const char *pattern, ...) {
    va_list args;
    va_start(args, pattern);
    char *sql = formatted(pattern, args);
    va_end(args);
    if (!sql) return fail(q, "Out of memory preparing query.");
    bool ok = execute(q, sql, out);
    free(sql);
    return ok;
}

// Cancellation keeps interrupting DuckDB across bind/execute transitions.
// Reserve cleanup before starting ROLLBACK so a late interrupt cannot leave
// an aborted transaction behind for the next script on this connection.
static void finish_work(Query *q) {
    QueryPhase expected = Q_WORKING;
    while (!atomic_compare_exchange_strong(&q->phase, &expected, Q_FINISHING)) {
        if (expected != Q_INTERRUPTING) return;
        struct timespec delay = { .tv_nsec = 100000 };
        nanosleep(&delay, NULL);
        expected = Q_WORKING;
    }
}

static void rollback(Query *q) {
    finish_work(q);
    duckdb_query(q->conn, "ROLLBACK", NULL);
}

static bool lock_for_query(Query *q, pthread_mutex_t *mutex) {
    int error;
    while ((error = pthread_mutex_trylock(mutex)) == EBUSY) {
        if (atomic_load(&q->cancelled)) return false;
        struct timespec delay = { .tv_nsec = 1000000 };
        nanosleep(&delay, NULL);
    }
    return !error || fail(q, "Cannot access the workspace catalog.");
}

// A plain trywrlock loop is invisible to waiting readers. Stop admitting
// new readers while a writer waits, including when that writer is cancelled.
static bool lock_catalog(Query *q, bool write) {
    Workspace *w = q->workspace;
    if (write) atomic_fetch_add(&w->writers, 1);
    int error = EBUSY;
    while (!interrupted(q)) {
        if (write) error = pthread_rwlock_trywrlock(&w->catalog);
        else error = atomic_load(&w->writers) ? EBUSY : pthread_rwlock_tryrdlock(&w->catalog);
        if (error != EBUSY && error != EAGAIN) break;
        struct timespec delay = { .tv_nsec = 1000000 };
        nanosleep(&delay, NULL);
    }
    if (write) atomic_fetch_sub(&w->writers, 1);
    return !error || fail(q, "Cannot access the workspace catalog.");
}

// Cleanup must run even after the initiating worker has been interrupted.
static void write_catalog(Workspace *w) {
    atomic_fetch_add(&w->writers, 1);
    pthread_rwlock_wrlock(&w->catalog);
    atomic_fetch_sub(&w->writers, 1);
}

#include "duck_sources.h"
#include "duck_attachments.h"
#include "duck_sql.h"
#include "duck_servers.h"

static int extension_access(const char *path) {
#ifdef _WIN32
    return pond_win_access(path);
#else
    return access(path, R_OK);
#endif
}

static char *extension_folder(void) {
    const char *override = getenv("POND_DUCKDB_EXTENSIONS");
    if (override && *override) return canonical(override);
    char file[4096];
#if defined(__APPLE__)
    uint32_t size = sizeof(file);
    if (_NSGetExecutablePath(file, &size)) return NULL;
#elif defined(_WIN32)
    if (!pond_win_module(file, sizeof(file))) return NULL;
#else
    ssize_t n = readlink("/proc/self/exe", file, sizeof(file) - 1);
    if (n < 0 || n >= (ssize_t)sizeof(file) - 1) return NULL;
    file[n] = 0;
#endif
    char *slash = strrchr(file, '/');
    if (!slash) return NULL;
    *slash = 0;
#if defined(__APPLE__)
    char *bundle = format("%s/../Frameworks/extensions", file);
    char *frameworks = bundle ? canonical(bundle) : NULL;
    free(bundle);
    if (frameworks) return frameworks;
#endif
    char *dir = format("%s/extensions", file);
    if (dir && extension_access(dir)) {
        free(dir);
        dir = format("%s/.blood/extensions", file);
    }
    return dir;
}

static const char *const extensions[] = {
    "httpfs", "avro", "iceberg", "ducklake", "quack", "motherduck", "sqlite_scanner",
    "postgres_scanner", "mysql_scanner", "snowflake", "databricks"
};
#define EXTENSION_COUNT (sizeof(extensions) / sizeof(*extensions))
#define EXTENSION_PATH "/v2.0.1/" POND_PLATFORM "/%s.duckdb_extension"

// Downloads belong to the user, outside of an application that updates and
// signs itself as a whole.
static char *plugin_folder(void) {
#if defined(_WIN32)
    const char *base = getenv("LOCALAPPDATA");
    return base && *base ? format("%s/PondPilot/extensions", base) : NULL;
#else
    const char *home = getenv("HOME");
#if defined(__APPLE__)
    return home && *home ? format("%s/Library/Application Support/PondPilot/extensions", home) : NULL;
#else
    const char *data = getenv("XDG_DATA_HOME");
    if (data && *data == '/') return format("%s/pondpilot/extensions", data);
    return home && *home ? format("%s/.local/share/pondpilot/extensions", home) : NULL;
#endif
#endif
}

// The PRQL compiler is a program of its own. Its version is in the path, so
// that a newer PondPilot does not find an older compiler.
#ifdef _WIN32
#define PRQL_PATH "/prqlc-0.13.14/prqlc.exe"
#else
#define PRQL_PATH "/prqlc-0.13.14/prqlc"
#endif

#if defined(_WIN32)
#define DRIVER_FILE "libadbc_driver_snowflake.dll"
#elif defined(__APPLE__)
#define DRIVER_FILE "libadbc_driver_snowflake.dylib"
#else
#define DRIVER_FILE "libadbc_driver_snowflake.so"
#endif

static char *plugin_path(const char *dir, const char *name) {
    if (!strcmp(name, "prql")) return format("%s" PRQL_PATH, dir);
    // The extension for Snowflake looks for its driver in its own folder.
    if (!strcmp(name, "snowflake_driver")) return format("%s/v2.0.1/" POND_PLATFORM "/" DRIVER_FILE, dir);
    return format("%s" EXTENSION_PATH, dir, name);
}

static char *plugin_file(const char *name) {
    char *dir = plugin_folder();
    char *file = dir ? plugin_path(dir, name) : NULL;
    free(dir);
    return file;
}

static char *extension_file(const char *name) {
    char *dir = extension_folder();
    char *file = dir ? plugin_path(dir, name) : NULL;
    free(dir);
    if (file && !extension_access(file)) return file;
    free(file);
    file = plugin_file(name);
    if (file && !extension_access(file)) return file;
    free(file);
    return NULL;
}

void pond_follow(uint64_t id) {
    Query *q = (Query *)(uintptr_t)id;
    if (q && !q->running) q->follow = true;
}

bool pond_reads(uint64_t id, const char *sql) {
    Query *q = (Query *)(uintptr_t)id;
    if (!q || q->running || !sql || !pond_statement_reads(q->conn, sql)) return false;
    q->only_reads = true;
    return true;
}

static void free_checks(struct Check **list) {
    while (*list) {
        struct Check *check = *list;
        *list = check->next;
        free(check->sql);
        free(check->label);
        free(check);
    }
}

void pond_check_first(uint64_t id, const char *sql, const char *label) {
    Query *q = (Query *)(uintptr_t)id;
    if (!q || q->running || !sql || !label) return;
    struct Check *check = calloc(1, sizeof(*check));
    if (!check) return;
    check->sql = strdup(sql);
    check->label = strdup(label);
    if (!check->sql || !check->label) { free_checks(&check); return; }
    struct Check **last = &q->checks;
    while (*last) last = &(*last)->next;
    *last = check;
}

bool pond_plugin_installed(const char *name) {
#ifdef POND_WINDOWS_STATIC_EXTENSIONS
    if (!strcmp(name, "avro") || !strcmp(name, "iceberg")) return true;
#endif
    char *file = extension_file(name);
    free(file);
    return file != NULL;
}

uint64_t pond_plugin_bytes(const char *name) {
    return pond_plugin_installed(name) ? 0 : pond_plugin_download_bytes(name);
}

static bool make_folders(char *file) {
    for (char *p = file + 1; *p; p++) {
        if (*p != '/') continue;
        *p = 0;
#ifdef _WIN32
        bool ok = !_mkdir(file) || errno == EEXIST || (strlen(file) == 2 && file[1] == ':');
#else
        bool ok = !mkdir(file, 0700) || errno == EEXIST;
#endif
        *p = '/';
        if (!ok) return false;
    }
    return true;
}

int64_t pond_plugin_location(const char *name, uint32_t kind, char *dst, size_t cap) {
    if (!pond_plugin_download_bytes(name)) return -1;
    char *text = NULL;
    const char *url = pond_plugin_url(name);
    if (kind == 2) text = extension_file(name);
    else if (kind) {
        char *file = plugin_file(name);
        if (file && make_folders(file)) text = format("%s.part", file);
        free(file);
    } else if (url) text = format("%s", url);
    else text = format("https://%s.duckdb.org" EXTENSION_PATH ".gz", pond_plugin_community(name) ? "community-extensions" : "extensions", name);
    size_t n = text ? strlen(text) : 0;
    if (text && n <= cap) memcpy(dst, text, n);
    free(text);
    return n && n <= cap ? (int64_t)n : -1;
}

bool pond_plugin_install(const char *name) {
    char *file = plugin_file(name);
    char *part = file ? format("%s.part", file) : NULL, *staged = file ? format("%s.new", file) : NULL;
    bool ok = part && staged && pond_plugin_unpack(name, part, staged);
#ifndef _WIN32
    if (ok && pond_plugin_url(name)) ok = !chmod(staged, 0700);
#endif
#ifdef _WIN32
    ok = ok && MoveFileExA(staged, file, MOVEFILE_REPLACE_EXISTING);
#else
    ok = ok && !rename(staged, file);
#endif
    if (part) remove(part);
    if (staged && !ok) remove(staged);
    free(staged);
    free(part);
    free(file);
    return ok;
}

// A workspace that already loaded the extension keeps using it until it closes.
bool pond_plugin_remove(const char *name) {
    char *file = plugin_file(name);
    bool ok = file && !remove(file);
    free(file);
    return ok;
}

static bool load_plugin(Query *q, const char *name, bool nested) {
    uint32_t bit = 0;
    for (size_t i = 0; i < EXTENSION_COUNT; i++) if (!strcmp(extensions[i], name)) bit = 1u << i;
    if (!bit) return false;
    Workspace *w = q->workspace;
    pthread_mutex_lock(&w->loading);
    if (!(w->extensions & bit)) {
        char *file = extension_file(name);
        if (file && pond_plugin_load(q->conn, name, file, nested, w->load_error, sizeof(w->load_error)))
            w->extensions |= bit;
        free(file);
    }
    bool ok = (w->extensions & bit) != 0;
    pthread_mutex_unlock(&w->loading);
    return ok;
}

bool pond_remote_load(uint64_t id, const char *name) {
    Query *q = (Query *)(uintptr_t)id;
    if (!q || !name) return false;
    return !strcmp(name, "excel") || load_plugin(q, name, false); // Excel is linked statically
}

int pond_motherduck_load(uint64_t id, bool (*stopped)(const void *), const void *data) {
    Query *q = (Query *)(uintptr_t)id;
    for (int i = 0; pthread_rwlock_trywrlock(&q->workspace->gate); i++) {
        if (i == 2000 || stopped(data)) return -1;
        struct timespec delay = { .tv_nsec = 10000000 };
        nanosleep(&delay, NULL);
    }
    bool ok = load_plugin(q, "motherduck", true);
    pthread_rwlock_unlock(&q->workspace->gate);
    return ok;
}

// The certificate authorities of this system, for servers that are verified.
const char *pond_authorities(uint64_t id) {
    Query *q = (Query *)(uintptr_t)id;
    return q && q->workspace->ca ? q->workspace->ca : "";
}

static void cache_used(Workspace *w);

// Every worker holds the workspace while it reads, so that connectors wait for
// it and the file cache stays.
void pond_hold(uint64_t id) {
    Workspace *w = ((Query *)(uintptr_t)id)->workspace;
    pthread_rwlock_rdlock(&w->gate);
    atomic_fetch_add(&w->active, 1);
}

void pond_let_go(uint64_t id) {
    Workspace *w = ((Query *)(uintptr_t)id)->workspace;
    atomic_fetch_sub(&w->active, 1);
    pthread_rwlock_unlock(&w->gate);
    cache_used(w);
}

// Apple wants the signature of the application on every library in it, and that
// replaces the one of DuckDB. macos/build.sh checks DuckDB's before it is gone.
static char *own_extension(const char *name) {
#if defined(__APPLE__)
    char exe[4096];
    uint32_t size = sizeof(exe);
    char *slash = _NSGetExecutablePath(exe, &size) ? NULL : strrchr(exe, '/');
    if (!slash) return NULL;
    *slash = 0;
    char *file = format("%s/../Frameworks/%s.duckdb_extension", exe, name);
    if (file && !extension_access(file)) return file;
    free(file);
#else
    (void)name;
#endif
    return NULL;
}

// Connectors load when they are first used. HTTPFS has settings that must be
// in place before the configuration locks. Avro uses DuckDB's C interface,
// which only LOAD supports, and that stops working then too.
static bool load_extensions(Query *q) {
    for (size_t i = 0; i < 2; i++) {
        char *own = own_extension(extensions[i]);
        char *file = own ? NULL : extension_file(extensions[i]);
        char *path = file ? literal(file) : NULL;
        Workspace *w = q->workspace;
        if (own ? pond_plugin_load_ours(q->conn, extensions[i], own, w->load_error, sizeof(w->load_error)) :
                  path && query(q, NULL, "LOAD %s", path)) w->extensions |= 1u << i;
        free(path);
        free(file);
        free(own);
    }
    q->error[0] = 0;
#ifdef POND_WINDOWS_STATIC_EXTENSIONS
    // MinGW has no signed binaries for these two extensions. Windows
    // packages that link both archives register them before startup.
    for (size_t i = 1; i <= 2; i++) {
        if (!query(q, NULL, "LOAD %s", extensions[i])) return false;
        q->workspace->extensions |= 1u << i;
    }
#endif
    if (pond_remote_load((uintptr_t)q, "httpfs")) {
        // httpfs imports the process proxy on load. Direct requests and
        // signed connections must only use PondPilot's explicit routing
        // and per-source settings, including when another extension opens
        // a connection during its own initialization.
        if (!execute(q, "SET GLOBAL http_proxy=''; SET GLOBAL http_proxy_username=''; "
                        "SET GLOBAL http_proxy_password=''; SET GLOBAL enable_global_s3_configuration=false; "
                        "SET GLOBAL http_timeout=15; SET GLOBAL http_retries=2; SET GLOBAL enable_server_cert_verification=true", NULL))
            return false;
        static const char *const roots[] = {
            "/etc/ssl/certs/ca-certificates.crt", "/etc/pki/tls/certs/ca-bundle.crt", "/etc/ssl/cert.pem"
        };
        for (size_t i = 0; i < sizeof(roots) / sizeof(*roots); i++) {
            char *ca = canonical(roots[i]);
            if (!ca) continue;
            if (!file_identity(ca, &q->workspace->ca_id)) { free(ca); continue; }
            q->workspace->ca = ca;
            char *value = literal(ca);
            bool ok = value && query(q, NULL, "SET GLOBAL ca_cert_file=%s", value);
            free(value);
            if (!ok) return false;
            break;
        }
    }
    return true;
}

#define POND_IDLE_SECONDS 2
#define POND_CACHE_KEPT (256u << 20)

static void *keep_cache(void *ctx) {
    Workspace *w = ctx;
    pthread_mutex_lock(&w->idle);
    while (!w->closing) {
        if (!w->used) { pthread_cond_wait(&w->wake, &w->idle); continue; }
        // Connectors have their own workers. A cache that still changes is in
        // use, whoever is reading.
        uint64_t before = pond_cached_bytes(w->cache);
        struct timespec until;
        clock_gettime(CLOCK_REALTIME, &until);
        until.tv_sec += POND_IDLE_SECONDS;
        w->used = false;
        while (!w->closing && !w->used && pthread_cond_timedwait(&w->wake, &w->idle, &until) != ETIMEDOUT) {}
        if (w->closing || w->used) continue;
        uint64_t after = pond_cached_bytes(w->cache);
        if (atomic_load(&w->active) || before != after) { w->used = true; continue; }
        if (after <= POND_CACHE_KEPT) continue;
        pthread_mutex_unlock(&w->idle);
        pond_drop_cache(w->cache);
        pthread_mutex_lock(&w->idle);
    }
    pthread_mutex_unlock(&w->idle);
    return NULL;
}

static void cache_used(Workspace *w) {
    pthread_mutex_lock(&w->idle);
    w->used = true;
    pthread_cond_signal(&w->wake);
    pthread_mutex_unlock(&w->idle);
}

static void release_workspace(Workspace *w) {
    if (!w || atomic_fetch_sub(&w->owners, 1) != 1) return;
    if (w->keeping) {
        pthread_mutex_lock(&w->idle);
        w->closing = true;
        pthread_cond_signal(&w->wake);
        pthread_mutex_unlock(&w->idle);
        pthread_join(w->keeper, NULL);
    }
    duckdb_disconnect(&w->cache);
    pthread_cond_destroy(&w->wake);
    pthread_mutex_destroy(&w->idle);
    pthread_mutex_destroy(&w->loading);
    pthread_rwlock_destroy(&w->gate);
    if (w->db_path && w->sources) {
        Query cleanup = { .workspace = w };
        if (duckdb_connect(w->db, &cleanup.conn) != DuckDBSuccess || !clear_file_views(&cleanup))
            fputs("PondPilot will retry file-view cleanup on next open.\n", stderr);
        duckdb_disconnect(&cleanup.conn);
    }
    duckdb_close(&w->db);
    if (w->scratch) {
        // DuckDB releases its own spill files when the last session closes.
        // Never recursively remove a directory on behalf of a query.
#ifdef _WIN32
        pond_win_remove(w->scratch, true);
#else
        rmdir(w->scratch);
#endif
        free(w->scratch);
    }
    pthread_mutex_destroy(&w->mutation);
    pthread_mutex_destroy(&w->registry);
    pthread_rwlock_destroy(&w->catalog);
    free_sources(w->sources);
    free_attachments(w->attachments);
    free_servers(w);
    while (w->remote) {
        Grant *next = w->remote->next;
        free(w->remote->url);
        free(w->remote);
        w->remote = next;
    }
    free(w->db_path);
    free(w->ca);
    free(w);
}

static uint64_t open_failed(Query *q, const char *error) {
    snprintf(open_error, sizeof(open_error), "%s", error && *error ? error : "Could not open DuckDB.");
    pond_close((uintptr_t)q);
    return 0;
}

static bool start_session(Query *q) {
    return execute(q, "SET enable_progress_bar_print=false; SET enable_progress_bar=true; USE pondpilot; SET search_path='pondpilot.main,memory.main'", NULL);
}

static char *transient_directory(void) {
    const char *vars[] = {"TMPDIR", "TEMP", "TMP", "HOME"};
    for (size_t i = 0; i < sizeof(vars) / sizeof(*vars); ++i) {
        const char *root = getenv(vars[i]);
        if (!root || !*root) continue;
#ifdef _WIN32
        char *path = pond_win_private_dir(root);
        if (path) return path;
#else
        char *path = format("%s/.pondpilot-XXXXXX", root);
        if (!path) return NULL;
        if (mkdtemp(path)) return path;
        free(path);
#endif
    }
    return NULL;
}

// The system allocator keeps large freed blocks to itself on a Mac and on
// Windows, long after DuckDB is done with them. DuckDB's own pool can return
// them. On Linux its allocator already does.
static bool reserve_blocks(duckdb_config config) {
#if defined(__linux__)
    (void)config;
    return true;
#else
    char size[32];
    snprintf(size, sizeof(size), "%lluB", (unsigned long long)pond_memory_goal());
    return duckdb_set_config(config, "block_allocator_memory", size) == DuckDBSuccess;
#endif
}

uint64_t pond_workspace(const char *db_path) {
    if (!pond_compatible()) return open_failed(NULL, "PondPilot requires DuckDB 2.0.1.");
    Query *q = calloc(1, sizeof(*q));
    Workspace *w = calloc(1, sizeof(*w));
    if (!q || !w) { free(q); free(w); return open_failed(NULL, "Could not allocate workspace."); }
    q->workspace = w;
    w->owners = 1;
    w->revision = 1;
    pthread_mutex_init(&w->mutation, NULL);
    pthread_mutex_init(&w->registry, NULL);
    pthread_rwlock_init(&w->catalog, NULL);
    pthread_mutex_init(&w->idle, NULL);
    pthread_mutex_init(&w->loading, NULL);
    pthread_rwlock_init(&w->gate, NULL);
    pthread_cond_init(&w->wake, NULL);
    duckdb_config config = NULL;
    char *reason = NULL;
    bool opened = duckdb_create_config(&config) == DuckDBSuccess &&
          duckdb_set_config(config, "allow_persistent_secrets", "false") == DuckDBSuccess &&
          duckdb_set_config(config, "autoinstall_known_extensions", "false") == DuckDBSuccess &&
          duckdb_set_config(config, "autoload_known_extensions", "false") == DuckDBSuccess &&
          reserve_blocks(config) &&
          duckdb_open_ext(NULL, &w->db, config, &reason) == DuckDBSuccess &&
          duckdb_connect(w->db, &q->conn) == DuckDBSuccess;
    duckdb_destroy_config(&config);
    if (!opened) {
        open_failed(q, reason);
        duckdb_free(reason);
        return 0;
    }
#if defined(__linux__)
    // DuckDB can size its pool for the whole host even when the process
    // runs in a restricted CPU set. Respect a lower cgroup default too.
    cpu_set_t cpus;
    if (sched_getaffinity(0, sizeof(cpus), &cpus) == 0) {
        int available = CPU_COUNT(&cpus);
        if (available > 0 && available < sysconf(_SC_NPROCESSORS_ONLN) &&
            !query(q, NULL, "SET threads=least(current_setting('threads'), %d)", available))
            return open_failed(q, q->error);
    }
#endif
    if (!pond_limit_memory(q->conn)) return open_failed(q, "Could not set DuckDB's memory limit.");
    if (!pond_add_excel(w->db)) return open_failed(q, "Could not load the Excel reader.");
    if (!load_extensions(q)) return open_failed(q, q->error);
    // DuckDB can sort by one column and fetch the others for the rows it
    // returns, but by default only for 50 rows, fewer than a page. Parquet
    // files are read page by page too, and shouldn't be opened from scratch.
    // A checkpoint renumbers rows, so other tabs must know of each one. Without
    // this limit DuckDB starts its own at the end of a large write. The app
    // runs one soon after every write.
    if (!execute(q, "SET GLOBAL checkpoint_threshold='1TB'", NULL)) return open_failed(q, q->error);
    if (!execute(q, "SET GLOBAL late_materialization_max_rows=256; SET GLOBAL dynamic_or_filter_threshold=256; "
                    "SET GLOBAL parquet_metadata_cache=true", NULL)) return open_failed(q, q->error);
    if (!pond_add_readstat(w->db, q->conn)) return open_failed(q, "Could not load the ReadStat reader.");
    if (!pond_add_snapshot_scan(q->conn)) return open_failed(q, "Could not register the result reader.");
    if (!pond_add_secrets(q->conn)) return open_failed(q, "Could not prepare session credentials.");
    if (!pond_add_servers(q->conn)) return open_failed(q, "Could not prepare the list of servers.");
    bool persistent = db_path && *db_path;
    if (!persistent && !(w->scratch = transient_directory()))
        return open_failed(q, "Cannot create a private directory for temporary query data.");
    char *path = literal(persistent ? db_path : ":memory:");
    char *temp = persistent ? format("%s.tmp", db_path) : NULL;
    char *spill = literal(persistent ? temp : w->scratch);
    bool ok = path && spill && query(q, NULL, "SET temp_directory=%s", spill) &&
        query(q, NULL, "ATTACH %s AS pondpilot", path);
    free(path);
    free(spill);
    free(temp);
    if (!ok) return open_failed(q, q->error);
    if (persistent) {
        w->db_path = canonical(db_path);
        if (!w->db_path) return open_failed(q, "Cannot resolve managed database.");
    }
    if (!pond_guard_client(q->conn, NULL, w->db_path) || !apply_grants(q, w->sources) ||
        !execute(q, "SET allowed_configs=['schema','search_path','timezone','calendar','default_order',"
                    "'default_null_order','enable_progress_bar','enable_progress_bar_print']; SET enable_external_access=false; SET lock_configuration=true", NULL) ||
        !start_session(q) || (persistent && !clear_file_views(q))) return open_failed(q, q->error);
    // Without this thread DuckDB keeps its cache, and everything still works.
    w->keeping = duckdb_connect(w->db, &w->cache) == DuckDBSuccess &&
                 pthread_create(&w->keeper, NULL, keep_cache, w) == 0;
    return (uintptr_t)q;
}

int64_t pond_workspace_error(char *dst, size_t cap) { return pond_read(0, 0, 0, 0, dst, cap); }
uint64_t pond_open(void) { return pond_workspace(""); }

uint64_t pond_session(uint64_t anchor) {
    Query *owner = (Query *)(uintptr_t)anchor;
    if (!owner) return open_failed(NULL, "Workspace unavailable.");
    Query *q = calloc(1, sizeof(*q));
    if (!q) return open_failed(NULL, "Could not allocate tab.");
    q->workspace = owner->workspace;
    atomic_fetch_add(&q->workspace->owners, 1);
    if (duckdb_connect(q->workspace->db, &q->conn) != DuckDBSuccess ||
        !pond_guard_client(q->conn, owner->conn, NULL) || !start_session(q))
        return open_failed(q, q->error);
    return (uintptr_t)q;
}

// Called with the workspace catalog lock. Matching the generation prevents a
// tab's old data view from silently switching to a replacement at the same name.
static bool binding_current(Query *q) {
    Source *s = q->binding ? find_source(q->workspace->sources, q->binding) : NULL;
    return s && s->generation == q->binding_generation;
}

static bool ensure_defaults(Query *q) {
    if (pond_search_catalogs(q->conn, false)) {
        if (!q->catalog.revision || q->catalog.revision == q->workspace->revision) return true;
        // A different tab may have dropped the default schema. An absent
        // catalog can also prevent DuckDB from binding this query.
        Rows schema = {0};
        duckdb_error_type error = DUCKDB_ERROR_INVALID;
        bool ok = read_rows(q, "SELECT 1 FROM duckdb_schemas() WHERE lower(database_name)=lower(current_database()) "
                               "AND lower(schema_name)=lower(current_schema()) "
                               "UNION ALL SELECT 1 FROM " POND_SERVERS ".main.spaces WHERE lower(catalog)=lower(current_database()) "
                               "AND lower(schema)=lower(current_schema()) LIMIT 1", &schema, &error);
        if (interrupted(q)) { release(&schema); return false; }
        bool missing = ok ? !schema.rows : error == DUCKDB_ERROR_BINDER || error == DUCKDB_ERROR_CATALOG;
        release(&schema);
        if (!missing) return ok;
    }
    if (!start_session(q)) return false;
    q->error[0] = 0;
    read_session(q);
    // Allow the user to explicitly select another catalog. Never submit the
    // script to a fallback target implicitly.
    if (q->op == RUN) {
        if (q->restore_db && *q->restore_db) return true;
        duckdb_extracted_statements parsed = NULL;
        idx_t n = duckdb_extract_statements(q->conn, q->sql, &parsed);
        bool selected = n && pond_statement(parsed, 0).kind == POND_USE;
        duckdb_destroy_extracted(&parsed);
        if (selected) return true;
    }
    return fail(q, "The active catalog or schema is unavailable. Switched to pondpilot.main. "
                   "Review the script before running it again.");
}

static bool source_operation(Operation op) {
    return op == REGISTER || op == REGISTER_BATCH || op == REMOVE ||
           op == REMOVE_WORKBOOK || op == REPLACE || op == WORKBOOK || op == REMOVE_BATCH;
}

static bool prepare_catalog(Query *q) {
    Workspace *w = q->workspace;
    if (!ensure_defaults(q)) return false;
    bool ok = true;
    Source *bound = NULL;
    if (q->op == RUN && !strcmp(q->path, "alias:")) {
        ok = unbind_source(q);
    } else if (source_operation(q->op) || (q->op == RUN && *q->path)) {
        ok = resolve_source(q, &bound);
    } else if (q->binding && !binding_current(q)) {
        ok = unbind_source(q);
    }
    if (ok && q->op == RUN && bound) ok = bind_source(q, bound);
    if (ok && (q->catalog.revision != w->revision || q->op == DESCRIBE))
        ok = metadata(q);
    return ok;
}

static bool prepare_sources(Query *q) {
    Workspace *w = q->workspace;
    bool changes = source_operation(q->op) ||
                   (q->op == RUN && *q->path && strncmp(q->path, "alias:", 6));
    if (changes && !lock_for_query(q, &w->mutation)) return false;
    bool ok = lock_catalog(q, changes);
    if (ok) {
        ok = prepare_catalog(q);
        pthread_rwlock_unlock(&w->catalog);
    }
    if (changes) pthread_mutex_unlock(&w->mutation);
    return ok;
}

static bool prepare_result(Query *q) {
    // A stored result never changes. A live one, or a large file, is read again
    // for every page.
    Workspace *w = q->workspace;
    if (atomic_load(&w->writers) || pthread_rwlock_tryrdlock(&w->catalog)) {
        // Another tab is importing. Nothing that this result needs has changed
        // before that import publishes a new revision.
        pthread_mutex_lock(&w->registry);
        bool same = q->checked == w->revision + 1 && (!q->binding || binding_current(q));
        pthread_mutex_unlock(&w->registry);
        if (same) return true;
        if (!lock_catalog(q, false)) return false;
    }
    bool ok = ensure_defaults(q);
    bool current = binding_current(q);
    if (ok && (current || !q->binding)) q->checked = w->revision + 1;
    if (ok && !current && q->binding) ok = unbind_source(q);
    pthread_rwlock_unlock(&q->workspace->catalog);
    if (ok && !current && q->preview)
        return fail(q, "This source has changed. Reopen its preview in the explorer.");
    return ok;
}

static void *worker(void *ctx) {
    Query *q = ctx;
    bool ok;
    pond_hold((uintptr_t)q);
    if (q->op == PAGE) ok = prepare_result(q) && fetch(q);
    else if (q->op == INSPECT) {
        release(&q->inspection);
        ok = prepare_result(q) && inspect(q);
    } else {
        ok = prepare_sources(q);
        if (ok && q->op == RUN) {
            ok = materialize(q) && fetch(q);
            // Inspections and catalog work on this connection are independent
            // of the result. Stop collecting inputs even on cancellation.
            if (!pond_track_result(q->conn, false) && ok)
                ok = fail(q, "Could not finish file tracking for this result.");
        }
    }
    if (!ok && !q->error[0]) fail(q, "Unable to complete this operation.");
    // USE and SET may have taken effect before a later statement was
    // cancelled. Always read back the actual defaults after the job settles.
    finish_work(q);
    if (q->op == RUN || q->op == DESCRIBE) read_session(q);
    pond_let_go((uintptr_t)q);
    atomic_store(&q->phase, Q_DONE);
    return NULL;
}

static bool assign(char **field, const char *text) {
    char *copy = strdup(text);
    if (!copy) return false;
    free(*field);
    *field = copy;
    return true;
}

static bool start(Query *q, Operation op, const char *path, const char *alias,
                  const char *sheet, const char *old, const char *sql) {
    if (!q || q->running) return false;
    if (q->review.sql && (op != RUN || strcmp(q->review.sql, sql))) pond_clear_attachments((uintptr_t)q);
    if (!assign(&q->path, path) || !assign(&q->alias, alias) ||
        !assign(&q->sheet, sheet) || !assign(&q->old_alias, old) || !assign(&q->sql, sql)) return false;
    q->op = op;
    free_sources(q->skipped);
    q->skipped = NULL;
    q->committed = false;
    atomic_store(&q->first_page, false);
    q->error[0] = 0;
    q->failure = (PondLocation){0};
    q->untouched = q->following = q->follow;
    q->follow = false;
    q->must_read = q->only_reads;
    q->only_reads = false;
    free_checks(&q->checking);
    q->checking = q->must_read ? q->checks : NULL;
    if (!q->must_read) free_checks(&q->checks);
    q->checks = NULL;
    atomic_store(&q->cancelled, false);
    atomic_store(&q->phase, Q_WORKING);
    q->running = pthread_create(&q->thread, NULL, worker, q) == 0;
    return q->running;
}

bool pond_start(uint64_t id, const char *path, const char *sql, const char *filter,
                uint64_t sort, bool descending, uint64_t offset, uint64_t limit) {
    return pond_start_grid(id, path, sql, filter, sort, descending, offset, limit, 0);
}

bool pond_start_grid(uint64_t id, const char *path, const char *sql, const char *filter,
                     uint64_t sort, bool descending, uint64_t offset, uint64_t limit, uint64_t visible) {
    Query *q = (Query *)(uintptr_t)id;
    if (!q || q->running) return false;
    if (!limit || !path || !sql || !filter) { pond_clear_attachments(id); return false; }
    if (!q->filter || strcmp(q->filter, filter)) q->counted = false;
    if (!assign(&q->filter, filter)) { pond_clear_attachments(id); return false; }
    q->sort = sort;
    q->descending = descending;
    q->offset = offset;
    q->limit = limit;
    // A search of a live table hands off its first page too.
    bool streams = *path || *sql || (*filter && q->keyed);
    if (streams) q->partial = pond_preview_new(visible);
    bool started = (!streams || q->partial) && start(q, *path || *sql ? RUN : PAGE, path, "", "", "", sql);
    if (!started) {
        pond_preview_free(q->partial);
        q->partial = NULL;
        pond_clear_attachments(id);
    }
    return started;
}

void pond_resume(uint64_t id) {
    Query *q = (Query *)(uintptr_t)id;
    if (q && q->running) pond_preview_resume(q->partial, true);
}

bool pond_register(uint64_t id, const char *path, const char *alias, const char *sheet) {
    return path && *path && alias && sheet && start((Query *)(uintptr_t)id, REGISTER, path, alias, sheet, "", "");
}

bool pond_stage(uint64_t id, const char *path, const char *alias, const char *sheet) {
    Query *q = (Query *)(uintptr_t)id;
    if (!q || q->running || !path || !*path || !alias || !sheet) return false;
    Source *entry = new_source(alias, path, sheet, "", false);
    if (!entry) return false;
    if (q->batch_tail) q->batch_tail->next = entry;
    else q->batch = entry;
    q->batch_tail = entry;
    return true;
}

bool pond_register_batch(uint64_t id) {
    Query *q = (Query *)(uintptr_t)id;
    return q && q->batch && start(q, REGISTER_BATCH, "", "", "", "", "");
}

bool pond_remove_batch(uint64_t id) {
    Query *q = (Query *)(uintptr_t)id;
    return q && q->batch && start(q, REMOVE_BATCH, "", "", "", "", "");
}

void pond_clear_batch(uint64_t id) {
    Query *q = (Query *)(uintptr_t)id;
    if (!q || q->running) return;
    free_sources(q->batch);
    q->batch = q->batch_tail = NULL;
}

bool pond_remove(uint64_t id, const char *alias) {
    return alias && *alias && start((Query *)(uintptr_t)id, REMOVE, "", "", "", alias, "");
}

bool pond_remove_workbook(uint64_t id, const char *alias) {
    return alias && *alias && start((Query *)(uintptr_t)id, REMOVE_WORKBOOK, "", "", "", alias, "");
}

bool pond_replace(uint64_t id, const char *old, const char *path, const char *alias, const char *sheet) {
    return old && *old && path && *path && alias && sheet &&
           start((Query *)(uintptr_t)id, REPLACE, path, alias, sheet, old, "");
}

bool pond_named_workbook(uint64_t id, const char *old, const char *path, const char *prefix) {
    return old && path && prefix && (*old || *path) &&
           start((Query *)(uintptr_t)id, WORKBOOK, path, prefix, "", old, "");
}

bool pond_workbook(uint64_t id, const char *old, const char *path) {
    return pond_named_workbook(id, old, path, "");
}

bool pond_describe(uint64_t id) {
    return start((Query *)(uintptr_t)id, DESCRIBE, "", "", "", "", "");
}

bool pond_inspect(uint64_t id, const char *sql) {
    return sql && *sql && start((Query *)(uintptr_t)id, INSPECT, "", "", "", "", sql);
}

bool pond_restore(uint64_t id, const char *catalog, const char *schema, const char *search_path) {
    Query *q = (Query *)(uintptr_t)id;
    if (!q || q->running || !catalog || !schema || !search_path) return false;
    char *db = strdup(catalog), *ns = strdup(schema), *path = strdup(search_path);
    if (!db || !ns || !path) { free(db); free(ns); free(path); return false; }
    free(q->restore_db); q->restore_db = db;
    free(q->restore_schema); q->restore_schema = ns;
    free(q->restore_path); q->restore_path = path;
    return true;
}

bool pond_order(uint64_t id, const char *order) {
    Query *q = (Query *)(uintptr_t)id;
    return q && !q->running && order && assign(&q->order, order);
}

uint64_t pond_progress(uint64_t id) {
    Query *q = (Query *)(uintptr_t)id;
    if (!q || !q->running || atomic_load(&q->phase) != Q_WORKING) return 0;
    double percent = duckdb_query_progress(q->conn).percentage;
    return percent > 0.0 && percent <= 100.0 ? (uint64_t)(percent * 10.0) : 0;
}

void pond_cancel(uint64_t id) {
    Query *q = (Query *)(uintptr_t)id;
    QueryPhase expected = Q_WORKING;
    if (q && q->running && atomic_compare_exchange_strong(&q->phase, &expected, Q_INTERRUPTING)) {
        if (!atomic_exchange(&q->cancelled, true)) {
            q->cancelled_at = milliseconds();
            q->cut_at = q->cancelled_at + POND_CUT_AFTER;
        }
        duckdb_interrupt(q->conn);
        pond_preview_resume(q->partial, false);
        atomic_store(&q->phase, Q_WORKING);
    }
}

bool pond_ready(uint64_t id) {
    Query *q = (Query *)(uintptr_t)id;
    if (!q || !q->running) return true;
    if (atomic_load(&q->phase) != Q_DONE) {
        // An interrupt can arrive during the transition from bind to execute.
        if (atomic_load(&q->cancelled)) { pond_cancel(id); cut_when_due(q); }
        return false;
    }
    pthread_join(q->thread, NULL);
    q->running = false;
    pond_clear_attachments(id);
    if (q->op == REGISTER_BATCH || q->op == REMOVE_BATCH || q->op == WORKBOOK) pond_clear_batch(id);
    pond_preview_free(q->partial);
    q->partial = NULL;
    if (atomic_load(&q->cancelled) && q->error[0]) {
        q->failure = (PondLocation){0};
        fail(q, q->committed ? "Query cancelled. Earlier changes were committed." : "Query cancelled.");
    }
    if (q->op == RUN && q->error[0] && !q->untouched) {
        q->has_result = false;
        q->total = 0;
        release(&q->page);
        free_labels(q);
        pond_forget_snapshot(q->conn);
    }
    return true;
}

void pond_wait(uint64_t id) {
    Query *q = (Query *)(uintptr_t)id;
    if (q && q->running) pond_preview_resume(q->partial, false);
    while (!pond_ready(id)) {
        struct timespec delay = { .tv_nsec = 1000000 };
        nanosleep(&delay, NULL);
    }
}

static void free_query(Query *q) {
    const uint64_t id = (uintptr_t)q;
    pond_clear_attachments(id);
    pond_clear_batch(id);
    free_sources(q->skipped);
    release(&q->page);
    release(&q->schema);
    free_metadata(&q->catalog);
    release(&q->session);
    release(&q->inspection);
    free_labels(q);
    free(q->path);
    free_checks(&q->checks);
    free_checks(&q->checking);
    free(q->alias);
    free(q->sheet);
    free(q->old_alias);
    free(q->sql);
    free(q->filter);
    free(q->order);
    free(q->restore_db);
    free(q->restore_schema);
    free(q->restore_path);
    free(q->binding);
    free(q->indexed);
    free(q->views);
    duckdb_disconnect(&q->conn);
    release_workspace(q->workspace);
    free(q);
}

static void *finish_query(void *q) {
    pond_wait((uintptr_t)q);
    free_query(q);
    pond_orphan_done();
    return NULL;
}

bool pond_stuck(uint64_t id) {
    Query *q = (Query *)(uintptr_t)id;
    return q && q->running && q->cut_at && atomic_load(&q->cancelled) && q->workspace->servers &&
           milliseconds() > q->cancelled_at + POND_CUT_AFTER + POND_GIVE_UP_AFTER;
}

void pond_close(uint64_t id) {
    Query *q = (Query *)(uintptr_t)id;
    if (!q) return;
    pond_cancel(id);
    q->cut_at = milliseconds() + POND_CUT_ON_CLOSE;
    const uint64_t until = pond_stuck(id) ? 0 : milliseconds() + POND_GIVE_UP_AFTER;
    if (q->running) pond_preview_resume(q->partial, false);
    while (q->workspace->servers && !pond_ready(id)) {
        if (milliseconds() > until) { pond_orphan(finish_query, q); return; }
        struct timespec delay = { .tv_nsec = 1000000 };
        nanosleep(&delay, NULL);
    }
    pond_wait(id);
    free_query(q);
}

bool pond_result_revoked(uint64_t id) {
    Query *q = (Query *)(uintptr_t)id;
    return q && !q->running && q->has_result && pond_revoked_file(q->conn);
}

char *pond_result_sql(uint64_t id, uint64_t first, uint64_t count) {
    Query *q = (Query *)(uintptr_t)id;
    if (!q || q->running || !q->has_result) return NULL;
    if (q->preview) {
        pthread_rwlock_rdlock(&q->workspace->catalog);
        bool current = binding_current(q);
        pthread_rwlock_unlock(&q->workspace->catalog);
        if (!current) return NULL;
    }
    if (!refresh_views(q)) return NULL;
    if (count && has_index(q))
        return format("SELECT s.* EXCLUDE (pond_rowid) FROM temp.main.pond_source s JOIN (SELECT id, rowid AS n FROM temp.main.pond_rows "
                      "WHERE rowid >= %llu AND rowid < %llu) r ON s.pond_rowid = r.id ORDER BY r.n",
                      (unsigned long long)first, (unsigned long long)(first + count));
    return count ? format("SELECT * FROM temp.main.pond_visible LIMIT %llu OFFSET %llu", (unsigned long long)count, (unsigned long long)first) :
        strdup("SELECT * FROM temp.main.pond_visible");
}

duckdb_connection pond_result_conn(uint64_t id) {
    Query *q = (Query *)(uintptr_t)id;
    if (!q || q->running) return NULL;
    cache_used(q->workspace);
    return q->conn;
}

const char *pond_result_name(uint64_t id, uint64_t col) {
    Query *q = (Query *)(uintptr_t)id;
    return q && !q->running && col < q->width ? q->names[col] : NULL;
}

const char *pond_result_type(uint64_t id, uint64_t col) {
    Query *q = (Query *)(uintptr_t)id;
    return q && !q->running && col < q->width ? q->types[col] : NULL;
}

static Rows *rows_of(Query *q, uint32_t kind) {
    switch (kind) {
        case 2: case 5: return &q->page;
        case 3: return &q->schema;
        case 4: return &q->catalog.tables;
        case 7: return &q->session;
        case 9: return &q->catalog.columns;
        case 10: return &q->catalog.links;
        case 12: return &q->inspection;
        case 13: return &q->catalog.schemas;
        default: return NULL;
    }
}

uint64_t pond_count(uint64_t id, uint32_t kind) {
    Query *q = (Query *)(uintptr_t)id;
    if (!q) return 0;
    if (q->running) {
        if (pond_partial_count(q->partial, 14) && pond_partial_count(q->partial, 2))
            return pond_partial_count(q->partial, kind);
        if (!atomic_load(&q->first_page)) return 0;
        if (kind == 14) return q->page.rows;
        if (kind != 1 && kind != 2 && kind != 6) return 0;
    }
    switch (kind) {
        case 0: return q->total;
        case 21: return has_index(q);
        case 22: return q->workspace->revision;
        case 23: return atomic_load(&q->workspace->writes) - atomic_load(&q->workspace->checkpoints);
        case 24: return q->catalog.revision;
        case 25: return q->has_result;
        case 17: return q->failure.start;
        case 18: return q->failure.end;
        case 1: case 6: return q->width;
        case 16: {
            uint64_t count = 0;
            for (Attachment *a = q->review.files; a; a = a->next) count++;
            return count;
        }
        case 8: case 15: {
            Source *head = kind == 8 ? q->catalog.sources : q->error[0] ? NULL : q->skipped;
            uint64_t n = 0;
            for (Source *s = head; s; s = s->next) n++;
            return n;
        }
        case 11: return duckdb_column_count(&q->inspection.result);
        default: {
            Rows *r = rows_of(q, kind);
            return r ? r->rows : 0;
        }
    }
}

int64_t pond_read(uint64_t id, uint32_t kind, uint64_t row, uint64_t col, char *dst, size_t cap) {
    Query *q = (Query *)(uintptr_t)id;
    if (!q && kind) return -1;
    bool pending = q && q->running;
    if (pending && kind != 1 && kind != 2 && kind != 6) return -1;
    const char *s = NULL;
    size_t n;
    if (pending && pond_partial_count(q->partial, 14) && pond_partial_count(q->partial, 2)) {
        s = pond_partial_value(q->partial, kind, row, col, &n);
        if (!s) return -1;
    } else if (pending && !atomic_load(&q->first_page)) return -1;
    else if (kind == 7 && row == 0 && col == 3 && q->session.rows) {
        s = q->used_session_state ? "1" : "0";
        n = 1;
    } else if (kind == 16) {
        Attachment *a = q->review.files;
        while (a && row) { a = a->next; row--; }
        if (!a || col > 1) return -1;
        s = col ? a->alias : a->path;
        n = strlen(s);
    } else if (kind == 0 || kind == 1 || kind == 6 || kind == 8 || kind == 11 || kind == 15) {
        if (kind == 0) s = q ? q->error : open_error;
        if (kind == 1 && col < q->width) s = q->names[col];
        if (kind == 6 && col < q->width) s = q->types[col];
        if (kind == 8 || kind == 15) {
            Source *source = kind == 8 ? q->catalog.sources : q->error[0] ? NULL : q->skipped;
            while (source && row) { source = source->next; row--; }
            if (!source || col >= (kind == 8 ? 4 : 2)) return -1;
            const char *fields[] = {source->alias, source->path, source->sheet, source->qualified};
            s = fields[col + (kind == 15)];
        }
        if (kind == 11 && col < duckdb_column_count(&q->inspection.result))
            s = duckdb_column_name(&q->inspection.result, col);
        if (!s) return -1;
        n = strlen(s);
    } else {
        bool display = kind == 19 || kind == 20 || (pending && kind == 2);
        Rows *r = rows_of(q, display ? 2 : kind);
        if (r == &q->page) {
            if (col >= q->width) return -1;
            if (display && r->display) col = r->display[col];
        }
        duckdb_string_t *value = r ? cell(r, row, col) : NULL;
        if (!value) return -1;
        s = duckdb_string_t_data(value);
        n = duckdb_string_t_length(*value);
    }
    if (!cap || (!dst && !n) || (n > cap && (kind == 5 || kind == 20))) return (int64_t)n;
    if (!dst) return -1;
    if (n > cap) {
        n = cap;
        while (n && (s[n] & 0xc0) == 0x80) --n;
    }
    if (n) memcpy(dst, s, n);
    return (int64_t)n;
}
