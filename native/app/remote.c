#include "remote.h"
#include "duck.h"
#include "duck_bridge.h"
#include "vault.h"

#include <stdarg.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#ifdef _WIN32
#include <windows.h>
#else
#include <pthread.h>
#include <sched.h>
#endif

typedef enum { ACTIVE, INTERRUPTING, CANCELLED, FINISHING, DONE } Phase;

typedef struct {
    char **items;
    size_t count, capacity;
} Names;

// The connection is never a tab connection. ATTACH is visible across the
// workspace, while a connector's prepared statements and current schema are not.
typedef struct {
    uint64_t id;
    duckdb_connection conn;
    char *kind, *alias, *target, *storage, *oauth, *create, *attach, *params[3], *account;
    Names catalogs, grants;
    bool secret, attached, running, kept;
    time_t cancelled_at;
    PondRemoteVault vault;
    // Unlocking the store waits for the user, not for the server.
    PondVaultWait *wait;
    atomic_bool unlocking;
    enum { TEST, CONNECT, REFRESH, DISCONNECT } op;
    // Once finishing starts, neither cancellation nor an interrupt can
    // invalidate a mandatory DETACH, DROP SECRET or permission update.
    _Atomic Phase phase;
    PondRemoteStatus status;
#ifdef _WIN32
    HANDLE thread;
#else
    pthread_t thread;
#endif
} Remote;

static time_t now(void) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return t.tv_sec;
}

static Remote *remote(uint64_t handle) { return (Remote *)(uintptr_t)handle; }

static bool cancelled(const Remote *r) {
    int phase = atomic_load(&r->phase);
    return phase == INTERRUPTING || phase == CANCELLED;
}

static char *format(const char *fmt, ...) {
    va_list args;
    va_start(args, fmt);
    const int len = vsnprintf(NULL, 0, fmt, args);
    va_end(args);
    if (len < 0) return NULL;
    char *s = malloc((size_t)len + 1);
    if (!s) return NULL;
    va_start(args, fmt);
    vsnprintf(s, (size_t)len + 1, fmt, args);
    va_end(args);
    return s;
}

static char *quoted(const char *name, char delim) {
    char *out = malloc(2 * strlen(name) + 3);
    if (!out) return NULL;
    char *p = out;
    *p++ = delim;
    while (*name) {
        if (*name == delim) *p++ = delim;
        *p++ = *name++;
    }
    *p++ = delim;
    *p = 0;
    return out;
}

static void clear_params(Remote *r) {
    for (size_t i = 0; i < 3; i++) {
        char *s = r->params[i];
        if (s) {
            volatile char *p = s;
            for (size_t n = strlen(s); n; n--) *p++ = 0;
            free(s);
            r->params[i] = NULL;
        }
    }
}

static void clear_names(Names *list) {
    for (size_t i = 0; i < list->count; i++) free(list->items[i]);
    free(list->items);
    *list = (Names){0};
}

static bool contains(const Names *list, const char *name) {
    for (size_t i = 0; i < list->count; i++)
        if (!strcmp(list->items[i], name)) return true;
    return false;
}

static bool append(Names *list, const char *name) {
    if (list->count == list->capacity) {
        const size_t cap = list->capacity ? list->capacity * 2 : 8;
        char **next = realloc(list->items, cap * sizeof(char *));
        if (!next) return false;
        list->capacity = cap;
        list->items = next;
    }
    char *copy = strdup(name);
    if (!copy) return false;
    list->items[list->count++] = copy;
    return true;
}

static bool grant(Remote *r, const char *url) {
    if (!url || !*url) return false;
    if (contains(&r->grants, url)) return true;
    if (!append(&r->grants, url)) return false;
    if (pond_remote_grant(r->id, url, true)) return true;
    free(r->grants.items[--r->grants.count]);
    return false;
}

static bool revoke(Remote *r) {
    size_t retained = 0;
    for (size_t i = 0; i < r->grants.count; i++) {
        char *url = r->grants.items[i];
        if (pond_remote_grant(r->id, url, false)) free(url);
        else r->grants.items[retained++] = url;
    }
    r->grants.count = retained;
    return retained == 0;
}

static bool kind(const Remote *r, const char *name) { return !strcmp(r->kind, name); }
static bool warehouse(const Remote *r) { return kind(r, "snowflake") || kind(r, "databricks") || kind(r, "bigquery"); }
static bool server(const Remote *r) { return kind(r, "postgres") || kind(r, "mysql") || kind(r, "mssql") || warehouse(r); }
static const char *extension(const Remote *r) {
    return kind(r, "postgres") ? "postgres_scanner" : kind(r, "mysql") ? "mysql_scanner" : r->kind;
}

// Only these classifications cross the FFI. DuckDB diagnostics may contain
// SQL excerpts, Authorization headers, reflected credentials or signed URLs.
static PondRemoteStatus classify(const char *s) {
    if (!s) return REMOTE_FAILED;
    if (strstr(s, "HTTP 401") || strstr(s, "HTTP 403") || strstr(s, "AccessDenied") ||
        strstr(s, "Unauthorized") || strstr(s, "not authenticated") || strstr(s, "Forbidden") || strstr(s, "Invalid token") ||
        strstr(s, "Authentication") || strstr(s, "authentication failed"))
        return REMOTE_AUTH;
    if (strstr(s, "certificate") || strstr(s, "SSL") || strstr(s, "TLS"))
        return REMOTE_CERTIFICATE;
    if (strstr(s, "timed out") || strstr(s, "Timeout") || strstr(s, "timeout"))
        return REMOTE_TIMEOUT;
    if (strstr(s, "already exists") || strstr(s, "already attached") ||
        strstr(s, "already in use") || strstr(s, "Unique file handle conflict"))
        return REMOTE_CONFLICT;
    if (strstr(s, "Permission Error") || strstr(s, "disabled by configuration"))
        return REMOTE_DENIED;
    if (strstr(s, "HTTP 404") || strstr(s, "database does not exist") ||
        strstr(s, "not a valid") || strstr(s, "not a DuckDB") ||
        strstr(s, "Invalid database")) return REMOTE_FORMAT;
    if (strstr(s, "HTTP Error") || strstr(s, "connect") || strstr(s, "CORS") ||
        strstr(s, "resolve host") || strstr(s, "Failed to send")) return REMOTE_NETWORK;
    return REMOTE_FAILED;
}

// The messages of both servers name the host and user, never a password. Each
// address that was tried adds its own line, so look for the clearest one first.
static PondRemoteStatus classify_server(const char *s) {
    static const struct { const char *text; PondRemoteStatus status; } known[] = {
        // Snowflake and Databricks name their errors with numbers and codes.
        {"Not found: Dataset", REMOTE_DATABASE}, {"Not found: Project", REMOTE_DATABASE}, {"Project ID", REMOTE_DATABASE}, {"Access Denied", REMOTE_AUTH},
        {"HTTP: 404", REMOTE_ACCOUNT_NAME}, {"Multi-factor", REMOTE_FACTOR}, {"MFA", REMOTE_FACTOR},
        {"CATALOG_NOT_FOUND", REMOTE_DATABASE}, {"NO_SUCH_CATALOG", REMOTE_DATABASE}, {"does not exist or not authorized", REMOTE_DATABASE},
        {"endpoint id", REMOTE_WAREHOUSE}, {"RESOURCE_DOES_NOT_EXIST", REMOTE_WAREHOUSE}, {"No active warehouse", REMOTE_WAREHOUSE},
        {"HTTP 401", REMOTE_AUTH}, {"token request failed", REMOTE_AUTH}, {"HTTP 403", REMOTE_AUTH}, {"Incorrect username", REMOTE_AUTH}, {"JWT token", REMOTE_AUTH},
        {"(08004)", REMOTE_AUTH}, {"private key", REMOTE_KEY}, {"SSL CA cert", REMOTE_CERTIFICATE}, {"SSL connect error", REMOTE_CERTIFICATE}, {"resolve hostname", REMOTE_NETWORK},
        {"error 4060", REMOTE_DATABASE}, {"error 4063", REMOTE_DATABASE}, {"error 18456", REMOTE_AUTH}, {"Login failed", REMOTE_AUTH},
        {"PRELOGIN", REMOTE_PROTOCOL}, {"Browser", REMOTE_INSTANCE},
        {"no encryption", REMOTE_ENCRYPTED}, {"insecure transport", REMOTE_ENCRYPTED},
        {"does not support SSL", REMOTE_PLAINTEXT}, {"server does not support it", REMOTE_PLAINTEXT},
        {"authentication", REMOTE_AUTH}, {"Access denied", REMOTE_AUTH}, {"no pg_hba.conf entry", REMOTE_AUTH},
        {"no password supplied", REMOTE_AUTH}, {"role \"", REMOTE_AUTH}, {"permission denied", REMOTE_AUTH},
        {"Unknown database", REMOTE_DATABASE}, {"FATAL:  database \"", REMOTE_DATABASE},
        {"invalid response to SSL negotiation", REMOTE_PROTOCOL}, {"initial communication packet", REMOTE_PROTOCOL},
        {"certificate", REMOTE_CERTIFICATE}, {"SSL error", REMOTE_CERTIFICATE}, {"already exists", REMOTE_CONFLICT},
        {"timeout expired", REMOTE_TIMEOUT}, {"timed out", REMOTE_TIMEOUT},
        {"Interrupted", REMOTE_CANCELLED}, {"INTERRUPT", REMOTE_CANCELLED},
        {"connect", REMOTE_NETWORK}, {"translate host name", REMOTE_NETWORK}, {"Unknown server host", REMOTE_NETWORK},
    };
    for (size_t i = 0; s && i < sizeof(known) / sizeof(*known); i++) if (strstr(s, known[i].text)) return known[i].status;
    return REMOTE_FAILED;
}

static bool prefix(const char *s, const char *start) {
    return !strncmp(s, start, strlen(start));
}

// A catalog can name data files, but it cannot authorize new hosts,
// directories, queries, or traversal. Each discovered file receives a distinct
// grant within the storage root reviewed by the user.
static bool safe_path(const char *path) {
    if (strpbrk(path, "\\\"#\r\n\t*") || strstr(path, "..")) return false;
    for (const char *p = path; *p; p++) {
        if (*p != '%') continue;
        if (!p[1] || !p[2]) return false;
        if (p[1] == '2' && (p[2] == 'E' || p[2] == 'e' || p[2] == '5')) return false;
        if (p[1] == '5' && (p[2] == 'C' || p[2] == 'c')) return false;
        if (p[1] == '0') return false;
    }
    return true;
}

static bool data_path(Remote *r, const char *path) {
    size_t len = strlen(r->storage);
    return len && r->storage[len - 1] == '/' && prefix(path, r->storage) &&
        path[len] && !strchr(path, '?') && safe_path(path);
}

// The Iceberg REST config response determines the catalog prefix, namespaces,
// table names and page tokens. Only retry a genuine DuckDB permission refusal
// from our own metadata queries, for one exact path in the reviewed scope.
// Never parse an arbitrary server's error body as a grant request.
static bool iceberg_grant(Remote *r, duckdb_result *result, PondRemoteStatus *code) {
    static const char lead[] = "Permission Error: Cannot access ";
    static const char tail[] = "\" - file system operations are disabled by configuration";
    const char *msg = duckdb_result_error(result);
    if (duckdb_result_error_type(result) != DUCKDB_ERROR_PERMISSION || !msg || !prefix(msg, lead))
        return false;
    const char *start = msg + sizeof(lead) - 1;
    if (prefix(start, "file ")) start += 5;
    if (*start++ != '"') return false;
    const char *end = strchr(start, '"');
    if (!end || !prefix(end, tail)) return false;
    const char next = end[sizeof(tail) - 1];
    if (next && next != '\n') return false;
    char *url = strndup(start, (size_t)(end - start));
    if (!url) return false;
    bool allowed = prefix(url, r->target) && prefix(url + strlen(r->target), "/v1/") && safe_path(url);
    allowed = allowed || data_path(r, url);
    if (!allowed) *code = REMOTE_STORAGE;
    bool added = allowed && !contains(&r->grants, url) && grant(r, url);
    free(url);
    return added;
}

static PondRemoteStatus run(Remote *r, const char *sql, duckdb_result *out) {
    if (!sql) return REMOTE_FAILED;
    while (!cancelled(r)) {
        duckdb_result result = {0};
        int http_status = 0;
        duckdb_state status = kind(r, "iceberg") && r->op == REFRESH && *r->oauth
            ? pond_iceberg_query(r->conn, r->target, sql, &result, &http_status)
            : duckdb_query(r->conn, sql, &result);
        if (http_status) {
            duckdb_destroy_result(&result);
            return http_status == 404 ? REMOTE_FORMAT : REMOTE_AUTH;
        }
        if (status == DuckDBSuccess) {
            if (out) *out = result;
            else duckdb_destroy_result(&result);
            return REMOTE_OK;
        }
        PondRemoteStatus code = classify(duckdb_result_error(&result));
        const bool retry = kind(r, "iceberg") && iceberg_grant(r, &result, &code);
        duckdb_destroy_result(&result);
        if (!retry) return code;
    }
    return REMOTE_CANCELLED;
}

static PondRemoteStatus create_secret(Remote *r) {
    if (!*r->create) return REMOTE_OK;
    duckdb_prepared_statement stmt = NULL;
    duckdb_result result = {0};
    PondRemoteStatus code = REMOTE_FAILED;
    if (duckdb_prepare(r->conn, r->create, &stmt) != DuckDBSuccess) {
        code = classify(duckdb_prepare_error(stmt));
        goto done;
    }
    idx_t count = duckdb_nparams(stmt);
    if (count > 3) goto done;
    for (idx_t i = 0; i < count; i++)
        if (duckdb_bind_varchar(stmt, i + 1, r->params[i]) != DuckDBSuccess) goto done;
    if (cancelled(r)) goto done;
    code = duckdb_execute_prepared(stmt, &result) == DuckDBSuccess
        ? REMOTE_OK : classify(duckdb_result_error(&result));
    // An interrupted statement can store the secret without a rollback. Drop
    // it during cleanup unless another connection already owns the name.
    r->secret = code != REMOTE_CONFLICT;
done:
    duckdb_destroy_result(&result);
    duckdb_destroy_prepare(&stmt);
    return code;
}

static char *text_at(duckdb_data_chunk chunk, idx_t col, idx_t row) {
    duckdb_vector v = duckdb_data_chunk_get_vector(chunk, col);
    uint64_t *validity = duckdb_vector_get_validity(v);
    if (validity && !duckdb_validity_row_is_valid(validity, row)) return NULL;
    duckdb_string_t *values = duckdb_vector_get_data(v);
    uint32_t n = duckdb_string_t_length(values[row]);
    const char *data = duckdb_string_t_data(&values[row]);
    if (memchr(data, 0, n)) return NULL;
    return strndup(data, n);
}

static PondRemoteStatus read_names(Remote *r, const char *sql, Names *names) {
    duckdb_result result;
    PondRemoteStatus code = run(r, sql, &result);
    if (code != REMOTE_OK) return code;
    duckdb_data_chunk chunk;
    while (code == REMOTE_OK && (chunk = duckdb_fetch_chunk(result))) {
        for (idx_t row = 0; row < duckdb_data_chunk_get_size(chunk); row++) {
            char *name = text_at(chunk, 0, row);
            if (!name || !append(names, name)) code = REMOTE_FAILED;
            free(name);
            if (code != REMOTE_OK) break;
        }
        duckdb_destroy_data_chunk(&chunk);
    }
    if (code == REMOTE_OK && duckdb_result_error(&result)) code = classify(duckdb_result_error(&result));
    duckdb_destroy_result(&result);
    return code;
}

static const char md_list[] =
    "SELECT database_name FROM duckdb_databases() WHERE type = 'motherduck' ORDER BY database_name";

// The plug-in runs in its single attach mode, where detaching is local to this
// workspace. That mode has no "attach everything", so name each database.
static PondRemoteStatus motherduck(Remote *r) {
    static const char *const lists[] = {
        "SELECT fully_qualified_name FROM md_all_databases() WHERE type LIKE 'motherduck%'",
        "SELECT url FROM md_information_schema.shared_with_me",
    };
    for (size_t n = 0; n < sizeof(lists) / sizeof(lists[0]); n++) {
        Names available = {0};
        PondRemoteStatus code = read_names(r, lists[n], &available);
        // The first request also checks the token. An account without access
        // to its shares can still use its own databases.
        if (!n) {
            if (code == REMOTE_OK && !pond_motherduck_seal(r->conn)) code = REMOTE_FAILED;
            if (code != REMOTE_OK) { clear_names(&available); return code; }
            r->attached = true;
        }
        for (size_t i = 0; i < available.count && !cancelled(r); i++) {
            const char *uri = available.items[i];
            if (!prefix(uri, "md:") || !uri[3] || strpbrk(uri, "?#")) continue;
            char *q = quoted(uri, '\'');
            char *sql = q ? format("ATTACH IF NOT EXISTS %s", q) : NULL;
            run(r, sql, NULL);
            free(sql);
            free(q);
        }
        clear_names(&available);
    }
    if (cancelled(r)) return REMOTE_CANCELLED;
    Names attached = {0};
    PondRemoteStatus code = read_names(r, md_list, &attached);
    if (code == REMOTE_OK && attached.count) {
        clear_names(&r->catalogs);
        r->catalogs = attached;
        return REMOTE_OK;
    }
    clear_names(&attached);
    return code == REMOTE_OK ? REMOTE_FAILED : code;
}

static char *lake_files_sql(const char *catalog, const char *schema, const char *name) {
    char *s = quoted(schema, '\''), *t = quoted(name, '\'');
    char *sql = s && t ? format("SELECT unnest([data_file, delete_file]) AS f FROM "
        "ducklake_list_files(%s, %s, schema => %s)", catalog, t, s) : NULL;
    free(s);
    free(t);
    return sql;
}

static char *iceberg_files_sql(const char *catalog, const char *schema, const char *name) {
    char *db = quoted(catalog, '"'), *s = quoted(schema, '"'), *t = quoted(name, '"');
    char *table = db && s && t ? format("%s.%s.%s", db, s, t) : NULL;
    char *literal = table ? quoted(table, '\'') : NULL;
    char *sql = literal ? format("SELECT file_path FROM iceberg_files(%s)", literal) : NULL;
    free(db);
    free(s);
    free(t);
    free(table);
    free(literal);
    return sql;
}

static PondRemoteStatus storage_files(Remote *r, const char *catalog, const char *schema, const char *name) {
    char *sql = kind(r, "iceberg") ? iceberg_files_sql(r->alias, schema, name)
                                  : lake_files_sql(catalog, schema, name);
    duckdb_result files;
    PondRemoteStatus code = run(r, sql, &files);
    free(sql);
    if (code != REMOTE_OK) return code;
    duckdb_data_chunk chunk;
    while (code == REMOTE_OK && (chunk = duckdb_fetch_chunk(files))) {
        for (idx_t row = 0; row < duckdb_data_chunk_get_size(chunk); row++) {
            char *file = text_at(chunk, 0, row);
            if (!file) continue; // A DuckLake delete file is optional.
            if (!data_path(r, file) || !grant(r, file)) code = REMOTE_STORAGE;
            free(file);
            if (code != REMOTE_OK) break;
        }
        duckdb_destroy_data_chunk(&chunk);
    }
    if (code == REMOTE_OK && duckdb_result_error(&files)) code = classify(duckdb_result_error(&files));
    duckdb_destroy_result(&files);
    return code;
}

static PondRemoteStatus list_server(Remote *r) {
    char error[1024];
    if (cancelled(r)) return REMOTE_CANCELLED;
    char *secret = format("pond_remote_%s", r->alias);
    const bool listed = secret && pond_list_server(r->conn, r->alias, secret, error, sizeof(error));
    free(secret);
    return listed ? REMOTE_OK : secret ? classify_server(error) : REMOTE_FAILED;
}

static PondRemoteStatus attach_server(Remote *r) {
    duckdb_result result = {0};
    PondRemoteStatus code = pond_attach_server(r->conn, r->attach, &result) == DuckDBSuccess
        ? REMOTE_OK : classify_server(duckdb_result_error(&result));
    duckdb_destroy_result(&result);
    if (code != REMOTE_OK) return code;
    r->attached = true;
    return list_server(r);
}

static PondRemoteStatus discover(Remote *r) {
    if (kind(r, "motherduck")) return motherduck(r);
    char *catalog = quoted(r->alias, '\'');
    if (!catalog) return REMOTE_FAILED;
    char *sql = format("SELECT database_name FROM duckdb_databases() WHERE database_name = %s", catalog);
    Names found = {0};
    PondRemoteStatus code = read_names(r, sql, &found);
    free(sql);
    if (code == REMOTE_OK && found.count != 1) code = REMOTE_FAILED;
    clear_names(&found);
    if (code != REMOTE_OK || !(kind(r, "iceberg") || kind(r, "ducklake"))) {
        free(catalog);
        return code;
    }
    sql = format("SELECT table_schema, table_name FROM information_schema.tables "
                 "WHERE table_catalog = %s AND table_type = 'BASE TABLE'", catalog);
    duckdb_result tables;
    code = run(r, sql, &tables);
    free(sql);
    if (code == REMOTE_OK) {
        duckdb_data_chunk chunk;
        while (code == REMOTE_OK && (chunk = duckdb_fetch_chunk(tables))) {
            for (idx_t row = 0; row < duckdb_data_chunk_get_size(chunk); row++) {
                char *s = text_at(chunk, 0, row), *t = text_at(chunk, 1, row);
                if (!s || !t) code = REMOTE_FAILED;
                else if (*r->storage) code = storage_files(r, catalog, s, t);
                free(s);
                free(t);
                if (code != REMOTE_OK) break;
            }
            duckdb_destroy_data_chunk(&chunk);
        }
        if (code == REMOTE_OK && duckdb_result_error(&tables)) code = classify(duckdb_result_error(&tables));
        duckdb_destroy_result(&tables);
    }
    if (code == REMOTE_OK && kind(r, "iceberg")) {
        sql = format("SELECT count(*) FROM information_schema.columns WHERE table_catalog = %s", catalog);
        code = run(r, sql, NULL);
        free(sql);
    }
    free(catalog);
    return code;
}

// Cleanup must run even after cancellation. Never detach an existing catalog
// on failed ATTACH, or drop a secret that this handle did not create.
static bool cleanup_sql(Remote *r, const char *fmt, const char *name) {
    char *q = quoted(name, '"');
    char *sql = q ? format(fmt, q) : NULL;
    bool ok = sql && duckdb_query(r->conn, sql, NULL) == DuckDBSuccess;
    free(sql);
    free(q);
    return ok;
}

static bool cleanup(Remote *r) {
    if (r->attached) {
        if (kind(r, "motherduck")) {
            Names names = {0};
            if (read_names(r, md_list, &names) == REMOTE_OK) {
                clear_names(&r->catalogs);
                r->catalogs = names;
            } else {
                clear_names(&names);
                if (!r->catalogs.count) return false;
            }
        }
        while (r->catalogs.count) {
            const char *name = r->catalogs.items[r->catalogs.count - 1];
            if (!cleanup_sql(r, "DETACH DATABASE IF EXISTS %s", name)) return false;
            if (server(r) && !pond_forget_server(r->conn, name)) return false;
            free(r->catalogs.items[--r->catalogs.count]);
        }
        r->attached = false;
    }
    if (r->secret) {
        char *name = format("pond_remote_%s", r->alias);
        bool dropped = name && cleanup_sql(r, "DROP TEMPORARY SECRET IF EXISTS %s", name);
        free(name);
        if (!dropped) return false;
        r->secret = false;
    }
    if (server(r)) pond_server_remove(r->id, r->alias);
    return revoke(r);
}

static bool grant_source(Remote *r) {
    if (*r->oauth && !grant(r, r->oauth)) return false;
    if (!kind(r, "iceberg") && !grant(r, r->target)) return false;
    if (kind(r, "file") || kind(r, "ducklake")) {
        char *wal = format("%s.wal", r->target);
        bool ok = grant(r, wal);
        free(wal);
        if (!ok) return false;
    }
    return true;
}

static PondRemoteStatus attach_source(Remote *r) {
    if (kind(r, "flat")) {
        char *q = quoted(r->alias, '"');
        char *sql = q ? format("ATTACH ':memory:' AS %s", q) : NULL;
        PondRemoteStatus code = run(r, sql, NULL);
        free(sql);
        free(q);
        if (code != REMOTE_OK) return code;
        r->attached = true;
    }
    PondRemoteStatus code = run(r, r->attach, NULL);
    if (code != REMOTE_OK) return code;
    r->attached = true;
    return discover(r);
}

// File catalogs describe a local snapshot. Reopen them and rebuild the
// exact path grants. An OAuth Iceberg catalog owns the live renewal state.
// Reattaching it would reuse the original expired token from its secret.
static PondRemoteStatus refresh_source(Remote *r, bool *replacing) {
    if (kind(r, "motherduck")) return discover(r);
    if (cancelled(r)) return REMOTE_CANCELLED;
    if (server(r)) {
        // Queries in other tabs keep their connection. Only the list is old.
        if (kind(r, "snowflake")) {
            // It can't forget its tables, so attach it once more.
            if (!cleanup_sql(r, "DETACH DATABASE %s", r->alias)) return REMOTE_CONFLICT;
            r->attached = false;
            *replacing = true;
            return attach_server(r);
        }
        char *name = quoted(r->alias, '\'');
        char *sql = !name ? NULL : kind(r, "mssql") ? format("SELECT mssql_refresh_cache(%s)", name) : format("CALL %s_clear_cache()", r->kind);
        bool cleared = sql && duckdb_query(r->conn, sql, NULL) == DuckDBSuccess;
        free(name);
        free(sql);
        return cleared ? list_server(r) : REMOTE_FAILED;
    }
    if (!*r->oauth) {
        if (!cleanup_sql(r, "DETACH DATABASE %s", r->alias)) return REMOTE_CONFLICT;
        r->attached = false;
    }
    *replacing = true;
    if (!revoke(r)) return REMOTE_CLEANUP;
    if (!grant_source(r)) return REMOTE_DENIED;
    return r->attached ? discover(r) : attach_source(r);
}

static bool stopped(const void *r) { return cancelled(r); }

// One text for all three values. None of them can contain a line break.
static char *join_params(const Remote *r) {
    return *r->params[1] || *r->params[2] ? format("%s\n%s\n%s", r->params[0], r->params[1], r->params[2]) : strdup(r->params[0]);
}

static PondRemoteStatus fetch_params(Remote *r) {
    char *value = NULL;
    atomic_store(&r->unlocking, true);
    PondVaultStatus found = pond_vault_read(r->account, &value, r->wait);
    atomic_store(&r->unlocking, false);
    if (cancelled(r)) { pond_vault_free(value); return REMOTE_CANCELLED; }
    if (found != VAULT_OK) return REMOTE_PASSWORD;
    clear_params(r);
    char *rest = value;
    bool ok = true;
    for (size_t i = 0; i < 3; i++) {
        char *end = rest ? strchr(rest, '\n') : NULL;
        r->params[i] = rest ? strndup(rest, end ? (size_t)(end - rest) : strlen(rest)) : strdup("");
        ok = ok && r->params[i];
        rest = end ? end + 1 : NULL;
    }
    pond_vault_free(value);
    r->kept = ok;
    return ok ? REMOTE_OK : REMOTE_FAILED;
}

// The connection works, whether or not the system accepts its credentials.
static void keep_params(Remote *r, char *value) {
    if (!value) return;
    atomic_store(&r->unlocking, true);
    r->kept = pond_vault_write(r->account, value, r->wait) == VAULT_OK;
    atomic_store(&r->unlocking, false);
}

// The clients of both servers read this file on their own. It is not secret, so
// it travels as the storage of the source: one the user chose, or the system's.
static bool add_authorities(Remote *r) {
    free(r->params[1]);
    r->params[1] = strdup(*r->storage ? r->storage : pond_authorities(r->id));
    return r->params[1] != NULL;
}

// BigQuery signs in with a file: the key of a service account, or the login
// that Google's command line keeps. The extension could read both on its own,
// but then the tabs would need the same access. Returns NULL if there is none.
static char *google_file(const Remote *r) {
    char *path = NULL;
    if (*r->storage) path = strdup(r->storage);
    else {
        const char *folder = getenv("CLOUDSDK_CONFIG"), *home = getenv("HOME");
        if (folder && *folder) path = format("%s/application_default_credentials.json", folder);
        else if (home && *home) path = format("%s/.config/gcloud/application_default_credentials.json", home);
    }
    FILE *file = path ? fopen(path, "rb") : NULL;
    free(path);
    if (!file) return NULL;
    enum { LIMIT = 64 * 1024 };
    char *text = calloc(1, LIMIT + 1);
    const size_t n = text ? fread(text, 1, LIMIT + 1, file) : 0;
    const bool ok = n && n <= LIMIT && !memchr(text, 0, n);
    fclose(file);
    if (ok) return text;
    free(text);
    return NULL;
}

static char *google_value(Remote *r, const char *json, const char *name) {
    duckdb_prepared_statement stmt = NULL;
    duckdb_result result = {0};
    char *value = NULL;
    if (duckdb_prepare(r->conn, "SELECT CASE WHEN json_valid($1) THEN json_extract_string($1, $2) END", &stmt) == DuckDBSuccess &&
        duckdb_bind_varchar(stmt, 1, json) == DuckDBSuccess && duckdb_bind_varchar(stmt, 2, name) == DuckDBSuccess &&
        duckdb_execute_prepared(stmt, &result) == DuckDBSuccess) {
        duckdb_data_chunk chunk = duckdb_fetch_chunk(result);
        if (chunk && duckdb_data_chunk_get_size(chunk) == 1) value = text_at(chunk, 0, 0);
        duckdb_destroy_data_chunk(&chunk);
    }
    duckdb_destroy_result(&result);
    duckdb_destroy_prepare(&stmt);
    return value;
}

static PondRemoteStatus add_google(Remote *r) {
    const bool key = *r->storage;
    char *json = google_file(r), *type = json ? google_value(r, json, "$.type") : NULL;
    PondRemoteStatus code = key ? REMOTE_KEY : REMOTE_LOGIN;
    if (type && !strcmp(type, key ? "service_account" : "authorized_user")) {
        clear_params(r);
        r->params[0] = key ? strdup(json) : google_value(r, json, "$.refresh_token");
        r->params[1] = key ? strdup("") : google_value(r, json, "$.client_id");
        r->params[2] = key ? strdup("") : google_value(r, json, "$.client_secret");
        if (r->params[0] && r->params[1] && r->params[2]) code = REMOTE_OK;
        for (size_t i = 0; i < 3; i++) if (!r->params[i]) r->params[i] = strdup("");
    }
    pond_vault_free(json);
    free(type);
    return code;
}

static PondRemoteStatus open_source(Remote *r);

static PondRemoteStatus connect_source(Remote *r) {
    if (r->vault == REMOTE_FETCH) {
        PondRemoteStatus code = fetch_params(r);
        if (code != REMOTE_OK) return code;
    }
    char *kept = r->vault == REMOTE_KEEP && r->op == CONNECT ? join_params(r) : NULL;
    PondRemoteStatus code = open_source(r);
    if (code == REMOTE_OK && !cancelled(r)) keep_params(r, kept);
    pond_vault_free(kept);
    return code;
}

static PondRemoteStatus open_source(Remote *r) {
    if (server(r)) {
        if (!pond_remote_load(r->id, extension(r))) return REMOTE_EXTENSION;
        if (kind(r, "snowflake") && !pond_plugin_installed("snowflake_driver")) return REMOTE_EXTENSION;
        if (warehouse(r) && !pond_guard_warehouse(r->conn, r->kind, pond_authorities(r->id))) return REMOTE_EXTENSION;
        if (kind(r, "mssql") && !pond_guard_mssql(r->conn)) return REMOTE_EXTENSION;
        if (!warehouse(r) && !add_authorities(r)) return REMOTE_FAILED;
        if (!append(&r->catalogs, r->alias) || !pond_server_add(r->id, r->alias, r->target)) return REMOTE_FAILED;
        // SQL Server's client reports a refused connection as a timeout.
        if ((warehouse(r) || (kind(r, "mssql") && !strstr(r->target, ":0/"))) && pond_server_reach(r->id, r->alias, stopped, r) < 1)
            return cancelled(r) ? REMOTE_CANCELLED : REMOTE_NETWORK;
        PondRemoteStatus code = kind(r, "bigquery") ? add_google(r) : REMOTE_OK;
        if (code == REMOTE_OK) code = create_secret(r);
        clear_params(r);
        return code == REMOTE_OK ? attach_server(r) : code;
    }
    if (!pond_remote_load(r->id, "httpfs")) return REMOTE_HTTPFS;
    // Iceberg data reads also decode the snapshot and manifest files. Fail
    // before sending authorization if this install cannot read the data.
    if (kind(r, "iceberg") && *r->storage && !pond_remote_load(r->id, "avro")) return REMOTE_AVRO;
    if (kind(r, "motherduck")) {
        int loaded = pond_motherduck_load(r->id, stopped, r);
        if (loaded < 0) return REMOTE_WAITING;
        if (!loaded) return pond_plugin_installed("motherduck") ? REMOTE_NETWORK : REMOTE_MOTHERDUCK;
        Names existing = {0};
        PondRemoteStatus code = read_names(r, md_list, &existing);
        if (code == REMOTE_OK && existing.count) code = REMOTE_CONFLICT;
        clear_names(&existing);
        if (code != REMOTE_OK) return code;
    } else {
        if (!kind(r, "file") && !kind(r, "flat") && !pond_remote_load(r->id, r->kind)) return REMOTE_EXTENSION;
        if (!grant_source(r)) return REMOTE_DENIED;
        if (!append(&r->catalogs, r->alias)) return REMOTE_FAILED;
    }
    if (kind(r, "motherduck")) {
        const int state = pond_motherduck_session(r->conn, r->params[0]);
        clear_params(r);
        return state == 2 ? REMOTE_ACCOUNT : state ? REMOTE_FAILED : motherduck(r);
    }
    PondRemoteStatus code = create_secret(r);
    clear_params(r);
    if (code != REMOTE_OK) return code;
    return attach_source(r);
}

#ifdef _WIN32
static DWORD WINAPI work(void *arg) {
#else
static void *work(void *arg) {
#endif
    Remote *r = arg;
    PondRemoteStatus code = REMOTE_OK;
    if (r->op == DISCONNECT) {
        if (!cleanup(r)) code = REMOTE_CLEANUP;
    } else {
        bool replacing = false;
        code = r->op == REFRESH ? refresh_source(r, &replacing) : connect_source(r);
        clear_params(r);
        Phase expected = ACTIVE;
        if (!atomic_compare_exchange_strong(&r->phase, &expected, FINISHING)) {
            // The UI has already requested cancellation. Wait only for the
            // non-blocking duckdb_interrupt call itself to return.
            while (atomic_load(&r->phase) == INTERRUPTING) {
#ifdef _WIN32
                SwitchToThread();
#else
                sched_yield();
#endif
            }
            atomic_store(&r->phase, FINISHING);
            code = REMOTE_CANCELLED;
        }
        if (r->op == TEST || (code != REMOTE_OK && (r->op == CONNECT || replacing))) {
            if (!cleanup(r)) code = REMOTE_CLEANUP;
        }
    }
    r->status = code;
    atomic_store(&r->phase, DONE);
    return 0;
}

static bool launch(Remote *r) {
    atomic_store(&r->phase, r->op == DISCONNECT ? FINISHING : ACTIVE);
#ifdef _WIN32
    r->thread = CreateThread(NULL, 0, work, r, 0, NULL);
    if (!r->thread) return false;
#else
    if (pthread_create(&r->thread, NULL, work, r)) return false;
#endif
    r->running = true;
    return true;
}

static void join(Remote *r) {
    if (!r->running) return;
#ifdef _WIN32
    WaitForSingleObject(r->thread, INFINITE);
    CloseHandle(r->thread);
#else
    pthread_join(r->thread, NULL);
#endif
    r->running = false;
}

uint64_t pond_remote_begin(uint64_t anchor, bool test, const char *kind_name, const char *alias,
                           const char *target, const char *storage, const char *oauth,
                           const char *create_secret_sql, const char *attach,
                           const char *first, const char *second, const char *third,
                           const char *account, uint32_t vault) {
    Remote *r = calloc(1, sizeof(*r));
    if (!r) return 0;
    r->id = pond_session(anchor);
    r->conn = r->id ? pond_result_conn(r->id) : NULL;
    r->op = test ? TEST : CONNECT;
    r->kind = strdup(kind_name);
    r->alias = strdup(alias);
    r->target = strdup(target);
    r->storage = strdup(storage);
    r->oauth = strdup(oauth);
    r->create = strdup(create_secret_sql);
    r->attach = strdup(attach);
    r->params[0] = strdup(first);
    r->params[1] = strdup(second);
    r->params[2] = strdup(third);
    r->account = strdup(account);
    r->vault = vault <= REMOTE_KEEP ? (PondRemoteVault)vault : REMOTE_TYPED;
    if (r->vault != REMOTE_TYPED) r->wait = pond_vault_wait();
    uint64_t handle = (uint64_t)(uintptr_t)r;
    if (!r->conn || !r->kind || !r->alias || !r->target || !r->storage || !r->oauth || !r->create ||
        !r->attach || !r->params[0] || !r->params[1] || !r->params[2] || !r->account || !launch(r)) {
        pond_remote_close(handle);
        return 0;
    }
    return handle;
}

bool pond_remote_again(uint64_t handle, bool disconnect) {
    Remote *r = remote(handle);
    if (!pond_remote_live(handle) || (!disconnect && !r->attached)) return false;
    r->op = disconnect ? DISCONNECT : REFRESH;
    return launch(r);
}

uint32_t pond_remote_poll(uint64_t handle) {
    Remote *r = remote(handle);
    if (!r) return REMOTE_FAILED;
    if (server(r) && atomic_load(&r->phase) == CANCELLED) {
        pond_server_cut(r->id, r->alias);
        // Report the end to the user, who then closes this handle.
        if (!r->cancelled_at) r->cancelled_at = now();
        if (now() - r->cancelled_at > 3) return REMOTE_CANCELLED;
    }
    if (atomic_load(&r->phase) != DONE) return atomic_load(&r->unlocking) ? REMOTE_UNLOCKING : REMOTE_BUSY;
    join(r);
    return r->status;
}

void pond_remote_cancel(uint64_t handle) {
    Remote *r = remote(handle);
    Phase expected = ACTIVE;
    if (r && r->running && atomic_compare_exchange_strong(&r->phase, &expected, INTERRUPTING)) {
        pond_vault_cancel(r->wait);
        duckdb_interrupt(r->conn);
        atomic_store(&r->phase, CANCELLED);
    }
}

static void free_remote(Remote *r) {
    join(r);
    atomic_store(&r->phase, FINISHING);
    if (r->conn) cleanup(r);
    if (r->id) pond_close(r->id);
    clear_params(r);
    clear_names(&r->catalogs);
    clear_names(&r->grants);
    free(r->kind);
    free(r->alias);
    free(r->target);
    free(r->storage);
    free(r->oauth);
    free(r->create);
    free(r->attach);
    free(r->account);
    pond_vault_done(r->wait);
    free(r);
}

#ifndef _WIN32
static void *finish_remote(void *r) {
    free_remote(r);
    pond_orphan_done();
    return NULL;
}
#endif

void pond_remote_close(uint64_t handle) {
    Remote *r = remote(handle);
    if (!r) return;
    pond_remote_cancel(handle);
#ifndef _WIN32
    // Polling also ends a wait for a server that doesn't answer.
    while (server(r) && r->running && atomic_load(&r->phase) != DONE) {
        if (pond_remote_poll(handle) == REMOTE_CANCELLED && r->running) { pond_orphan(finish_remote, r); return; }
        struct timespec delay = { .tv_nsec = 1000000 };
        nanosleep(&delay, NULL);
    }
#endif
    free_remote(r);
}

bool pond_remote_kept(uint64_t handle) {
    Remote *r = remote(handle);
    return r && !r->running && r->kept;
}

bool pond_remote_live(uint64_t handle) {
    Remote *r = remote(handle);
    return r && !r->running && (r->attached || r->secret || r->grants.count);
}

uint64_t pond_remote_catalogs(uint64_t handle) {
    return pond_remote_live(handle) ? remote(handle)->catalogs.count : 0;
}

int64_t pond_remote_catalog(uint64_t handle, uint64_t row, char *dst, size_t cap) {
    if (row >= pond_remote_catalogs(handle)) return -1;
    const char *name = remote(handle)->catalogs.items[row];
    size_t len = strlen(name);
    if (cap >= len) memcpy(dst, name, len);
    return (int64_t)len;
}
