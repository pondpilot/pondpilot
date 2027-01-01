#pragma once

// Source registry and permission ownership for duck.c. Registrations stage a
// new list and a DuckDB catalog transaction. Only commit publishes both.
static void free_sources(Source *s) {
    while (s) {
        Source *next = s->next;
        free(s->path);
        free(s->alias);
        free(s->sheet);
        free(s->qualified);
        free(s);
        s = next;
    }
}

static Source *new_source(const char *alias, const char *path, const char *sheet,
                          const char *qualified, bool database) {
    Source *s = calloc(1, sizeof(*s));
    if (!s) return NULL;
    s->alias = strdup(alias);
    s->path = strdup(path);
    s->sheet = strdup(sheet);
    s->qualified = strdup(qualified);
    s->database = database;
    if (s->alias && s->path && s->sheet && s->qualified) return s;
    free_sources(s);
    return NULL;
}

static bool replaced(const Source *s, const Source *old, bool workbook) {
    return old && (s == old || (workbook && !strcmp(s->path, old->path)));
}

static bool clone_sources(Source *list, Source **dst, const Source *skip, bool workbook) {
    *dst = NULL;
    Source **tail = dst;
    for (Source *s = list; s; s = s->next) {
        if (replaced(s, skip, workbook)) continue;
        *tail = new_source(s->alias, s->path, s->sheet, s->qualified, s->database);
        if (!*tail) { free_sources(*dst); *dst = NULL; return false; }
        (*tail)->generation = s->generation;
        (*tail)->id = s->id;
        (*tail)->wal = s->wal;
        tail = &(*tail)->next;
    }
    return true;
}

static Source *find_source(Source *list, const char *alias) {
    for (Source *s = list; s; s = s->next) if (!strcasecmp(alias, s->alias)) return s;
    return NULL;
}

#define PENDING_CATALOG "__pondpilot_detach_"

static bool reserved(const char *name) {
    return !strncasecmp(name, PENDING_CATALOG, sizeof(PENDING_CATALOG) - 1) || !strcasecmp(name, POND_SERVERS) ||
           !strcasecmp(name, "data") || !strcasecmp(name, "pond_result") ||
           !strcasecmp(name, "pond_snapshot") || !strcasecmp(name, "pond_inspection") || !strcasecmp(name, "pond_visible") || !strcasecmp(name, "pond_live") || !strcasecmp(name, "pond_source") || !strcasecmp(name, "pond_rows") || !strcasecmp(name, "pond_set") || !strcasecmp(name, "pond_numbered") || !strcasecmp(name, "pond_ranked") || !strcasecmp(name, "pondpilot") ||
           !strcasecmp(name, "memory") || !strcasecmp(name, "system") || !strcasecmp(name, "temp");
}

static bool file_identity(const char *path, PondFileId *id) {
#ifdef _WIN32
    BY_HANDLE_FILE_INFORMATION info;
    if (!pond_win_identity(path, &info)) return false;
    if (info.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) {
        errno = EINVAL;
        return false;
    }
    *id = (PondFileId){info.dwVolumeSerialNumber, ((uint64_t)info.nFileIndexHigh << 32) | info.nFileIndexLow, true};
#else
    struct stat st;
    if (lstat(path, &st)) return false;
    if (!S_ISREG(st.st_mode)) { errno = EINVAL; return false; }
    *id = (PondFileId){(uint64_t)st.st_dev, (uint64_t)st.st_ino, true};
#endif
    return true;
}

static bool same_identity(PondFileId a, PondFileId b) {
    return a.present && b.present && a.device == b.device && a.file == b.file;
}

static bool apply_grants(Query *q, Source *list) {
    Workspace *w = q->workspace;
    size_t count = !!w->ca;
    for (Source *s = list; s; s = s->next) count += s->database ? 2 : 1;
    for (Grant *g = w->remote; g; g = g->next) if (g->references) count++;
    PondReadGrant *paths = calloc(count + 1, sizeof(*paths));
    if (!paths) return fail(q, "Could not allocate source grants.");
    size_t n = 0;
    bool ok = true;
    if (w->ca) paths[n++] = (PondReadGrant){w->ca, w->ca_id};
    for (Grant *g = w->remote; g; g = g->next) if (g->references) paths[n++].path = g->url;
    for (Source *s = list; s; s = s->next) paths[n++] = (PondReadGrant){s->path, s->id};
    size_t owned = n;
    for (Source *s = list; s; s = s->next) {
        if (!s->database) continue;
        paths[n] = (PondReadGrant){format("%s.wal", s->path), s->wal};
        if (!paths[n++].path) { ok = false; break; }
    }
    ok = ok && pond_allow(q->conn, paths, n);
    for (size_t i = owned; i < n; i++) free((void *)paths[i].path);
    free(paths);
    return ok || fail(q, "Could not apply approved file paths.");
}

bool pond_remote_grant(uint64_t id, const char *url, bool add) {
    Query *q = (Query *)(uintptr_t)id;
    if (!q || q->running || !url || (strncmp(url, "https://", 8) && strncmp(url, "http://", 7) &&
        strncmp(url, "s3://", 5))) return false;
    Workspace *w = q->workspace;
    write_catalog(w);
    Grant **p = &w->remote;
    while (*p && strcmp((*p)->url, url)) p = &(*p)->next;
    if (add && !*p) {
        *p = calloc(1, sizeof(**p));
        if (*p && !((*p)->url = strdup(url))) { free(*p); *p = NULL; }
    }
    bool ok = *p != NULL;
    if (ok) {
        size_t previous = (*p)->references;
        (*p)->references = add ? previous + 1 : previous - 1;
        ok = apply_grants(q, w->sources);
        if (!ok) (*p)->references = previous;
        if (!(*p)->references) {
            Grant *removed = *p;
            *p = removed->next;
            free(removed->url);
            free(removed);
        }
    }
    pthread_rwlock_unlock(&w->catalog);
    return ok;
}

static bool same_file(const char *path, const char *protected) {
    if (!protected) return false;
#ifdef _WIN32
    if (!strcasecmp(path, protected)) return true;
    // The CRT's st_ino is always zero, even for distinct files.
    BY_HANDLE_FILE_INFORMATION a, b;
    return pond_win_identity(path, &a) && pond_win_identity(protected, &b) &&
           a.dwVolumeSerialNumber == b.dwVolumeSerialNumber &&
           a.nFileIndexHigh == b.nFileIndexHigh && a.nFileIndexLow == b.nFileIndexLow;
#else
    if (!strcmp(path, protected)) return true;
    struct stat a, b;
    return !stat(path, &a) && !stat(protected, &b) && a.st_dev == b.st_dev && a.st_ino == b.st_ino;
#endif
}

static bool database_path(const char *path, const char *db) {
    if (!db) return false;
    if (same_file(path, db)) return true;
    const char *suffixes[] = {".wal", ".wal.checkpoint", ".wal.recovery"};
    for (size_t i = 0; i < sizeof(suffixes) / sizeof(*suffixes); ++i) {
        char *wal = format("%s%s", db, suffixes[i]);
        bool match = !wal || same_file(path, wal);
        free(wal);
        if (match) return true;
    }
    return false;
}

static bool workspace_path(const char *path, const char *db, const char *clipboard_alias) {
    if (!db) return false;
    if (database_path(path, db)) return true;
    const char *leaf = strrchr(db, '/');
    if (!leaf || strcasecmp(leaf + 1, "pondpilot.db")) return false;
    static const char *const files[] = {
        "workspace.json", "workspace.before-v1.json", "workspace.lock",
        "workspace.export", "workspace.open", "workspace.open.lock",
        "workspace.owner", "workspace.takeover", "workspace.reset",
        "workspace.json.reset", "workspace.before-v1.json.reset",
        "pondpilot.db", "pondpilot.db.tmp", "pondpilot.db.wal",
        "pondpilot.db.wal.checkpoint", "pondpilot.db.wal.recovery",
        "pondpilot.db.reset", "pondpilot.db.wal.reset",
        "pondpilot.db.wal.checkpoint.reset", "pondpilot.db.wal.recovery.reset"
    };
    return pond_private_file(path, db, clipboard_alias, files, sizeof(files) / sizeof(*files));
}

// A save target may not exist yet. Resolve its parent to recognize a private
// filename even when the selected directory contains '..' or a symlink.
static char *canonical_target(const char *path) {
#ifdef _WIN32
    return pond_win_target(path);
#else
    char *resolved = canonical(path);
    if (resolved || errno != ENOENT) return resolved;
    const char *slash = strrchr(path, '/');
    char *parent = slash ? strndup(path, (size_t)(slash - path)) : strdup(".");
    char *dir = parent ? canonical(*parent ? parent : "/") : NULL;
    free(parent);
    if (!dir) return NULL;
    resolved = format("%s%s%s", dir, strcmp(dir, "/") ? "/" : "", slash ? slash + 1 : path);
    free(dir);
    return resolved;
#endif
}

// Called with the catalog lock, including while an SQL attachment is pending.
static bool protected_target(Workspace *w, const char *path, PondFileId target) {
    bool match = workspace_path(path, w->db_path, NULL) || same_file(path, w->ca) || same_identity(target, w->ca_id);
    for (Source *s = w->sources; !match && s; s = s->next) {
        // An active reader can still own the original file after a rename.
        match = same_identity(target, s->id) || same_identity(target, s->wal) ||
                (s->database ? database_path(path, s->path) : same_file(path, s->path));
    }
    for (Attachment *a = w->attachments; !match && a; a = a->next)
        match = a->path && (same_identity(target, a->id) || same_identity(target, a->wal) || database_path(path, a->path));
    return match;
}

static bool protected_path(uint64_t id, const char *path, bool settled) {
    Query *q = (Query *)(uintptr_t)id;
    if (!q || !path || !*path) return true;
    Workspace *w = q->workspace;
    char *resolved = canonical_target(path);
    if (!resolved) return true;
    PondFileId target = {0};
    file_identity(resolved, &target);
    // An import can hold the catalog for a long time. The lists themselves
    // only change under both locks.
    if (settled) pthread_rwlock_rdlock(&w->catalog);
    else pthread_mutex_lock(&w->registry);
    bool match = protected_target(w, resolved, target);
    if (settled) pthread_rwlock_unlock(&w->catalog);
    else pthread_mutex_unlock(&w->registry);
    free(resolved);
    return match;
}

bool pond_protected_path(uint64_t id, const char *path) { return protected_path(id, path, true); }
bool pond_known_path(uint64_t id, const char *path) { return protected_path(id, path, false); }

typedef struct {
    XML_Parser parser;
    char **names;
    size_t count;
} Sheets;

static void XMLCALL sheet_entry(void *ctx, const XML_Char *tag, const XML_Char **attrs) {
    Sheets *s = ctx;
    const char *local = strrchr(tag, ':');
    if (strcmp(local ? local + 1 : tag, "sheet")) return;
    for (size_t i = 0; attrs[i]; i += 2) {
        if (strcmp(attrs[i], "name") || !*attrs[i + 1]) continue;
        char **p = realloc(s->names, (s->count + 1) * sizeof(*p));
        if (p) {
            s->names = p;
            if ((p[s->count] = strdup(attrs[i + 1]))) { s->count++; return; }
        }
        XML_StopParser(s->parser, XML_FALSE);
        return;
    }
}

static void XMLCALL reject_doctype(void *ctx, const XML_Char *name, const XML_Char *sys,
                                   const XML_Char *pub, int subset) {
    (void)name; (void)sys; (void)pub; (void)subset;
    XML_StopParser(((Sheets *)ctx)->parser, XML_FALSE);
}

// Read only workbook metadata from the approved file. Sheet cells are scanned
// by the built-in Excel extension when the corresponding view is queried.
static bool workbook(const char *path, PondFileId id, Sheets *s) {
    struct archive *a = archive_read_new();
    if (!a) return false;
    archive_read_support_format_zip(a);
    bool ok = false;
    struct archive_entry *entry;
    // The workbook metadata reader is outside DuckDB's SessionFiles. Check
    // the identity of the actual archive descriptor before parsing any bytes.
#ifdef _WIN32
    wchar_t *wide = pond_win_wide(path);
    int fd = wide ? _wopen(wide, _O_RDONLY | _O_BINARY | _O_NOINHERIT) : -1;
    free(wide);
    BY_HANDLE_FILE_INFORMATION info;
    bool same = fd >= 0 && GetFileInformationByHandle((HANDLE)_get_osfhandle(fd), &info) &&
                info.dwVolumeSerialNumber == id.device &&
                (((uint64_t)info.nFileIndexHigh << 32) | info.nFileIndexLow) == id.file;
#else
    int fd = open(path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK);
    struct stat st;
    bool same = fd >= 0 && !fstat(fd, &st) && S_ISREG(st.st_mode) &&
                (uint64_t)st.st_dev == id.device && (uint64_t)st.st_ino == id.file;
#endif
    if (same && archive_read_open_fd(a, fd, 65536) == ARCHIVE_OK) {
        while (archive_read_next_header(a, &entry) == ARCHIVE_OK) {
            const char *name = archive_entry_pathname(entry);
            if (!name || (strcasecmp(name, "xl/workbook.xml") && strcasecmp(name, "xl\\workbook.xml"))) continue;
            s->parser = XML_ParserCreate(NULL);
            if (!s->parser) break;
            XML_SetUserData(s->parser, s);
            XML_SetStartElementHandler(s->parser, sheet_entry);
            XML_SetStartDoctypeDeclHandler(s->parser, reject_doctype);
            char buf[16384];
            size_t remaining = 16 * 1024 * 1024;
            for (;;) {
                la_ssize_t n = archive_read_data(a, buf, sizeof(buf));
                if (n < 0 || (size_t)n > remaining ||
                    XML_Parse(s->parser, buf, (int)n, !n) != XML_STATUS_OK) break;
                if (!n) { ok = s->count > 0; break; }
                remaining -= (size_t)n;
            }
            XML_ParserFree(s->parser);
            break;
        }
    }
    archive_read_free(a);
    if (fd >= 0) close(fd);
    return ok;
}

#define SQL_QUOTED(col) "'\"' || replace(" col ", '\"', '\"\"') || '\"'"
#define SQL_QUALIFIED(db, schema, name) SQL_QUOTED(db) " || '.' || " SQL_QUOTED(schema) " || '.' || " SQL_QUOTED(name)
#define SQL_TABLE SQL_QUALIFIED("table_catalog", "table_schema", "table_name")
#define SQL_COLUMN SQL_QUALIFIED("database_name", "schema_name", "table_name")
#define SQL_INTERNAL "('pond_result','pond_visible','pond_live','pond_source','pond_rows','pond_set','pond_numbered','pond_ranked','data')"
// MotherDuck keeps an internal catalog attached whenever its plug-in is loaded.
#define SQL_LIVE(name) " AND NOT starts_with(" name ", '" PENDING_CATALOG "') AND " name " <> 'md_information_schema' "

// DuckDB cannot list the views of an SQLite file when one of them no longer
// works, for example after its table is gone. The error also ends a listing of
// every other database. Read the names of these views from SQLite instead.
// Opening a broken one reports what is wrong with it.
static char *sqlite_tables(const char *catalog) {
    return format("SELECT database_name AS table_catalog, schema_name AS table_schema, table_name, "
        "'BASE TABLE' AS table_type FROM system.main.duckdb_tables() WHERE database_name=%s "
        "UNION ALL SELECT %s, 'main', name, 'VIEW' FROM sqlite_query(%s, "
        "'SELECT name FROM sqlite_master WHERE type=''view''')", catalog, catalog, catalog);
}

static char *all_tables(Query *q) {
    Rows files = {0};
    if (!execute(q, "SELECT database_name FROM system.main.duckdb_databases() WHERE type='sqlite'", &files)) return NULL;
    char *skip = strdup("''"), *lists = strdup("");
    for (idx_t i = 0; skip && lists && i < files.rows; i++) {
        char *name = cell_string(&files, i, 0);
        char *label = literal(name);
        // A source on its way out is still attached under an internal name.
        bool gone = name && !strncmp(name, PENDING_CATALOG, sizeof(PENDING_CATALOG) - 1);
        char *tables = !label ? NULL : gone ? strdup("") : sqlite_tables(label);
        char *names = tables ? format("%s,%s", skip, label) : NULL;
        char *parts = names ? format("%s%s%s", lists, gone ? "" : " UNION ALL ", tables) : NULL;
        free(name);
        free(label);
        free(tables);
        free(skip);
        free(lists);
        skip = names;
        lists = parts;
    }
    release(&files);
    char *sql = skip && lists ? format("SELECT table_catalog, table_schema, table_name, table_type "
        "FROM information_schema.tables WHERE table_catalog NOT IN (%s)%s "
        "UNION ALL SELECT catalog, schema, name, 'BASE TABLE' FROM " POND_SERVERS ".main.objects", skip, lists) : NULL;
    free(skip);
    free(lists);
    if (!sql) fail(q, "Out of memory reading the catalog.");
    return sql;
}

static void free_metadata(Metadata *m) {
    release(&m->tables);
    release(&m->columns);
    release(&m->links);
    release(&m->schemas);
    free_sources(m->sources);
    *m = (Metadata){0};
}

static bool load_metadata(Query *q, Metadata *m, Source *sources, uint64_t revision) {
    m->revision = revision;
    char *tables = all_tables(q);
    bool ok = tables && query(q, &m->tables, "SELECT " SQL_TABLE ", table_catalog, table_schema, table_name, table_type "
        "FROM (%s) WHERE NOT (table_catalog='temp' AND table_name IN " SQL_INTERNAL ") "
        SQL_LIVE("table_catalog")
        "ORDER BY table_catalog, table_schema, table_name", tables);
    free(tables);
    return ok &&
        execute(q, "WITH members AS (SELECT database_name, schema_name, table_name, constraint_type, "
        "unnest(constraint_column_names) AS column_name FROM system.main.duckdb_constraints() "
        "WHERE constraint_type='PRIMARY KEY' OR (constraint_type='UNIQUE' AND len(constraint_column_names)=1)), "
        "keys AS (SELECT database_name, schema_name, table_name, column_name, "
        "bool_or(constraint_type='PRIMARY KEY') AS pk, bool_or(constraint_type='UNIQUE') AS uq "
        "FROM members GROUP BY ALL) "
        "SELECT " SQL_COLUMN ", column_name, data_type, pk::VARCHAR, required::VARCHAR, uq::VARCHAR FROM ("
        "SELECT database_name, schema_name, table_name, column_index, column_name, data_type, coalesce(keys.pk, false) AS pk, "
        "NOT c.is_nullable AS required, coalesce(keys.uq, false) AS uq "
        "FROM system.main.duckdb_columns() c LEFT JOIN keys USING "
        "(database_name, schema_name, table_name, column_name) WHERE NOT c.internal AND "
        "NOT (database_name='temp' AND table_name IN " SQL_INTERNAL ") " SQL_LIVE("database_name")
        "UNION ALL SELECT catalog, schema, name, position, label, type, pk, required, uq FROM " POND_SERVERS ".main.fields) "
        "ORDER BY database_name, schema_name, table_name, column_index", &m->columns) &&
        execute(q, "SELECT " SQL_COLUMN ", label, " SQL_QUALIFIED("database_name", "other_schema", "other") ", other_label FROM ("
        "SELECT database_name, schema_name, table_name, unnest(constraint_column_names) AS label, schema_name AS other_schema, "
        "referenced_table AS other, unnest(referenced_column_names) AS other_label, constraint_index AS position "
        "FROM system.main.duckdb_constraints() WHERE constraint_type='FOREIGN KEY' " SQL_LIVE("database_name")
        "UNION ALL SELECT catalog, schema, name, label, other_schema, other, other_label, position FROM " POND_SERVERS ".main.links) "
        "ORDER BY database_name, schema_name, table_name, position", &m->links) &&
        execute(q, "SELECT database_name, schema_name FROM system.main.duckdb_schemas() "
        "WHERE database_name NOT IN ('system','temp')" SQL_LIVE("database_name")
        "UNION ALL SELECT catalog, schema FROM " POND_SERVERS ".main.spaces ORDER BY 1,2", &m->schemas) &&
        clone_sources(sources, &m->sources, NULL, false);
}

static bool metadata(Query *q) {
    // The catalog lock pins the source registry. Ordinary SQL can still
    // commit DDL in another tab between the table, column and key reads.
    // Use one DuckDB snapshot and retain the pre-BEGIN revision, so any
    // intervening commit invalidates this complete snapshot on the next job.
    Workspace *w = q->workspace;
    uint64_t revision = w->revision;
    Metadata next = {0};
    if (!execute(q, "BEGIN TRANSACTION", NULL) || !load_metadata(q, &next, w->sources, revision) ||
        !execute(q, "COMMIT", NULL)) {
        rollback(q);
        free_metadata(&next);
        return false;
    }
    if (interrupted(q)) {
        free_metadata(&next);
        return false;
    }
    free_metadata(&q->catalog);
    q->catalog = next;
    return true;
}

static bool is_database(const char *ext) {
    return !strcasecmp(ext, ".duckdb") || !strcasecmp(ext, ".db") || !strcasecmp(ext, ".sqlite") ||
           !strcasecmp(ext, ".sqlite3") || !strcasecmp(ext, ".db3");
}

// Both engines use .db. SQLite names itself in the first bytes of the file.
bool pond_sqlite_file(const char *path) {
    char start[16] = {0};
    FILE *file = fopen(path, "rb");
    bool found = file && fread(start, 1, sizeof(start), file) == sizeof(start) && !memcmp(start, "SQLite format 3", 16);
    if (file) fclose(file);
    return found;
}

static bool open_sqlite(Query *q) {
    return pond_remote_load((uintptr_t)q, "sqlite_scanner") || fail(q, "SQLite support isn't installed.");
}

static bool is_workbook(const char *path) {
    const char *ext = strrchr(path, '.');
    return ext && !strcasecmp(ext, ".xlsx");
}

static char *source_sql(const char *file, const char *ext, const char *sheet) {
    if (!strcasecmp(ext, ".parquet")) return format("read_parquet(%s)", file);
    if (!strcasecmp(ext, ".json") || !strcasecmp(ext, ".jsonl") || !strcasecmp(ext, ".ndjson"))
        return format("read_json_auto(%s)", file);
    if (!strcasecmp(ext, ".xlsx")) {
        char *name = literal(sheet);
        char *reader = name ? format("read_xlsx(%s, sheet=%s, ignore_errors=true)", file, name) : NULL;
        free(name);
        return reader;
    }
    if (!strcasecmp(ext, ".dta") || !strcasecmp(ext, ".sas7bdat") || !strcasecmp(ext, ".xpt") ||
        !strcasecmp(ext, ".sav") || !strcasecmp(ext, ".zsav") || !strcasecmp(ext, ".por"))
        return format("read_stat(%s)", file);
    if (strcasecmp(ext, ".csv") && strcasecmp(ext, ".tsv") && strcasecmp(ext, ".txt")) return NULL;
    const char *header = !strncmp(sheet, "csv:header", 10) ? ", header=true" :
                         !strncmp(sheet, "csv:noheader", 12) ? ", header=false" : "";
    const char *errors = strstr(sheet, ":ignore_errors") ? ", ignore_errors=true" : "";
    // Match createCSVView and CSV_MAX_LINE_SIZE in the web importer. DuckDB
    // reads 16 of the longest lines at once unless it is told otherwise. That
    // is 320 MB to look at the first rows. A line can cross into the next
    // buffer, so each only has to be longer than one line.
    const char *options = !strcasecmp(ext, ".csv") ? ", strict_mode=false" :
                          !strcasecmp(ext, ".tsv") ? ", delim='\\t'" : "";
    return format("read_csv(%s, max_line_size=20971520, buffer_size=33554432%s%s%s)", file, options, header, errors);
}

#define FILE_VIEW_NAMES "SELECT view_name FROM system.main.duckdb_views() " \
    "WHERE database_name='pondpilot' AND schema_name='main' AND NOT internal " \
    "AND tags['" POND_FILE_VIEW_TAG "']=view_name"

// File registrations last for one workspace session. A crash can leave
// the views in the persistent catalog, but cannot grant access to the files.
// Clear only our tagged views and never evaluate the stored SELECT bodies.
static bool clear_file_views(Query *q) {
    Rows views = {0};
    bool ok = execute(q, "BEGIN TRANSACTION", NULL) && execute(q, FILE_VIEW_NAMES, &views);
    for (idx_t i = 0; ok && i < views.rows; i++) {
        char *name = cell_string(&views, i, 0);
        char *alias = identifier(name);
        ok = alias && query(q, NULL, "DROP VIEW pondpilot.main.%s", alias);
        free(alias);
        free(name);
    }
    release(&views);
    if (ok) ok = execute(q, "COMMIT", NULL);
    if (!ok) rollback(q);
    return ok;
}

static bool install_source(Query *q, Source *source) {
    char *file = literal(source->path);
    char *alias = identifier(source->alias);
    bool ok = false;
    if (file && alias && source->database) {
        Rows r = {0};
        char *label = literal(source->alias);
        bool lite = pond_sqlite_file(source->path);
        char *tables = !label ? NULL : lite ? sqlite_tables(label) :
            format("SELECT * FROM information_schema.tables WHERE table_catalog=%s", label);
        ok = tables && (!lite || open_sqlite(q)) &&
             query(q, NULL, "ATTACH %s AS %s (%sREAD_ONLY)", file, alias, lite ? "TYPE sqlite, " : "") &&
             query(q, &r, "SELECT " SQL_TABLE " FROM (%s) WHERE table_schema<>'information_schema' "
                   "ORDER BY table_type, table_schema, table_name LIMIT 1", tables);
        free(tables);
        // A schema or sequence alone is not an explorer source. Reject it
        // before commit so a relink keeps the previous catalog and grants.
        if (ok && !r.rows) ok = fail(q, "This database has no user tables or views.");
        if (ok) {
            free(source->qualified);
            source->qualified = cell_string(&r, 0, 0);
            ok = source->qualified != NULL;
        }
        release(&r);
        free(label);
    } else if (file && alias) {
        const char *ext = strrchr(source->path, '.');
        char *reader = ext ? source_sql(file, ext, source->sheet) : NULL;
        if (!reader) fail(q, "Unsupported data source. Choose a supported file type.");
        else if (!atomic_load(&q->cancelled)) {
            // Resolve the built-in reader even when a script defines a
            // same-named table macro in the active search path.
            char *sql = format("CREATE VIEW pondpilot.main.%s AS SELECT * FROM system.main.%s", alias, reader);
            duckdb_result result = {0};
            ok = sql && pond_create_file_view(q->conn, sql, &result);
            if (!ok) {
                const char *why = duckdb_result_error(&result);
                // DuckDB includes the full offending line before the cause,
                // sometimes several MiB. Keep the actionable part in view.
                if (why && strstr(why, "Maximum line size of 20971520 bytes exceeded"))
                    why = "CSV line exceeds the 20 MiB limit. Split the data into shorter records.";
                fail(q, why);
            }
            duckdb_destroy_result(&result);
            free(sql);
        }
        free(reader);
    }
    free(file);
    free(alias);
    return ok;
}

static bool workbook_reserved(Query *q, const char *alias, const char *sheet) {
    if (find_source(q->batch, alias)) return true;
    Source *prior = find_source(q->workspace->sources, alias);
    // Names from unrelated files are already present in the staged list.
    // A named refresh can reuse its own sheet's previous generated name.
    return prior && (!*q->alias || strcasecmp(prior->sheet, sheet));
}

static bool stage_source(Query *q, Source ***tail, Source *list, const char *path,
                         const char *base, const char *sheet, bool database, bool automatic) {
    if (!strncasecmp(base, PENDING_CATALOG, sizeof(PENDING_CATALOG) - 1))
        return fail(q, "Choose a source alias outside the internal database namespace.");
    char *alias = strdup(base);
    // A new sheet can precede an unchanged one in workbook order. Reserve
    // every old alias to avoid misdirecting a previous SQL reference.
    bool reserve = automatic && q->op == WORKBOOK;
    // A managed file called data lives in pondpilot.main. Per-connection
    // bindings explicitly create and drop temp.main.data, a separate object.
    // SQL mutation targets and attachment aliases still use reserved().
    for (unsigned i = 1; alias && ((reserved(alias) && (database || strcasecmp(alias, "data"))) || find_source(list, alias) ||
            (reserve && workbook_reserved(q, alias, sheet))); i++) {
        free(alias);
        if (!automatic) return fail(q, "That name is in use. Choose a different source alias.");
        alias = format("%s_%u", base, i);
    }
    if (!alias) return false;
    char *name = identifier(alias);
    char *qualified = name ? format("\"pondpilot\".\"main\".%s", name) : NULL;
    Source *s = qualified ? new_source(alias, path, sheet, database ? "" : qualified, database) : NULL;
    free(name);
    free(qualified);
    free(alias);
    if (!s) return false;
    s->generation = q->workspace->revision + 1;
    **tail = s;
    *tail = &s->next;
    return true;
}

static bool stage_sheets(Query *q, Source **list, Source ***tail, const char *path,
                         PondFileId id, const char *stem, bool automatic, const Source *old) {
    Source *hints = q->op == WORKBOOK ? q->batch : NULL;
    bool named = q->op == WORKBOOK && *q->alias;
    for (Source *h = hints; h; h = h->next) {
        if (strcmp(h->path, path) && strcmp(h->path, q->path) && (!old || strcmp(h->path, old->path)))
            return fail(q, "Choose sheets from a single Excel workbook.");
        if (!*h->sheet) {
            // The owner restores workbooks one at a time and reserves names
            // belonging to sources it has not registered with DuckDB yet.
            if (!*h->alias) return fail(q, "Choose a sheet or reserve a source name.");
            continue;
        }
        for (Source *prev = hints; prev != h; prev = prev->next)
            if (!strcasecmp(prev->sheet, h->sheet))
                return fail(q, "Choose only one name for each Excel sheet.");
    }
    Source **first = *tail;
    Sheets sheets = {0};
    bool ok = workbook(path, id, &sheets);
    if (!ok) fail(q, "This Excel workbook has no readable sheets.");
    for (size_t i = 0; ok && i < sheets.count; ++i) {
        const char *sheet = sheets.names[i];
        Source *hint = hints;
        while (hint && strcasecmp(hint->sheet, sheet)) hint = hint->next;
        if (hint) {
            if (*hint->alias) ok = stage_source(q, tail, *list, path, hint->alias, sheet, false, false);
            continue;
        }
        bool matched = false;
        if (old && !named) {
            for (Source *s = q->workspace->sources; ok && s; s = s->next) {
                if (strcmp(s->path, old->path) || strcasecmp(s->sheet, sheet)) continue;
                matched = true;
                ok = stage_source(q, tail, *list, path, s->alias, sheet, false, false);
            }
        }
        if (matched) continue;
        bool qualify = named || sheets.count > 1;
        char *label = qualify ? format("%s_%s", stem, sheet) : strdup(stem);
        ok = label && stage_source(q, tail, *list, path, label, sheet, false, automatic || qualify);
        free(label);
    }
    for (size_t i = 0; i < sheets.count; ++i) free(sheets.names[i]);
    free(sheets.names);
    if (ok && !*first) return fail(q, "No Excel sheets were selected.");
    return ok;
}

static bool source_wal(Query *q, const char *path, PondFileId *id) {
    char *wal = format("%s.wal", path);
    if (!wal) return fail(q, "Unable to prepare the database path.");
    bool ok;
    if (file_identity(wal, id)) {
        char *resolved = canonical(wal);
        ok = resolved && pond_same_path(wal, resolved) && !workspace_path(resolved, q->workspace->db_path, NULL);
        free(resolved);
    } else ok = errno == ENOENT;
    free(wal);
    return ok || fail(q, "Cannot open this database's write-ahead log.");
}

static bool stage_file(Query *q, Source **list, const char *path, PondFileId id, const char *alias,
                       const char *sheet, const Source *old) {
    const char *ext = strrchr(path, '.');
    const char *base = strrchr(path, '/');
    base = base ? base + 1 : path;
    if (!ext || ext < base) return fail(q, "Choose a file with a supported extension.");
    bool automatic = !*alias;
    char *stem = automatic ? strndup(base, (size_t)(ext - base)) : strdup(alias);
    if (!stem || !*stem) { free(stem); return fail(q, "Choose a source name."); }
    if (automatic && !old) {
        for (char *p = stem; *p; p++)
            if ((unsigned char)*p < 128 && !isalnum((unsigned char)*p)) *p = '_';
    }
    Source **tail = list;
    while (*tail) tail = &(*tail)->next;
    Source **first = tail;
    bool ok = is_workbook(path) && !*sheet ?
        stage_sheets(q, list, &tail, path, id, stem, automatic, old) :
        stage_source(q, &tail, *list, path, stem, sheet, is_database(ext), automatic);
    free(stem);
    for (Source *s = *first; ok && s; s = s->next) {
        s->id = id;
        if (s->database && !source_wal(q, path, &s->wal)) return false;
    }
    return ok;
}

// DuckDB undoes ATTACH on rollback, but DETACH is immediate and irreversible.
// Hold the original under a private alias until the transaction finishes.
// Restore or release it on a separate connection that cannot be interrupted
// by a cancellation of the initiating query. The caller holds mutation.
//
// The explorer reads the catalog before it commits, and DuckDB looks into every
// attached database for that. An SQLite file would be opened again, although its
// permission or the file itself can be gone. Detach it at once when the caller
// gives its path, and attach it again if the transaction fails.
static bool stage_detach(Query *q, const char *alias, const char *path) {
    Rows active = {0};
    char *name = identifier(alias), *value = literal(alias);
    bool ok = name && value && query(q, &active,
        "SELECT 1 WHERE system.main.lower(system.main.current_database())=system.main.lower(%s)", value);
    if (ok && active.rows) ok = fail(q, "Choose a different default database before detaching this catalog.");
    release(&active);
    Rows lite = {0};
    ok = ok && query(q, &lite, "SELECT 1 FROM system.main.duckdb_databases() WHERE database_name=%s AND type='sqlite'", value);
    bool now = path && lite.rows;
    release(&lite);
    free(value);
    if (!ok) { free(name); return false; }
    PendingDetach *item = calloc(1, sizeof(*item));
    char *held = format(PENDING_CATALOG "%llu", (unsigned long long)++q->workspace->next_detach);
    if (item && held) {
        char *file = now ? literal(path) : NULL;
        item->restore = now ? file ? format("ATTACH %s AS %s (TYPE sqlite, READ_ONLY)", file, name) : NULL :
            format("ALTER DATABASE IF EXISTS %s SET ALIAS TO %s", held, name);
        free(file);
        item->detach = format("DETACH IF EXISTS %s", held);
    }
    ok = item && item->restore && item->detach &&
         (q->cleanup || duckdb_connect(q->workspace->db, &q->cleanup) == DuckDBSuccess) &&
         (now || query(q, NULL, "ALTER DATABASE %s SET ALIAS TO %s", name, held));
    if (ok && now) {
        char *sql = format("DETACH %s", name);
        duckdb_result result = {0};
        ok = sql && duckdb_query(q->cleanup, sql, &result) == DuckDBSuccess;
        if (!ok) fail(q, duckdb_result_error(&result));
        duckdb_destroy_result(&result);
        free(sql);
    }
    if (ok) {
        item->next = q->detach;
        q->detach = item;
    } else {
        if (item) { free(item->restore); free(item->detach); free(item); }
        if (!q->detach) duckdb_disconnect(&q->cleanup);
    }
    free(held);
    free(name);
    return ok;
}

static bool settle_detach(Query *q, bool committed) {
    bool ok = true;
    while (q->detach) {
        PendingDetach *item = q->detach;
        q->detach = item->next;
        const char *sql = committed ? item->detach : item->restore;
        if (duckdb_query(q->cleanup, sql, NULL) != DuckDBSuccess) ok = false;
        free(item->restore);
        free(item->detach);
        free(item);
    }
    duckdb_disconnect(&q->cleanup);
    return ok || fail(q, "Could not finish updating database attachments. Close and reopen the workspace.");
}

static char *source_path(Query *q, const char *name, PondFileId *id) {
    // Blood resolves user-selected links before queueing the grant. A
    // different target now is a path change, never implicit permission.
    if (!file_identity(name, id)) {
        fail(q, "Cannot open this file. Check its location and permissions.");
        return NULL;
    }
    char *path = canonical(name);
    PondFileId current;
    if (!path || !pond_same_path(name, path) || !file_identity(path, &current) || !same_identity(*id, current)) {
        fail(q, "This file's location changed. Select the source again.");
    } else if (workspace_path(path, q->workspace->db_path, q->op == REGISTER ? q->alias : NULL)) {
        fail(q, "This file belongs to the open workspace. Use the pondpilot catalog for managed data.");
    } else return path;
    free(path);
    return NULL;
}

static Source *registered_source(Source *list, const char *path, const char *alias, const char *sheet) {
    for (Source *s = list; s; s = s->next) {
        if (strcmp(s->path, path) || (*sheet && strcmp(s->sheet, sheet)) ||
            (*alias && strcasecmp(alias, s->alias))) continue;
        return s;
    }
    return NULL;
}

static bool stage_batch(Query *q, Source **staged) {
    for (Source *item = q->batch; item; item = item->next) {
        if (atomic_load(&q->cancelled)) return false;
        PondFileId id;
        char *path = source_path(q, item->path, &id);
        if (!path) return false;
        bool ok = registered_source(*staged, path, item->alias, item->sheet) ||
                  stage_file(q, staged, path, id, item->alias, item->sheet, NULL);
        free(path);
        if (!ok) return false;
    }
    return true;
}

static bool drop_source(Query *q, const Source *s) {
    if (s->database) return stage_detach(q, s->alias, s->path);
    Rows owned = {0};
    char *name = literal(s->alias);
    bool ok = name && query(q, &owned, FILE_VIEW_NAMES " AND view_name=%s", name);
    if (ok && owned.rows != 1) ok = fail(q, "The source view changed outside the explorer. Reopen this workspace.");
    if (ok) ok = query(q, NULL, "DROP VIEW %s", s->qualified);
    release(&owned);
    free(name);
    return ok;
}

// An empty Excel sheet causes a binder error which aborts an explicit
// transaction. Check sheets before dropping any existing views so an empty
// tab can be skipped without discarding the other sheets in the workbook.
static bool check_sheets(Query *q, Source **added) {
    Source **skipped = &q->skipped;
    for (Source **entry = added; *entry;) {
        Source *s = *entry;
        if (is_workbook(s->path)) {
            char *file = literal(s->path);
            char *reader = file ? source_sql(file, ".xlsx", s->sheet) : NULL;
            bool ok = reader && query(q, NULL, "DESCRIBE SELECT * FROM system.main.%s", reader);
            free(file);
            free(reader);
            if (!ok) {
                const char *empty = "Binder Error: No rows found in xlsx file";
                if (strncmp(q->error, empty, strlen(empty))) return false;
                q->error[0] = 0;
                *entry = s->next;
                s->next = NULL;
                *skipped = s;
                skipped = &s->next;
                continue;
            }
        }
        entry = &s->next;
    }
    for (Source *s = q->skipped; s; s = s->next) {
        if (!registered_source(*added, s->path, "", ""))
            return fail(q, "This workbook has no data in any selected sheet.");
    }
    return true;
}

static bool change_source(Query *q, const char *path, PondFileId id, const Source *old, Source **bound) {
    Workspace *w = q->workspace;
    bool book = q->op == WORKBOOK || q->op == REMOVE_WORKBOOK;
    bool several = q->op == REMOVE_BATCH;
    Source *staged = NULL;
    if (!clone_sources(w->sources, &staged, old, book)) return false;
    for (Source **slot = &staged; several && *slot;) {
        Source *s = *slot;
        if (!find_source(q->batch, s->alias)) { slot = &s->next; continue; }
        *slot = s->next;
        s->next = NULL;
        free_sources(s);
    }
    Source **added = &staged;
    while (*added) added = &(*added)->next;
    bool ok = q->op == REGISTER_BATCH ? stage_batch(q, &staged) :
              !path || stage_file(q, &staged, path, id, q->alias, q->sheet, book ? old : NULL);
    if (!ok || (!old && !*added && !several)) {
        free_sources(staged);
        return ok;
    }
    bool has_sheets = false;
    for (Source *s = *added; s && !has_sheets; s = s->next) has_sheets = is_workbook(s->path);
    if (has_sheets && !(apply_grants(q, staged) && check_sheets(q, added))) {
        apply_grants(q, w->sources);
        free_sources(staged);
        return false;
    }
    ok = execute(q, "BEGIN TRANSACTION", NULL);
    for (Source *s = w->sources; (old || several) && ok && s; s = s->next)
        if (several ? find_source(q->batch, s->alias) != NULL : replaced(s, old, book)) ok = drop_source(q, s);
    if (ok && !has_sheets) ok = apply_grants(q, staged);
    for (Source *s = *added; ok && s; s = s->next) ok = install_source(q, s);
    // Stage the explorer's snapshot too. An interruption or failure while
    // collecting metadata must not leave a committed source absent from UI.
    Metadata next = {0};
    if (ok) ok = load_metadata(q, &next, staged, w->revision + 1);
    if (ok) ok = execute(q, "COMMIT", NULL);
    if (!ok) {
        rollback(q);
        apply_grants(q, w->sources);
        settle_detach(q, false);
        free_metadata(&next);
        free_sources(staged);
        return false;
    }
    free_metadata(&q->catalog);
    q->catalog = next;
    pthread_mutex_lock(&w->registry);
    free_sources(w->sources);
    w->sources = staged;
    pthread_mutex_unlock(&w->registry);
    w->revision++;
    // Live results read the files too. Their counts and row numbers are old.
    atomic_fetch_add(&w->writes, 1);
    if (bound) *bound = *added;
    return settle_detach(q, true);
}

static bool resolve_source(Query *q, Source **bound) {
    Workspace *w = q->workspace;
    PondFileId id = {0};
    if (q->op == REGISTER_BATCH || q->op == REMOVE_BATCH) return change_source(q, NULL, id, NULL, NULL);
    Source *old = *q->old_alias ? find_source(w->sources, q->old_alias) : NULL;
    if (*q->old_alias && !old)
        return fail(q, "That source is no longer registered.");
    if (q->op == REMOVE || q->op == REMOVE_WORKBOOK) {
        if (q->op == REMOVE_WORKBOOK && !is_workbook(old->path))
            return fail(q, "Choose an Excel workbook to remove all sheets.");
        return change_source(q, NULL, id, old, NULL);
    }
    if (q->op == RUN && !strncmp(q->path, "alias:", 6)) {
        *bound = find_source(w->sources, q->path + 6);
        return *bound || fail(q, "This source is unavailable. Reconnect it in the explorer.");
    }
    char *path = source_path(q, q->op == WORKBOOK && !*q->path ? old->path : q->path, &id);
    if (!path) return false;
    if (q->op == WORKBOOK && ((old && !is_workbook(old->path)) || !is_workbook(path))) {
        free(path);
        return fail(q, "Choose an Excel workbook to refresh all sheets.");
    }
    if (!old && q->op == WORKBOOK) old = registered_source(w->sources, path, "", "");
    else if (!old) *bound = registered_source(w->sources, path, q->alias, q->sheet);
    bool ok = *bound || change_source(q, path, id, old, bound);
    free(path);
    return ok;
}

static bool unbind_source(Query *q) {
    if (q->binding && !execute(q, "DROP VIEW IF EXISTS temp.main.data", NULL)) return false;
    free(q->binding);
    q->binding = NULL;
    q->binding_generation = 0;
    release(&q->schema);
    return true;
}

static bool bind_source(Query *q, Source *s) {
    if (!unbind_source(q)) return false;
    q->binding = strdup(s->alias);
    q->binding_generation = s->generation;
    if (!q->binding) return false;
    if (!*s->qualified) return true;
    return query(q, NULL, "CREATE OR REPLACE TEMP VIEW data AS SELECT * FROM %s", s->qualified) &&
           execute(q, "DESCRIBE SELECT * FROM temp.main.data", &q->schema);
}
