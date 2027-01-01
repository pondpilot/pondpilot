#define _GNU_SOURCE
#include "export.h"
#include "duck.h"
#include "duck_bridge.h"

#include <archive.h>
#include <archive_entry.h>
#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/stat.h>
#include <unistd.h>
#ifdef _WIN32
#ifndef NOMINMAX
#define NOMINMAX
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#endif

typedef enum { CSV, TSV, XLSX, SQL, XML, MARKDOWN, PARQUET, JSON, NDJSON, CLIPBOARD, INVALID } Format;
typedef enum { RUNNING, SUCCESS, FAILED, CANCELLED, CANCELLING, COMMITTING } Stage;

typedef struct {
    const char *name;
    const char *type;
    char *key;
    char *value; // Of a JSON export, the SQL for the text of this column.
    duckdb_type kind;
    size_t width;
    // Of the current chunk.
    duckdb_string_t *data;
    uint64_t *valid;
} Column;

typedef struct {
    uint64_t grid;
    duckdb_connection source;
    Format format;
    char *path, *option, *second;
    bool header, first_flag, second_flag, overwrite;
    uint64_t *rows, *columns;
    size_t row_count, column_count;
    pthread_t thread;
    bool launched, joined, managed;
    atomic_int stage;
    _Atomic uint64_t written;
    char error[2048];
    uint8_t *clipboard;
    size_t length, capacity;

    // Owned exclusively by the worker.
    char *directory, *staging, *output;
#ifdef _WIN32
    BY_HANDLE_FILE_INFORMATION original;
#else
    struct stat original;
#endif
    bool existed;
    FILE *file, *spool;
    struct archive *zip;
    // A row is written in many small parts. Collect them for the file.
    char *buffer;
    size_t buffered;
    uint64_t stream; // the connection's own limit for rows that wait here
    bool special[256]; // bytes that a delimited value has to be quoted for
    bool plain_numbers;
    Column *fields;
    size_t count;
    duckdb_result page;
    duckdb_data_chunk chunk;
    uint64_t base;
} Export;

static bool failure(Export *e, const char *reason) {
    if (!*e->error)
        snprintf(e->error, sizeof(e->error), "%s", reason ? reason : "Export failed");
    return false;
}

static bool io_failure(Export *e) {
    return failure(e, errno ? strerror(errno) : "Cannot write the export");
}

static bool cancelled(Export *e) {
    return atomic_load(&e->stage) == CANCELLING;
}

static bool query(Export *e, duckdb_connection db, const char *sql, duckdb_result *out) {
    if (cancelled(e)) return false;
    duckdb_result discard = {0};
    duckdb_result *result = out ? out : &discard;
    bool ok = duckdb_query(db, sql, result) == DuckDBSuccess;
    if (!ok) failure(e, duckdb_result_error(result));
    if (!out) duckdb_destroy_result(result);
    return ok;
}

// Canonicalize the parent only. A link in the final component is never
// followed, and an existing destination is never opened for writing.
#ifdef _WIN32
#include <pond_windows_files.h>
#include <pond_windows_export.h>
#else
static bool open_target(Export *e) {
    char *p = strdup(e->path);
    if (!p) return failure(e, "Out of memory");
    char *base = strrchr(p, '/');
    if (base) {
        *base++ = 0;
        e->directory = realpath(*p ? p : "/", NULL);
    } else {
        base = p;
        e->directory = realpath(".", NULL);
    }
    if (!e->directory || !*base) {
        free(p);
        return failure(e, "Choose an existing folder and a file name");
    }
    free(e->path);
    int n = asprintf(&e->path, "%s%s%s", e->directory, strcmp(e->directory, "/") ? "/" : "", base);
    free(p);
    if (n < 0) {
        e->path = NULL;
        return failure(e, "Out of memory");
    }
    if (pond_known_path(e->grid, e->path))
        return failure(e, "Choose a different destination. This file belongs to the open workspace.");
    e->existed = lstat(e->path, &e->original) == 0;
    if (!e->existed && errno != ENOENT) return io_failure(e);
    if (e->existed && !S_ISREG(e->original.st_mode))
        return failure(e, "Choose a regular file, not a link or folder");
    if (e->existed && !e->overwrite)
        return failure(e, "This file already exists. Confirm replacement to continue.");
    char *dir = NULL;
    if (asprintf(&dir, "%s/.pondpilot-export-XXXXXX", e->directory) < 0)
        return failure(e, "Out of memory");
    if (!mkdtemp(dir)) {
        free(dir);
        return io_failure(e);
    }
    e->staging = dir;
    if (asprintf(&e->output, "%s/result", dir) < 0) {
        e->output = NULL;
        return failure(e, "Out of memory");
    }
    // Reserve a real file identity before journaling, even for DuckDB COPY.
    e->file = fopen(e->output, "wbx");
    if (!e->file) return io_failure(e);
    if (e->format == PARQUET) {
        int status = fclose(e->file);
        e->file = NULL;
        if (status != 0) return io_failure(e);
    }
    if (e->format == MARKDOWN && e->first_flag) {
        // Alignment needs the final widths before even the first row can
        // be written. Read the source only once, even for live file views.
        char *path;
        if (asprintf(&path, "%s/cells", dir) < 0) return failure(e, "Out of memory");
        e->spool = fopen(path, "w+bx");
        bool ok = e->spool && unlink(path) == 0;
        free(path);
        if (!ok) return io_failure(e);
    }
    return true;
}

static bool unchanged(const struct stat *a, const struct stat *b) {
    if (a->st_dev != b->st_dev || a->st_ino != b->st_ino || a->st_size != b->st_size ||
        a->st_mtime != b->st_mtime || a->st_ctime != b->st_ctime) return false;
#ifdef __APPLE__
    return a->st_mtimespec.tv_nsec == b->st_mtimespec.tv_nsec && a->st_ctimespec.tv_nsec == b->st_ctimespec.tv_nsec;
#else
    return a->st_mtim.tv_nsec == b->st_mtim.tv_nsec && a->st_ctim.tv_nsec == b->st_ctim.tv_nsec;
#endif
}

bool pond_publish_new(const char *staged, const char *path) {
    if (link(staged, path) == 0) {
        unlink(staged); // Committed. Cleanup also removes a leftover name.
        return true;
    }
#ifdef __linux__
    // FAT, exFAT and some network mounts have no hard links.
    if (errno == EPERM || errno == EOPNOTSUPP || errno == ENOSYS)
        return renameat2(AT_FDCWD, staged, AT_FDCWD, path, RENAME_NOREPLACE) == 0;
#endif
    return false;
}

static bool publish(Export *e) {
    int fd = open(e->output, O_RDONLY | O_NOFOLLOW);
    if (fd < 0) return io_failure(e);
    bool ok = fchmod(fd, 0600) == 0 && fsync(fd) == 0;
    if (close(fd) != 0 || !ok) return io_failure(e);
    if (pond_protected_path(e->grid, e->path))
        return failure(e, "Destination became an open data source during export");
    struct stat current;
    if (e->existed && (lstat(e->path, &current) != 0 || !unchanged(&e->original, &current)))
        return failure(e, "Destination changed during export. Choose a new file.");
    int expected = RUNNING;
    if (!atomic_compare_exchange_strong(&e->stage, &expected, COMMITTING)) return false;
    // Another process can create the file while we are exporting. Never
    // replace it. The staged name is gone after either kind of commit.
    if (e->existed ? rename(e->output, e->path) != 0 : !pond_publish_new(e->output, e->path))
        return io_failure(e);
    fd = open(e->directory, O_DIRECTORY | O_RDONLY);
    if (fd >= 0) {
        fsync(fd);
        close(fd);
    }
    return true;
}

#endif

#define BUFFER_BYTES (1u << 20)

static bool write_out(Export *e, const char *s, size_t n) {
    if (!n) return true;
    if (e->zip) return archive_write_data(e->zip, s, n) == (la_ssize_t)n || failure(e, archive_error_string(e->zip));
    return fwrite(s, 1, n, e->file) == n || io_failure(e);
}

static bool flush(Export *e) {
    size_t n = e->buffered;
    e->buffered = 0;
    return write_out(e, e->buffer, n);
}

static bool write_bytes(Export *e, const char *s, size_t n) {
    if (!n) return true;
    if (e->zip || e->file) {
        if (!e->buffer && !(e->buffer = malloc(BUFFER_BYTES))) return failure(e, "Out of memory");
        if (n > BUFFER_BYTES - e->buffered && !flush(e)) return false;
        if (n >= BUFFER_BYTES) return write_out(e, s, n);
        memcpy(e->buffer + e->buffered, s, n);
        e->buffered += n;
    } else {
#ifdef __linux__
        // Keep this in sync with the staged X11 and Wayland clipboard backends.
        const size_t max_clipboard = 64 * 1024 * 1024;
        if (n > max_clipboard - e->length)
            return failure(e, "Selection exceeds the 64 MiB clipboard limit. Export as TSV instead.");
#endif
        if (n > SIZE_MAX / 2 - e->length) return failure(e, "Selection is too large");
        if (n + e->length > e->capacity) {
            e->capacity = 2 * (e->length + n) + 64;
            void *buf = realloc(e->clipboard, e->capacity);
            if (!buf) return failure(e, "Unable to allocate the clipboard");
            e->clipboard = buf;
        }
        memcpy(e->clipboard + e->length, s, n);
        e->length += n;
    }
    return true;
}

static bool put(Export *e, const char *s) {
    return write_bytes(e, s, strlen(s));
}

static bool quote(Export *e, const char *s, size_t size, char mark, bool protect) {
    if (!write_bytes(e, &mark, 1) || (protect && !put(e, "'"))) return false;
    size_t i = 0;
    for (size_t j = 0; j < size; ++j) {
        if (s[j] != mark) continue;
        if (!write_bytes(e, s + i, j - i + 1)) return false;
        i = j;
    }
    return write_bytes(e, s + i, size - i) && write_bytes(e, &mark, 1);
}

static bool identifier(Export *e, const char *s) {
    return quote(e, s, strlen(s), '"', false);
}

static bool is_number(duckdb_type type) {
    switch (type) {
        case DUCKDB_TYPE_TINYINT: case DUCKDB_TYPE_SMALLINT: case DUCKDB_TYPE_INTEGER:
        case DUCKDB_TYPE_BIGINT: case DUCKDB_TYPE_HUGEINT: case DUCKDB_TYPE_UTINYINT:
        case DUCKDB_TYPE_USMALLINT: case DUCKDB_TYPE_UINTEGER: case DUCKDB_TYPE_UBIGINT:
        case DUCKDB_TYPE_UHUGEINT: case DUCKDB_TYPE_DECIMAL: case DUCKDB_TYPE_FLOAT:
        case DUCKDB_TYPE_DOUBLE: return true;
        default: return false;
    }
}

// Count UTF-16 code units, matching JavaScript strings and Excel limits.
static size_t units(const char *s, size_t n) {
    size_t result = 0;
    for (size_t i = 0; i < n; i++) {
        unsigned char c = (unsigned char)s[i];
        if ((c & 0xc0) != 0x80) result += c >= 0xf0 ? 2 : 1;
    }
    return result;
}

// DuckDB text can contain embedded NULs. Match the entire UTF-8 delimiter
// against the byte span, including delimiters beyond the first NUL.
static bool has_delimiter(const char *s, size_t n, const char *delimiter) {
    const size_t len = strlen(delimiter);
    if (!len) return false;
    while (n >= len) {
        const char *p = memchr(s, delimiter[0], n - len + 1);
        if (!p) return false;
        if (memcmp(p, delimiter, len) == 0) return true;
        n -= (size_t)(p - s) + 1;
        s = p + 1;
    }
    return false;
}

static void find_special(Export *e) {
    const char *delimiter = e->format == CSV ? e->option : "\t";
    for (const char *p = "\"\n\r,\t"; *p; p++) e->special[(uint8_t)*p] = true;
    e->special[0] = e->special[(uint8_t)delimiter[0]] = true;
    // Digits, signs, exponents, inf and nan.
    e->plain_numbers = !delimiter[0] || !strchr("0123456789+-.eEinfa", delimiter[0]);
}

static bool delimited(Export *e, const char *s, size_t n, duckdb_type type, bool header) {
    // Most values need no quotes. One look at each byte is enough to tell.
    if (n && !header && e->format != CLIPBOARD) {
        if (is_number(type) && e->plain_numbers) return write_bytes(e, s, n);
        size_t i = 0;
        while (i < n && !e->special[(uint8_t)s[i]]) i++;
        if (i == n && !strchr("=+-@", s[0])) return write_bytes(e, s, n);
    }
    const char *delimiter = e->format == CSV ? e->option : "\t";
    bool wrap = memchr(s, '"', n) || memchr(s, '\n', n) || memchr(s, '\r', n) ||
                (!header && (memchr(s, ',', n) || memchr(s, '\t', n))) ||
                has_delimiter(s, n, delimiter);
    bool protect = n && e->format != CLIPBOARD && !is_number(type) && strchr("=+-@", s[0]);
    if (!n && e->format != CLIPBOARD) return put(e, "\"\"");
    if (!wrap) return (!protect || put(e, "'")) && write_bytes(e, s, n);
    return quote(e, s, n, '"', protect);
}

static bool xml_value(Export *e, const char *s, size_t n) {
    size_t start = 0;
    for (size_t i = 0; i < n; ++i) {
        const char *entity = NULL;
        switch (s[i]) {
            case '<': entity = "&lt;"; break;
            case '>': entity = "&gt;"; break;
            case '&': entity = "&amp;"; break;
            case '"': entity = "&quot;"; break;
            case '\'': entity = "&apos;"; break;
            case '\r': entity = "&#13;"; break;
            case '\n': case '\t': break;
            default:
                if ((unsigned char)s[i] < 32 || ((unsigned char)s[i] == 0xef && i + 2 < n &&
                    (unsigned char)s[i + 1] == 0xbf && (unsigned char)s[i + 2] >= 0xbe))
                    return failure(e, "A cell contains a character that XML cannot represent");
        }
        if (!entity) continue;
        if (!write_bytes(e, s + start, i - start) || !put(e, entity)) return false;
        start = i + 1;
    }
    return write_bytes(e, s + start, n - start);
}

// XML tags use the same ASCII subset as the web validator.
static bool identifier_start(char c) {
    return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '_';
}

static bool identifier_part(char c, bool xml) {
    return identifier_start(c) || (c >= '0' && c <= '9') || (xml && (c == '.' || c == '-'));
}

static bool valid_name(const char *name, bool xml) {
    if (!identifier_start(*name) || (xml && !strncasecmp(name, "xml", 3))) return false;
    for (const char *p = name + 1; *p; p++) if (!identifier_part(*p, xml)) return false;
    return true;
}

static char *xml_name(const char *s) {
    if (!*s) return strdup("element");
    char *name = malloc(strlen(s) + 2);
    if (!name) return NULL;
    char *p = name;
    if (!strncasecmp(s, "xml", 3) || (identifier_part(*s, true) && !identifier_start(*s))) *p++ = '_';
    for (; *s; s++) {
        if (((unsigned char)*s & 0xc0) != 0x80) *p++ = identifier_part(*s, true) ? *s : '_';
    }
    *p = '\0';
    return name;
}

static bool is_json(const Export *e) {
    return e->format == JSON || e->format == NDJSON;
}

// A quoted SQL name.
static char *name_sql(const char *s) {
    char *name = malloc(strlen(s) * 2 + 3), *p = name;
    if (!name) return NULL;
    for (*p++ = '"'; *s; s++) {
        if (*s == '"') *p++ = '"';
        *p++ = *s;
    }
    *p++ = '"';
    *p = '\0';
    return name;
}

static char *json_key(const char *s) {
    char *key = malloc(strlen(s) * 6 + 3), *p = key;
    if (!key) return NULL;
    *p++ = '"';
    for (; *s; s++) {
        if ((unsigned char)*s < 32) p += sprintf(p, "\\u%04x", *s);
        else {
            if (*s == '"' || *s == '\\') *p++ = '\\';
            *p++ = *s;
        }
    }
    *p++ = '"';
    *p = '\0';
    return key;
}

// JSON has no literal for the numbers that are not finite. DuckDB writes them
// as bare words, at any depth. Only true, false and null are words in JSON.
static bool json_value(Export *e, const char *s, size_t n) {
    size_t start = 0, i = 0;
    while (i < n) {
        if (s[i] == '"') {
            for (i++; i < n && s[i] != '"'; i++) if (s[i] == '\\') i++;
            i++;
            continue;
        }
        if (isdigit((unsigned char)s[i])) {
            // The exponent of a number is not a word.
            while (i < n && (isalnum((unsigned char)s[i]) || strchr(".+-", s[i]))) i++;
            continue;
        }
        size_t word = i + (s[i] == '-' || s[i] == '+');
        size_t end = word;
        while (end < n && isalpha((unsigned char)s[end])) end++;
        if (end == word) { i++; continue; }
        size_t len = end - word;
        bool known = word == i && ((len == 4 && (!memcmp(s + i, "true", 4) || !memcmp(s + i, "null", 4))) ||
                                   (len == 5 && !memcmp(s + i, "false", 5)));
        if (!known) {
            if (!write_bytes(e, s + start, i - start) || !put(e, "null")) return false;
            start = end;
        }
        i = end;
    }
    return write_bytes(e, s + start, n - start);
}

// The SQL for a value with Base64 in place of the binary data inside it, or
// NULL if there is none. DuckDB itself writes binary data as escaped text.
static char *json_binary(duckdb_logical_type type, const char *value, int depth, bool *failed) {
    char *sql = NULL;
    duckdb_type id = duckdb_get_type_id(type);
    if (id == DUCKDB_TYPE_BLOB) {
        if (asprintf(&sql, "system.main.to_base64(%s)", value) < 0) goto fail;
    } else if (id == DUCKDB_TYPE_LIST || id == DUCKDB_TYPE_ARRAY) {
        duckdb_logical_type child = id == DUCKDB_TYPE_LIST ? duckdb_list_type_child_type(type) : duckdb_array_type_child_type(type);
        char name[24];
        snprintf(name, sizeof(name), "pond_v%d", depth);
        char *inner = json_binary(child, name, depth + 1, failed);
        duckdb_destroy_logical_type(&child);
        if (inner && asprintf(&sql, "system.main.list_transform(%s, lambda %s: %s)", value, name, inner) < 0) sql = NULL, *failed = true;
        free(inner);
    } else if (id == DUCKDB_TYPE_MAP) {
        char name[24], key[64], item[64];
        snprintf(name, sizeof(name), "pond_v%d", depth);
        snprintf(key, sizeof(key), "system.main.struct_extract(%s, 'key')", name);
        snprintf(item, sizeof(item), "system.main.struct_extract(%s, 'value')", name);
        duckdb_logical_type k = duckdb_map_type_key_type(type), v = duckdb_map_type_value_type(type);
        char *a = json_binary(k, key, depth + 1, failed), *b = json_binary(v, item, depth + 1, failed);
        duckdb_destroy_logical_type(&k);
        duckdb_destroy_logical_type(&v);
        if ((a || b) && asprintf(&sql, "system.main.map_from_entries(system.main.list_transform(system.main.map_entries(%s), "
                "lambda %s: system.main.struct_pack(key := %s, value := %s)))", value, name, a ? a : key, b ? b : item) < 0) sql = NULL, *failed = true;
        free(a);
        free(b);
    } else if (id == DUCKDB_TYPE_STRUCT) {
        idx_t count = duckdb_struct_type_child_count(type);
        char *fields = strdup("");
        bool changed = false, unnamed = false;
        for (idx_t i = 0; fields && i < count; i++) {
            char *name = duckdb_struct_type_child_name(type, i), *label = name ? name_sql(name) : NULL;
            unnamed = !name || !*name;
            duckdb_free(name);
            char *access = NULL, *next = NULL;
            if (!label || asprintf(&access, "system.main.struct_extract_at(%s, %" PRIu64 ")", value, i + 1) < 0) access = NULL;
            duckdb_logical_type child = duckdb_struct_type_child_type(type, i);
            char *inner = access ? json_binary(child, access, depth, failed) : NULL;
            duckdb_destroy_logical_type(&child);
            changed |= inner != NULL;
            if (!access || asprintf(&next, "%s%s%s%s%s", fields, i ? ", " : "", unnamed ? "" : label,
                                    unnamed ? "" : " := ", inner ? inner : access) < 0) next = NULL;
            free(label);
            free(access);
            free(inner);
            free(fields);
            fields = next;
        }
        if (!fields) goto fail;
        if (changed && asprintf(&sql, "CASE WHEN %s IS NULL THEN NULL ELSE system.main.%s(%s) END",
                                value, unnamed ? "row" : "struct_pack", fields) < 0) sql = NULL, *failed = true;
        free(fields);
    }
    return sql;
fail:
    *failed = true;
    return NULL;
}

static bool json_column(Export *e, Column *c, uint64_t col) {
    char position[24];
    snprintf(position, sizeof(position), "#%" PRIu64, col + 1);
    bool failed = false;
    duckdb_logical_type type = duckdb_column_logical_type(&e->page, col);
    char *binary = json_binary(type, position, 0, &failed);
    duckdb_destroy_logical_type(&type);
    if (!failed && asprintf(&c->value, "system.main.to_json(%s)::VARCHAR", binary ? binary : position) < 0) c->value = NULL;
    free(binary);
    return c->value || failure(e, "Out of memory");
}

static bool sql_columns(Export *e, bool definition) {
    for (size_t i = 0; i < e->count; ++i) {
        Column *c = e->fields + i;
        if (i && !put(e, definition ? ",\n" : ", ")) return false;
        if (definition && !put(e, "  ")) return false;
        if (!identifier(e, c->key)) return false;
        if (definition && (!put(e, " ") || !put(e, e->second_flag ? c->type : "VARCHAR"))) return false;
    }
    return true;
}

static bool sql_header(Export *e) {
    if (e->first_flag &&
        (!put(e, "DROP TABLE IF EXISTS ") || !identifier(e, e->option) ||
         !put(e, ";\nCREATE TABLE ") || !identifier(e, e->option) || !put(e, " (\n") ||
         !sql_columns(e, true) || !put(e, "\n);\n\n"))) return false;
    if (!e->header) return true;
    if (!put(e, "-- Inserting data into ") || !put(e, e->option) || !put(e, "\n-- Columns: ")) return false;
    for (size_t i = 0; i < e->count; i++) {
        if (i && !put(e, ", ")) return false;
        // A heading must never turn the following text into executable SQL.
        for (char *p = e->fields[i].key; *p; p++)
            if (!write_bytes(e, *p == '\n' || *p == '\r' ? " " : p, 1)) return false;
    }
    return put(e, "\n\n");
}

static bool sql_value(Export *e, Column *c, const char *s, size_t n) {
    if (!s) return put(e, "NULL");
    if (memchr(s, '\0', n)) {
        if (!put(e, "decode(from_hex('")) return false;
        const char hex[] = "0123456789ABCDEF";
        for (size_t i = 0; i < n; i++) {
            unsigned char b = (unsigned char)s[i];
            if (!write_bytes(e, (char[]){hex[b >> 4], hex[b & 15]}, 2)) return false;
        }
        return put(e, "'))");
    }
    if (c->kind == DUCKDB_TYPE_BOOLEAN) return put(e, *s == 't' ? "TRUE" : "FALSE");
    if (is_number(c->kind) && n && !isalpha((unsigned char)s[0]) &&
        !(n > 1 && *s == '-' && isalpha((unsigned char)s[1]))) return write_bytes(e, s, n);
    return quote(e, s, n, '\'', false);
}

static bool padding(Export *e, char ch, size_t count) {
    char buf[256];
    memset(buf, ch, sizeof(buf));
    while (count > sizeof(buf)) {
        if (cancelled(e) || !write_bytes(e, buf, sizeof(buf))) return false;
        count -= sizeof(buf);
    }
    return write_bytes(e, buf, count);
}

static bool markdown_text(Export *e, Column *c, const char *s, size_t n, bool measure) {
    size_t width = units(s, n);
    size_t first = 0;
    for (size_t i = 0; i < n; i++) {
        const char *escape = NULL;
        switch (s[i]) {
            case '\\': escape = "\\\\"; break;
            case '|': escape = e->second_flag ? "&#124;" : "\\|"; break;
            case '\r': case '\n': escape = "<br>"; break;
        }
        if (escape == NULL) continue;
        if (!measure && (!write_bytes(e, s + first, i - first) || !put(e, escape))) return false;
        width += strlen(escape) - 1;
        if (s[i] == '\r' && i + 1 < n && s[i + 1] == '\n') { i++; width--; }
        first = i + 1;
    }
    if (measure) {
        if (width > c->width) c->width = width;
        return true;
    }
    if (!write_bytes(e, s + first, n - first)) return false;
    return !e->first_flag || width >= c->width || padding(e, ' ', c->width - width);
}

static bool xml_column(Export *e, Column *c, const char *s, size_t n) {
    if (!s && !e->header) return true;
    if (!put(e, "    <") || !put(e, c->key)) return false;
    if (!s) return put(e, "/>\n");
    return put(e, ">") && xml_value(e, s, n) && put(e, "</") && put(e, c->key) && put(e, ">\n");
}

static bool excel_entry(Export *e, const char *path, const char *content) {
    struct archive_entry *entry = archive_entry_new();
    if (!entry) return failure(e, "Could not allocate an Excel ZIP entry");
    archive_entry_set_pathname(entry, path);
    archive_entry_set_filetype(entry, AE_IFREG);
    archive_entry_set_perm(entry, 0600);
    bool ok = flush(e) && archive_write_header(e->zip, entry) == ARCHIVE_OK;
    archive_entry_free(entry);
    return ok ? put(e, content) : failure(e, archive_error_string(e->zip));
}

static bool excel_begin(Export *e) {
    if (e->count > 16384) return failure(e, "Excel supports at most 16,384 columns per sheet");
    e->zip = archive_write_new();
    if (!e->zip) return failure(e, "Cannot initialize the Excel workbook");
    if (archive_write_set_format_zip(e->zip) != ARCHIVE_OK ||
        archive_write_open_fd(e->zip, fileno(e->file)) != ARCHIVE_OK)
        return failure(e, archive_error_string(e->zip));
    return excel_entry(e, "[Content_Types].xml",
        "<Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\">"
        "<Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/>"
        "<Default Extension=\"xml\" ContentType=\"application/xml\"/>"
        "<Override PartName=\"/xl/workbook.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml\"/>"
        "<Override PartName=\"/xl/worksheets/sheet1.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml\"/>"
        "</Types>") &&
        excel_entry(e, "_rels/.rels",
        "<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">"
        "<Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument\" Target=\"xl/workbook.xml\"/>"
        "</Relationships>") &&
        excel_entry(e, "xl/_rels/workbook.xml.rels",
        "<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">"
        "<Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet\" Target=\"worksheets/sheet1.xml\"/>"
        "</Relationships>") &&
        excel_entry(e, "xl/workbook.xml",
        "<workbook xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\" "
        "xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\">"
        "<sheets><sheet name=\"") && xml_value(e, e->option, strlen(e->option)) &&
        put(e, "\" sheetId=\"1\" r:id=\"rId1\"/></sheets></workbook>") &&
        excel_entry(e, "xl/worksheets/sheet1.xml",
        "<worksheet xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\"><sheetData>");
}

static bool excel_cell(Export *e, duckdb_type kind, const char *s, size_t n) {
    if (!s) return put(e, "<c/>");
    if (kind == DUCKDB_TYPE_BOOLEAN)
        return put(e, *s == 't' ? "<c t=\"b\"><v>1</v></c>" : "<c t=\"b\"><v>0</v></c>");
    // Excel silently rounds after 15 significant digits. Retain high precision
    // integers and decimals as text instead of exporting a different value.
    if (is_number(kind)) {
        size_t digits = 0;
        for (size_t i = 0; i < n; i++) if (s[i] >= '0' && s[i] <= '9') digits++;
        if (digits && digits <= 15)
            return put(e, "<c><v>") && write_bytes(e, s, n) && put(e, "</v></c>");
    }
    if (units(s, n) > 32767) return failure(e, "A value exceeds Excel's 32,767-character cell limit");
    // Inline values can never be interpreted as formulas. Escape the reserved
    // OOXML "_xNNNN_" sequence before writing arbitrary user text.
    if (!put(e, "<c t=\"inlineStr\"><is><t xml:space=\"preserve\">")) return false;
    size_t start = 0;
    for (size_t i = 0; i + 6 < n; i++) {
        if (s[i] == '_' && s[i + 1] == 'x' && s[i + 6] == '_' &&
            isxdigit((unsigned char)s[i + 2]) && isxdigit((unsigned char)s[i + 3]) &&
            isxdigit((unsigned char)s[i + 4]) && isxdigit((unsigned char)s[i + 5])) {
            if (!xml_value(e, s + start, i - start) || !put(e, "_x005F_")) return false;
            start = i + 1;
        }
    }
    return xml_value(e, s + start, n - start) && put(e, "</t></is></c>");
}

static bool row(Export *e, idx_t at, bool header, bool measure) {
    uint64_t index = atomic_load(&e->written);
    const char *separator = e->format == CSV ? e->option : "\t";
    if (!measure) {
        switch (e->format) {
            case CSV: case TSV: case CLIPBOARD:
                if ((index || (!header && e->header)) && !put(e, "\n")) return false;
                break;
            case SQL:
                if (index % 100 == 0) {
                    if (index && !put(e, ";\n\n")) return false;
                    if (!put(e, "INSERT INTO ") || !identifier(e, e->option) || !put(e, " (") ||
                        !sql_columns(e, false) || !put(e, ") VALUES\n")) return false;
                } else if (!put(e, ",\n")) return false;
                if (!put(e, "(")) return false;
                break;
            case MARKDOWN: if (!put(e, "| ")) return false; break;
            case XML:
                if (!put(e, "  <") || !put(e, e->second) || !put(e, ">\n")) return false;
                break;
            case XLSX:
                if (index + e->header >= 1048576) return failure(e, "Excel supports at most 1,048,576 rows per sheet");
                if (!put(e, "<row>")) return false;
                break;
            case JSON: if (!put(e, index ? ",\n\t{" : "\n\t{")) return false; break;
            case NDJSON: if (!put(e, "{")) return false; break;
            default: return failure(e, "Unknown output format");
        }
    }
    for (size_t i = 0; i < e->count; ++i) {
        Column *c = e->fields + i;
        const char *s = NULL;
        size_t len = 0;
        if (header) {
            s = c->name;
            len = strlen(s);
        } else {
            if (!c->valid || c->valid[at / 64] >> (at % 64) & 1) {
                s = duckdb_string_t_data(c->data + at);
                len = duckdb_string_t_length(c->data[at]);
            }
        }
        if (s && e->format != SQL && !is_json(e) && (header || !is_number(c->kind)) && memchr(s, 0, len))
            return failure(e, "This value contains a NUL byte. Export as Parquet or SQL.");
        duckdb_type kind = header ? DUCKDB_TYPE_VARCHAR : c->kind;
        switch (e->format) {
            case CSV: case TSV: case CLIPBOARD:
                if (i && !put(e, separator)) return false;
                if (e->format == CLIPBOARD && !e->header && e->row_count == 1 && e->column_count == 1) {
                    if (!(s ? write_bytes(e, s, len) : put(e, "NULL"))) return false;
                    break;
                }
                if (s && !delimited(e, s, len, kind, header)) return false;
                break;
            case SQL:
                if ((i && !put(e, ", ")) || !sql_value(e, c, s, len)) return false;
                break;
            case XML: if (!xml_column(e, c, s, len)) return false; break;
            case JSON: case NDJSON:
                if ((i && !put(e, ",")) || !put(e, c->key) || !put(e, ":") ||
                    !(s ? json_value(e, s, len) : put(e, "null"))) return false;
                break;
            case XLSX: if (!excel_cell(e, kind, s, len)) return false; break;
            case MARKDOWN:
                if (i && !measure && !put(e, " | ")) return false;
                if (!markdown_text(e, c, s ? s : "", len, measure)) return false;
                if (measure && !header && (fwrite(&len, sizeof(len), 1, e->spool) != 1 ||
                    (len && fwrite(s, 1, len, e->spool) != len))) return io_failure(e);
                break;
            default: return false;
        }
    }
    if (measure) return true;
    if (!header) atomic_fetch_add(&e->written, 1);
    switch (e->format) {
        case SQL: return put(e, ")");
        case XLSX: return put(e, "</row>");
        case XML: return put(e, "  </") && put(e, e->second) && put(e, ">\n");
        case MARKDOWN: return put(e, " |\n");
        case JSON: return put(e, "}");
        case NDJSON: return put(e, "}\n");
        default: return true;
    }
}

static bool begin_text(Export *e) {
    if (e->format == XML)
        return put(e, "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<") && put(e, e->option) && put(e, ">\n");
    if (e->format == SQL) return sql_header(e);
    if (is_json(e)) return e->format == NDJSON || put(e, "[");
    if (e->format == XLSX && !excel_begin(e)) return false;
    if (!e->header) return true;
    if (!row(e, 0, true, false)) return false;
    if (e->format == MARKDOWN) {
        for (size_t i = 0; i < e->count; i++) {
            if (!put(e, i ? " | " : "| ") || !padding(e, '-', e->fields[i].width)) return false;
        }
        if (!put(e, " |\n")) return false;
    }
    return true;
}

static bool end_text(Export *e) {
    bool ok = true;
    switch (e->format) {
        case XLSX: ok = put(e, "</sheetData></worksheet>"); break;
        case XML: ok = put(e, "</") && put(e, e->option) && put(e, ">"); break;
        case SQL: ok = !atomic_load(&e->written) || put(e, ";\n\n"); break;
        case JSON: ok = put(e, atomic_load(&e->written) ? "\n]\n" : "]\n"); break;
        default: break;
    }
    return ok;
}

static bool describe(Export *e) {
    idx_t ncols = duckdb_column_count(&e->page);
    if (!ncols || ncols != pond_count(e->grid, 1))
        return failure(e, "The result schema changed. Refresh and retry.");
    e->count = e->column_count ? e->column_count : ncols;
    e->fields = calloc(e->count, sizeof(Column));
    if (!e->fields) return failure(e, "Out of memory");
    for (size_t i = 0; i < e->count; ++i) {
        uint64_t col = e->column_count ? e->columns[i] : i;
        if (col >= ncols) return failure(e, "Selected column is no longer available");
        Column *c = e->fields + i;
        c->name = pond_result_name(e->grid, col);
        c->type = pond_result_type(e->grid, col);
        c->kind = duckdb_column_type(&e->page, col);
        c->width = 3;
        if (!c->name || !c->type) return failure(e, "Missing column metadata");
        const char *key = duckdb_column_name(&e->page, col);
        c->key = e->format == XML ? xml_name(c->name) : is_json(e) ? json_key(key) : strdup(key);
        if (!c->key) return failure(e, "Out of memory");
        if (is_json(e) && !json_column(e, c, col)) return false;
    }
    return true;
}

static void free_fields(Export *e) {
    if (e->fields) for (size_t i = 0; i < e->count; ++i) {
        free(e->fields[i].key);
        free(e->fields[i].value);
    }
    free(e->fields);
    e->fields = NULL;
}

static void clear_page(Export *e) {
    duckdb_destroy_data_chunk(&e->chunk);
    duckdb_destroy_result(&e->page);
    e->page = (duckdb_result){0};
}

// A streamed result borrows the visible view until clear_page. A LIMIT 0
// metadata query supplies the original logical types before text conversion.
// Projection uses DuckDB's positional references so selected columns alone
// are converted and duplicate or quoted display names remain unambiguous.
static bool stream_result(Export *e) {
    // DuckDB converts rows on every thread, and stops while too many wait.
    if (!e->stream) e->stream = pond_stream_limit(e->source, 0);
    e->base = e->row_count ? e->rows[0] : 0;
    uint64_t span = e->row_count ? e->rows[e->row_count - 1] - e->base + 1 : 0;
    char *source = pond_result_sql(e->grid, e->base, span);
    if (!source) return failure(e, "No result to export");
    if (e->format == PARQUET) {
        bool ok = !cancelled(e) && pond_stream(e->source, source, &e->page);
        free(source);
        return ok ? describe(e) : failure(e, duckdb_result_error(&e->page));
    }
    char *metadata;
    if (asprintf(&metadata, "SELECT * FROM (%s) LIMIT 0", source) < 0) {
        free(source);
        return failure(e, "Out of memory");
    }
    bool ok = query(e, e->source, metadata, &e->page) && describe(e);
    clear_page(e);
    free(metadata);
    if (!ok) {
        free(source);
        return false;
    }
    // Clipboard output must match the grid, even for a sparse selection.
    size_t projected = e->column_count;
    if (e->format == CLIPBOARD) {
        for (size_t i = 0; i < e->count && !projected; ++i)
            if (pond_nested_type(e->fields[i].type)) projected = e->count;
    }
    size_t written = 0;
    if (is_json(e)) {
        projected = e->count;
        for (size_t i = 0; i < e->count; ++i) written += strlen(e->fields[i].value) + 1;
    }
    const size_t each = POND_CELL_SQL_BYTES;
    const size_t size = strlen(source);
    if (size > SIZE_MAX - 128 - written || projected > (SIZE_MAX - size - 128 - written) / each) {
        free(source);
        return failure(e, "Export projection is too large");
    }
    const size_t cap = size + 128 + written + projected * each;
    char *sql = malloc(cap);
    if (!sql) {
        free(source);
        return failure(e, "Out of memory");
    }
    size_t at = 0;
    if (projected) {
        memcpy(sql, "SELECT ", 7);
        at = 7;
        for (size_t i = 0; i < projected; ++i) {
            unsigned long long col = (e->column_count ? e->columns[i] : i) + 1;
            bool json = e->format == CLIPBOARD && pond_nested_type(e->fields[i].type);
            const char *value = e->fields[i].value;
            int len = value ? snprintf(sql + at, cap - at, "%s%s", i ? "," : "", value)
                : snprintf(sql + at, each, json ? "%s" POND_JSON_CELL : "%s#%llu::VARCHAR", i ? "," : "", col);
            if (len < 0 || (size_t)len >= (value ? cap - at : each)) {
                free(sql);
                free(source);
                return failure(e, "Invalid export column");
            }
            at += (size_t)len;
        }
    } else {
        const char prefix[] = "SELECT COLUMNS(*)::VARCHAR";
        at = sizeof(prefix) - 1;
        memcpy(sql, prefix, at);
    }
    int len = snprintf(sql + at, cap - at, " FROM (%s)", source);
    free(source);
    if (len < 0 || (size_t)len >= cap - at) {
        free(sql);
        return failure(e, "Export query is too large");
    }
    ok = !cancelled(e) && pond_stream(e->source, sql, &e->page);
    free(sql);
    if (!ok) return failure(e, duckdb_result_error(&e->page));
    if (duckdb_column_count(&e->page) != e->count)
        return failure(e, "The result schema changed. Refresh and retry.");
    return true;
}

static bool open_result(Export *e) {
    // The row numbers of a table can change between finding the rows and
    // reading them. The stream itself reads one state of the table.
    for (int i = 0; i < 4; i++) {
        bool indexed = pond_count(e->grid, 21);
        if (!stream_result(e)) return false;
        if (!indexed || pond_count(e->grid, 21)) return true;
        clear_page(e);
        free_fields(e);
    }
    return failure(e, "The table keeps changing. Try again.");
}

static duckdb_data_chunk next_chunk(Export *e) {
    if (cancelled(e)) return NULL;
    duckdb_destroy_data_chunk(&e->chunk);
    e->chunk = duckdb_fetch_chunk(e->page);
    if (!e->chunk && duckdb_result_error(&e->page)) failure(e, duckdb_result_error(&e->page));
    for (size_t i = 0; e->chunk && i < e->count; i++) {
        duckdb_vector vector = duckdb_data_chunk_get_vector(e->chunk, i);
        e->fields[i].data = duckdb_vector_get_data(vector);
        e->fields[i].valid = duckdb_vector_get_validity(vector);
    }
    return e->chunk;
}

static bool aligned_markdown(Export *e, uint64_t rows) {
    if (fseek(e->spool, 0, SEEK_SET) != 0) return io_failure(e);
    char *buf = NULL;
    size_t cap = 0;
    bool ok = begin_text(e);
    for (uint64_t r = 0; ok && r < rows; ++r) {
        if (cancelled(e)) { ok = false; break; }
        for (size_t col = 0; ok && col < e->count; ++col) {
            size_t n;
            if (fread(&n, sizeof(n), 1, e->spool) != 1) { ok = io_failure(e); break; }
            if (n > cap) {
                char *next = realloc(buf, n);
                if (!next) { ok = failure(e, "Out of memory"); break; }
                buf = next;
                cap = n;
            }
            if (n && fread(buf, 1, n, e->spool) != n) { ok = io_failure(e); break; }
            ok = put(e, col ? " | " : "| ") &&
                 markdown_text(e, e->fields + col, n ? buf : "", n, false);
        }
        if (ok) ok = put(e, " |\n");
        if (ok) atomic_fetch_add(&e->written, 1);
    }
    free(buf);
    return ok;
}

static bool text_rows(Export *e) {
    uint64_t at = e->base, rows = 0;
    bool measure = e->spool != NULL;
    find_special(e);
    if (!measure && !begin_text(e)) return false;
    if (measure && e->header && !row(e, 0, true, true)) return false;
    while (next_chunk(e)) {
        idx_t size = duckdb_data_chunk_get_size(e->chunk);
        for (idx_t i = 0; i < size; ++i, ++at) {
            if (cancelled(e)) return false;
            if (e->row_count && (rows >= e->row_count || at != e->rows[rows])) continue;
            if (!row(e, i, false, measure)) return false;
            ++rows;
        }
    }
    if (*e->error || cancelled(e)) return false;
    uint64_t expected = e->row_count ? e->row_count : pond_count(e->grid, 0);
    if (rows != expected) return failure(e, "Rows changed. Refresh the result and select again.");
    return measure ? aligned_markdown(e, rows) : end_text(e);
}

// Only an isolated DuckDB instance receives permission to write a Parquet
// file. Transfer typed vectors directly, except for the exact integer leaves
// that exceed Parquet's supported precision. Never export the display page.
static duckdb_data_chunk parquet_next(void *data, const char **error) {
    Export *e = data;
    duckdb_data_chunk chunk = cancelled(e) ? NULL : duckdb_fetch_chunk(e->page);
    if (chunk) return chunk;
    if (cancelled(e)) *error = "Export cancelled";
    else if (duckdb_result_error(&e->page)) {
        failure(e, duckdb_result_error(&e->page));
        *error = e->error;
    }
    return NULL;
}

static void parquet_count(void *data, uint64_t rows) {
    Export *e = data;
    atomic_fetch_add(&e->written, rows);
}

// The first attempt uses several threads within a limit. "simple" is for rows
// that are too large for that.
static bool write_parquet(Export *e, bool simple) {
    duckdb_database db = NULL;
    duckdb_connection conn = NULL;
    duckdb_prepared_statement stmt = NULL;
    duckdb_result result = {0};
    bool ok = false;
    const char **names = calloc(e->count, sizeof(*names));
    if (!names || duckdb_open(NULL, &db) != DuckDBSuccess || duckdb_connect(db, &conn) != DuckDBSuccess) {
        failure(e, "Could not initialize the Parquet writer");
        goto finish;
    }
    for (size_t i = 0; i < e->count; ++i) names[i] = e->fields[i].key;
    if (!pond_parquet_rows(conn, &e->page, names, e->count, parquet_next, parquet_count, e)) {
        failure(e, "Could not initialize the Parquet reader");
        goto finish;
    }
    // Compressing is most of the work. Each thread holds a few row groups, so
    // stay within a share of the memory that the app allows itself.
    char limits[200] = "SET threads=1; SET autoinstall_known_extensions=false";
    if (!simple) snprintf(limits, sizeof(limits), "SET threads=least(current_setting('threads'), 6); SET memory_limit='%" PRIu64 "MB'; "
             "SET autoinstall_known_extensions=false", pond_memory_goal() / 4 >> 20);
    if (!query(e, conn, limits, NULL)) goto finish;
    char sql[160];
    // This is the private, pre-created sibling. A second DuckDB staging
    // rename would change the recorded file identity during the export.
    snprintf(sql, sizeof(sql), "COPY (SELECT * FROM export_rows()) TO $1 "
             "(FORMAT PARQUET, COMPRESSION %s, USE_TMP_FILE false)", e->option);
    if (duckdb_prepare(conn, sql, &stmt) != DuckDBSuccess || duckdb_bind_varchar(stmt, 1, e->output) != DuckDBSuccess) {
        failure(e, duckdb_prepare_error(stmt));
        goto finish;
    }
    if (duckdb_execute_prepared(stmt, &result) != DuckDBSuccess) {
        failure(e, duckdb_result_error(&result));
        goto finish;
    }
    ok = !*e->error && !cancelled(e);
    if (ok && atomic_load(&e->written) != pond_count(e->grid, 0))
        ok = failure(e, "Rows changed. Refresh the result and retry.");
finish:
    duckdb_destroy_result(&result);
    duckdb_destroy_prepare(&stmt);
    free(names);
    duckdb_disconnect(&conn);
    duckdb_close(&db);
    return ok;
}

static bool parquet(Export *e) {
    if (write_parquet(e, false)) return true;
    if (cancelled(e) || strncmp(e->error, "Out of Memory", 13)) return false;
    e->error[0] = 0;
    atomic_store(&e->written, 0);
    clear_page(e);
    free_fields(e);
    return open_result(e) && write_parquet(e, true);
}

static bool validate(Export *e) {
    if (!e->source) return failure(e, "The tab has no idle result");
    if (e->format != CLIPBOARD && (e->column_count || e->row_count || !*e->path))
        return failure(e, "Choose a destination for the complete result");
    switch (e->format) {
        case CSV: {
            size_t len = strlen(e->option);
            if (!len || len > 4 || strpbrk(e->option, "\"\r\n"))
                return failure(e, "Choose a one-character delimiter other than a double quote or line break");
            for (size_t i = 1; i < len; ++i) if (((unsigned char)e->option[i] & 0xc0) != 0x80)
                return failure(e, "The delimiter must be one character");
            break;
        }
        case XML:
            if (!valid_name(e->option, true) || !valid_name(e->second, true))
                return failure(e, "Use valid XML names for the root and row elements");
            break;
        case SQL:
            if (!valid_name(e->option, false))
                return failure(e, "Table names must start with a letter or underscore and contain only letters, numbers or underscores");
            break;
        case XLSX:
            if (!*e->option || units(e->option, strlen(e->option)) > 31 ||
                strpbrk(e->option, "\\/:*?[]\r\n\t") || *e->option == '\'' ||
                e->option[strlen(e->option) - 1] == '\'')
                return failure(e, "Use a valid Excel sheet name of 1 to 31 characters");
            break;
        case PARQUET:
            if (strcmp(e->option, "snappy") && strcmp(e->option, "gzip") &&
                strcmp(e->option, "zstd") && strcmp(e->option, "uncompressed"))
                return failure(e, "Unsupported Parquet compression");
            break;
        case CLIPBOARD:
            if (e->row_count && e->rows[e->row_count - 1] >= INT64_MAX)
                return failure(e, "Invalid row selection");
            break;
        case TSV: case MARKDOWN: case JSON: case NDJSON: break;
        default: return failure(e, "Unsupported export format");
    }
    return true;
}

static void complete(Export *e, bool ok) {
    clear_page(e);
    if (e->stream) pond_stream_limit(e->source, e->stream);
    // Every format ends here. The last part of the file is still in memory.
    if (ok) ok = flush(e);
    free(e->buffer);
    e->buffer = NULL;
    if (e->spool && fclose(e->spool) != 0) ok = io_failure(e);
    if (e->zip) {
        if (archive_write_close(e->zip) != ARCHIVE_OK) ok = failure(e, archive_error_string(e->zip));
        if (archive_write_free(e->zip) != ARCHIVE_OK) ok = failure(e, "Cannot finish the workbook");
    }
    if (e->file && fclose(e->file) != 0) ok = io_failure(e);
    if (ok && e->format != CLIPBOARD && !cancelled(e)) ok = publish(e);
    // The desktop owner checks its journal before removing a managed
    // stage. The same cleanup runs on restart after an abrupt termination.
    if (!e->managed) {
#ifdef _WIN32
        if (e->output) pond_win_remove(e->output, false);
        if (e->staging) pond_win_remove(e->staging, true);
#else
        if (e->output) unlink(e->output);
        if (e->staging) rmdir(e->staging);
#endif
    }
    int stage = atomic_load(&e->stage);
    while (!atomic_compare_exchange_weak(&e->stage, &stage,
           stage == CANCELLING ? CANCELLED : ok ? SUCCESS : FAILED)) {}
}

static void *worker(void *data) {
    Export *e = data;
    pond_hold(e->grid);
    bool ok = !cancelled(e) && open_result(e);
    if (ok) ok = e->format == PARQUET ? parquet(e) : text_rows(e);
    pond_let_go(e->grid);
    complete(e, ok);
    return NULL;
}

static int compare_index(const void *a, const void *b) {
    uint64_t x = *(const uint64_t *)a, y = *(const uint64_t *)b;
    return (x > y) - (x < y);
}

static uint64_t *selection(const uint64_t *src, size_t *len) {
    if (!*len || !src || *len > SIZE_MAX / sizeof(*src)) return NULL;
    uint64_t *copy = malloc(*len * sizeof(*src));
    if (!copy) return NULL;
    memcpy(copy, src, *len * sizeof(*src));
    qsort(copy, *len, sizeof(*src), compare_index);
    size_t n = 1;
    for (size_t i = 1; i < *len; ++i) if (copy[i] != copy[n - 1]) copy[n++] = copy[i];
    *len = n;
    return copy;
}

static void release_export(Export *e) {
    free_fields(e);
    free(e->rows);
    free(e->columns);
    free(e->path);
    free(e->option);
    free(e->second);
    free(e->directory);
    free(e->staging);
    free(e->output);
    free(e->clipboard);
    free(e);
}

uint64_t pond_export_prepare(uint64_t grid, const char *format, const char *path,
                             const char *option, const char *second, bool header,
                             bool first_flag, bool second_flag, bool overwrite,
                             const uint64_t *rows, size_t row_count,
                             const uint64_t *columns, size_t column_count) {
    if (!grid || !format || !path || !option || !second) return 0;
    Export *e = calloc(1, sizeof(Export));
    if (!e) return 0;
    e->grid = grid;
    e->source = pond_result_conn(grid);
    static const char *formats[] = {"csv", "tsv", "xlsx", "sql", "xml", "md", "parquet", "json", "ndjson", "clipboard"};
    for (e->format = CSV; e->format < INVALID; ++e->format)
        if (!strcmp(format, formats[e->format])) break;
    e->path = strdup(path);
    e->option = strdup(option);
    e->second = strdup(second);
    e->header = header;
    e->first_flag = first_flag;
    e->second_flag = second_flag;
    e->overwrite = overwrite;
    e->row_count = row_count;
    e->rows = selection(rows, &e->row_count);
    e->column_count = column_count;
    e->columns = selection(columns, &e->column_count);
    if (!e->path || !e->option || !e->second || (row_count && !e->rows) || (column_count && !e->columns)) {
        release_export(e);
        return 0;
    }
    if (!validate(e) || (e->format != CLIPBOARD && !open_target(e))) complete(e, false);
    return (uintptr_t)e;
}

uint64_t pond_export_staging(uint64_t job, uint8_t *path, size_t capacity) {
    Export *e = (Export *)(uintptr_t)job;
    if (!e || e->launched || !e->staging || atomic_load(&e->stage) != RUNNING) return 0;
    size_t n = strlen(e->staging);
    if (path && n <= capacity) memcpy(path, e->staging, n);
    return n;
}

void pond_export_launch(uint64_t job, bool managed) {
    Export *e = (Export *)(uintptr_t)job;
    if (!e || e->launched || atomic_load(&e->stage) != RUNNING) return;
    e->managed = managed;
    if (pthread_create(&e->thread, NULL, worker, e) == 0) e->launched = true;
    else complete(e, failure(e, "Could not start the export worker"));
}

uint64_t pond_export_start(uint64_t grid, const char *format, const char *path,
                           const char *option, const char *second, bool header,
                           bool first_flag, bool second_flag, bool overwrite,
                           const uint64_t *rows, size_t row_count,
                           const uint64_t *columns, size_t column_count) {
    uint64_t job = pond_export_prepare(grid, format, path, option, second, header,
                                       first_flag, second_flag, overwrite, rows, row_count, columns, column_count);
    pond_export_launch(job, false);
    return job;
}

void pond_export_cancel(uint64_t job) {
    Export *e = (Export *)(uintptr_t)job;
    int expected = RUNNING;
    if (e && atomic_compare_exchange_strong(&e->stage, &expected, CANCELLING)) {
        if (!e->launched) complete(e, false);
        else if (e->source) duckdb_interrupt(e->source);
    }
}

void pond_export_wait(uint64_t job) {
    Export *e = (Export *)(uintptr_t)job;
    if (!e || !e->launched || e->joined) return;
    pthread_join(e->thread, NULL);
    e->joined = true;
}

void pond_export_finish(uint64_t job) {
    Export *e = (Export *)(uintptr_t)job;
    if (!e) return;
    pond_export_cancel(job);
    pond_export_wait(job);
    release_export(e);
}

uint64_t pond_export_rows(uint64_t job) {
    Export *e = (Export *)(uintptr_t)job;
    return e ? atomic_load(&e->written) : 0;
}

uint32_t pond_export_status(uint64_t job) {
    Export *e = (Export *)(uintptr_t)job;
    if (!e) return FAILED;
    int stage = atomic_load(&e->stage);
    // DuckDB forgets an interrupt that arrives just before a query starts.
    if (stage == CANCELLING && e->launched && e->source) duckdb_interrupt(e->source);
    return stage == COMMITTING || stage == CANCELLING ? RUNNING : stage;
}

uint64_t pond_export_text(uint64_t job, bool clipboard, uint8_t *out, size_t capacity) {
    Export *e = (Export *)(uintptr_t)job;
    if (!e || !pond_export_status(job)) return 0;
    size_t n = clipboard ? e->length : strlen(e->error);
    if (n && n <= capacity) memcpy(out, clipboard ? (void *)e->clipboard : (void *)e->error, n);
    return n;
}
