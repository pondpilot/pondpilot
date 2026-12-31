#pragma once

static void free_labels(Query *q) {
    for (uint64_t i = 0; i < q->width; i++) {
        free(q->names[i]);
        free(q->types[i]);
    }
    free(q->names);
    free(q->types);
    q->names = NULL;
    q->types = NULL;
    q->width = 0;
}

static bool allocate_labels(Query *q, uint64_t count) {
    free_labels(q);
    q->names = calloc(count, sizeof(char *));
    q->types = calloc(count, sizeof(char *));
    if (!q->names || !q->types) return fail(q, "Could not allocate result schema.");
    q->width = count;
    return true;
}

static bool make_live(Query *q, const PondLive *live) {
    char ignored[sizeof(q->error)];
    memcpy(ignored, q->error, sizeof(ignored));
    if (query(q, NULL, "CREATE OR REPLACE TEMP VIEW pond_live AS %s", live->view) &&
        (!live->source || query(q, NULL, "CREATE OR REPLACE TEMP VIEW pond_source AS %s", live->source)) &&
        execute(q, live->source ? "CREATE TEMP VIEW pond_result AS SELECT * EXCLUDE (pond_rowid) FROM temp.main.pond_live"
                               : "CREATE TEMP VIEW pond_result AS SELECT * FROM temp.main.pond_live", NULL)) {
        q->live = true;
        q->keyed = live->source != NULL;
        q->selective = live->selective;
        q->filtered = live->filtered;
        q->reordered = live->sorted;
        q->writes = atomic_load(&q->workspace->writes);
        return true;
    }
    if (!interrupted(q)) memcpy(q->error, ignored, sizeof(ignored));
    return false;
}

#define POND_KEYED_FROM 100000

// Stream the final read once. Only its connection can see its typed snapshot.
// The UI may read an independent bounded preview during collection.
static bool capture(Query *q, const char *sql) {
    if (atomic_load(&q->cancelled)) return false;
    uint64_t limit = !q->offset && !*q->filter && !q->sort && (!q->order || !*q->order) ? q->limit : 0;
    PondLive live = {0};
    if (!pond_capture(q->conn, sql, q->partial, limit, &live, q->error, sizeof(q->error))) return false;
    if (live.view) {
        bool ok = make_live(q, &live);
        free(live.view);
        free(live.source);
        // Copying every row is slower, and always possible.
        if (!ok && (interrupted(q) ||
                    !pond_capture(q->conn, sql, q->partial, 0, NULL, q->error, sizeof(q->error)))) return false;
    }
    if (!allocate_labels(q, pond_partial_count(q->partial, 1))) return false;
    for (uint64_t i = 0; i < q->width; ++i) {
        size_t length;
        const char *name = pond_partial_value(q->partial, 1, 0, i, &length);
        if (!name || !(q->names[i] = strdup(name))) return fail(q, "Could not allocate column headings.");
    }
    if (q->live) return true;
    q->rows = pond_partial_count(q->partial, 14);
    if (!*q->filter) {
        q->total = q->rows;
        q->counted = true;
    }
    // The stored rows have numbers too, unless a column has taken the name.
    q->numbered = true;
    for (uint64_t i = 0; i < q->width; i++)
        if (!strcasecmp(q->names[i], "rowid") || !strcasecmp(q->names[i], "pond_rowid") ||
            !strcasecmp(q->names[i], "pond_number")) q->numbered = false;
    // Number the rows of a sort or a search once if finding them takes a while.
    q->keyed = q->numbered && q->rows >= POND_KEYED_FROM;
    return execute(q, "CREATE TEMP VIEW pond_result AS SELECT * FROM system.main.pond_snapshot()", NULL) &&
        (!q->keyed || (execute(q, "CREATE OR REPLACE TEMP VIEW pond_live AS "
                                  "SELECT *, rowid AS pond_rowid FROM system.main.pond_snapshot()", NULL) &&
                       execute(q, "CREATE OR REPLACE TEMP VIEW pond_source AS SELECT * FROM temp.main.pond_live", NULL)));
}

static bool result_schema(Query *q) {
    Rows schema = {0};
    bool ok = execute(q, "DESCRIBE SELECT * FROM temp.main.pond_result", &schema);
    if (ok && q->width != schema.rows) ok = allocate_labels(q, schema.rows);
    for (uint64_t i = 0; ok && i < schema.rows; i++) {
        if (!q->names[i]) q->names[i] = cell_string(&schema, i, 0);
        q->types[i] = cell_string(&schema, i, 1);
        ok = q->names[i] && q->types[i];
    }
    release(&schema);
    q->has_result = ok;
    return ok;
}

static bool restore_session(Query *q) {
    if (!q->restore_db) return true;
    const char *catalog = *q->restore_db ? q->restore_db : "pondpilot";
    const char *schema = *q->restore_schema ? q->restore_schema : "main";
    char *db = identifier(catalog), *ns = identifier(schema);
    bool ok = db && ns && query(q, NULL, "USE %s.%s", db, ns);
    free(db);
    free(ns);
    const char *path = q->restore_path;
    if (!*path && !strcasecmp(catalog, "pondpilot") && !strcasecmp(schema, "main")) path = "pondpilot.main,memory.main";
    if (ok && *path) {
        char *value = literal(path);
        ok = value && query(q, NULL, "SET search_path=%s", value);
        free(value);
    }
    free(q->restore_db); q->restore_db = NULL;
    free(q->restore_schema); q->restore_schema = NULL;
    free(q->restore_path); q->restore_path = NULL;
    return ok;
}

static void read_session(Query *q) {
    char error[sizeof(q->error)];
    memcpy(error, q->error, sizeof(error));
    Rows session = {0};
    if (execute(q, "SELECT current_database(), current_schema(), current_setting('search_path')", &session)) {
        pond_search_catalogs(q->conn, true);
        release(&q->session);
        q->session = session;
    } else release(&session);
    memcpy(q->error, error, sizeof(q->error));
}

static bool check_statement(Query *q, const PondStatement *s, Source *sources) {
    if (!s->text || s->kind == POND_INVALID)
        return fail(q, "This statement is not permitted in a workspace script.");
    const char *targets[] = {s->name, s->rename_to};
    for (size_t i = 0; i < 2; i++) {
        if (!targets[i] || !*targets[i]) continue;
        if (reserved(targets[i]) || find_source(sources, targets[i]))
            return fail(q, "Managed sources and result objects are protected. Use the explorer to change them.");
    }
    if (s->kind == POND_ATTACH && (!s->name || !*s->name))
        return fail(q, "Choose an alias for the database attachment.");
    if (s->kind == POND_ATTACH && strcmp(s->path, ":memory:") && !reviewed_file(q, s))
        return fail(q, "Review a named, read-only local DuckDB attachment before running this script.");
    if (s->kind == POND_DETACH && (!s->name || !*s->name))
        return fail(q, "Choose a database attached by a script.");
    return true;
}

// Intermediate reads have to run to completion, including deferred errors
// and side effects such as nextval(). Retain only the final result.
static bool drain_read(Query *q, const char *sql) {
    if (atomic_load(&q->cancelled)) return false;
    duckdb_result result = {0};
    bool ok = pond_stream(q->conn, sql, &result);
    duckdb_data_chunk data;
    while (ok && (data = duckdb_fetch_chunk(result))) {
        duckdb_destroy_data_chunk(&data);
        ok = !atomic_load(&q->cancelled);
    }
    const char *error = duckdb_result_error(&result);
    if (!ok || error) ok = fail(q, error);
    duckdb_destroy_result(&result);
    return ok;
}

static bool run_statement(Query *q, const PondStatement *s, bool last) {
    if (s->kind == POND_DETACH) return detach_script(q, s->name);
    if (s->kind == POND_ATTACH) return attach_script(q, s);
    if (s->kind == POND_SELECT || s->kind == POND_DISPLAY) {
        return last ? capture(q, s->text) : drain_read(q, s->text);
    } else if (!execute(q, s->text, NULL)) return false;
    return true;
}

static bool run_ddl(Query *q, const PondStatement *statement) {
    // A source may have been registered while an earlier statement in this
    // script was running. Recheck the live registry under the mutation lock.
    Workspace *w = q->workspace;
    if (!q->detach && !q->changing_attachments && !lock_for_query(q, &w->mutation)) return false;
    bool ok = check_statement(q, statement, w->sources) && run_statement(q, statement, false);
    // Reserve the aliases and file identities until attachment changes settle.
    if (!q->detach && !q->changing_attachments) pthread_mutex_unlock(&w->mutation);
    return ok;
}

// Counts as a write both when it begins and when it ends. In between, a table
// can have either set of row numbers.
static void note_checkpoint(Workspace *w, bool begin) {
    if (begin) atomic_fetch_add(&w->checkpointing, 1);
    atomic_fetch_add(&w->checkpoints, 1);
    atomic_fetch_add(&w->writes, 1);
    if (!begin) atomic_fetch_sub(&w->checkpointing, 1);
}

static bool finish_transaction(Query *q, bool ok, bool catalog_change) {
    if (ok) ok = execute(q, "COMMIT", NULL);
    bool committed = ok;
    if (!ok) rollback(q);
    else {
        q->committed = true;
        atomic_fetch_add(&q->workspace->writes, 1);
    }
    if (q->detach || q->changing_attachments) {
        if (q->detach && !settle_detach(q, committed)) ok = false;
        if (q->changing_attachments) settle_attachments(q, committed, ok);
        pthread_mutex_unlock(&q->workspace->mutation);
    }
    // USE can commit a prefix of a script. A later cancellation must not
    // suppress the revision seen by other tabs or defer it until script end.
    if (committed && catalog_change) q->workspace->revision++;
    return ok;
}

static void annotate(Query *q, idx_t n, PondLocation location) {
    // Keep the source range independent of DuckDB's human-readable error.
    while (location.end > location.start && isspace((unsigned char)q->sql[location.end - 1])) location.end--;
    if (location.end > location.start && q->sql[location.end - 1] == ';') location.end--;
    while (location.end > location.start && isspace((unsigned char)q->sql[location.end - 1])) location.end--;
    q->failure = location;
    char message[sizeof(q->error)];
    memcpy(message, q->error, sizeof(message));
    snprintf(q->error, sizeof(q->error), "Line %zu, statement %llu\n%.4000s", location.line, (unsigned long long)n + 1, message);
}

static bool script(Query *q) {
    duckdb_extracted_statements extracted = q->review.statements;
    q->review.statements = NULL;
    idx_t count = extracted ? q->review.count : duckdb_extract_statements(q->conn, q->sql, &extracted);
    if (!count) {
        const char *why = duckdb_extract_statements_error(extracted);
        fail(q, why && *why ? why : "Enter a SQL statement.");
        uint64_t number;
        PondLocation location;
        if (why && !atomic_load(&q->cancelled) && pond_parse_error_location(q->conn, q->sql, &number, &location))
            annotate(q, number, location);
        duckdb_destroy_extracted(&extracted);
        return false;
    }
    // A batch may have uncommitted writes or attachment locks. Always
    // finish it independently of any interactive first-page handoff.
    if (count > 1) pond_preview_resume(q->partial, false);
    PondStatement *statements = calloc(count, sizeof(*statements));
    bool ok = statements != NULL;
    bool changed = false, transaction = false, staged = false;
    bool transactional = false, checkpoint = false;
    const char *cursor = q->sql;
    size_t line = 1;
    for (idx_t i = 0; ok && i < count; i++) {
        statements[i] = pond_statement(extracted, i);
        const PondStatement *s = &statements[i];
        const char *start = s->text ? strstr(cursor, s->text) : NULL;
        if (start) {
            const char *token = start + s->first_token;
            statements[i].location.start = (size_t)(token - q->sql);
            statements[i].location.end = (size_t)(start - q->sql) + strlen(s->text);
            while (cursor < token) if (*cursor++ == '\n') line++;
        }
        statements[i].location.line = line;
        ok = check_statement(q, s, q->catalog.sources);
        transactional |= s->kind == POND_DDL || s->kind == POND_WRITE || s->kind == POND_ATTACH || s->kind == POND_DETACH;
        checkpoint |= s->kind == POND_CHECKPOINT;
        if (ok && checkpoint && transactional) ok = fail(q, "Run CHECKPOINT separately from statements that need a transaction.");
        if (!ok) annotate(q, i, s->location);
        if (start) {
            const char *end = q->sql + s->location.end;
            while (cursor < end) if (*cursor++ == '\n') line++;
        }
    }
    for (idx_t i = 0; ok && i < count; i++) {
        const PondStatement *s = &statements[i];
        bool ddl = s->kind == POND_DDL || s->kind == POND_ATTACH || s->kind == POND_DETACH;
        bool catalog_change = ddl || s->kind == POND_COMMENT;
        if (s->kind == POND_USE && transaction) {
            ok = finish_transaction(q, true, staged);
            transaction = staged = false;
        } else if (!transaction && (count > 1 || s->kind == POND_DETACH || s->kind == POND_ATTACH) &&
                   (ddl || s->kind == POND_WRITE)) {
            transaction = ok = execute(q, "BEGIN TRANSACTION", NULL);
        }
        bool last = i + 1 == count;
        bool renumbers = ok && (s->kind == POND_CHECKPOINT || s->kind == POND_UTILITY);
        if (renumbers) note_checkpoint(q->workspace, true);
        if (ok) ok = catalog_change ? run_ddl(q, s) : run_statement(q, s, last);
        if (renumbers) note_checkpoint(q->workspace, false);
        // A presence bit lets a reopened tab explain a fresh session without
        // persisting any temporary object names, values or replayable SQL.
        if (ok && s->session_local) q->used_session_state = true;
        if (ok && !transaction && (catalog_change || s->kind == POND_WRITE)) {
            q->committed = true;
            atomic_fetch_add(&q->workspace->writes, 1);
        }
        if (ok && catalog_change) {
            changed = true;
            if (transaction) staged = true;
            else q->workspace->revision++;
        }
        if (ok && last && s->kind != POND_SELECT && s->kind != POND_DISPLAY)
            ok = execute(q, "CREATE TEMP VIEW pond_result AS SELECT 'All statements executed successfully' AS Result", NULL);
        if (!ok) annotate(q, i, s->location);
    }
    if (transaction) ok = finish_transaction(q, ok, staged);
    free(statements);
    duckdb_destroy_extracted(&extracted);
    if (ok && changed) {
        if (!lock_catalog(q, false)) return false;
        ok = metadata(q);
        pthread_rwlock_unlock(&q->workspace->catalog);
    }
    return ok;
}

static bool drop_index(Query *q) {
    free(q->indexed);
    q->indexed = NULL;
    return execute(q, "DROP TABLE IF EXISTS temp.main.pond_rows", NULL);
}

static bool materialize(Query *q) {
    // Look before the previous result goes away. It stays if this one fails.
    if (q->following) {
        if (!restore_session(q)) return false;
        if (!pond_statement_reads(q->conn, q->sql)) return fail(q, POND_NOT_FOLLOWED);
        if (!pond_statement_follows(q->conn, q->sql, q->error, sizeof(q->error))) return false;
    }
    q->untouched = false;
    if (q->checking && !restore_session(q)) return false;
    for (struct Check *check = q->checking; check; check = check->next) {
        char why[sizeof(q->error)];
        if (atomic_load(&q->cancelled)) return fail(q, "Query cancelled.");
        if (!pond_statement_plans(q->conn, check->sql, why, sizeof(why))) {
            if (atomic_load(&q->cancelled)) return fail(q, "Query cancelled.");
            snprintf(q->error, sizeof(q->error), "%s%.*s", check->label, (int)(sizeof(q->error) / 2), why);
            return false;
        }
    }
    if (q->must_read && (!restore_session(q) || !pond_statement_harmless(q->conn, q->sql, q->error, sizeof(q->error)))) return false;
    free_labels(q);
    q->has_result = false;
    q->counted = false;
    q->total = 0;
    release(&q->page);
    free(q->views);
    q->views = NULL;
    if (!execute(q, "DROP VIEW IF EXISTS temp.main.pond_visible", NULL) ||
        !execute(q, "DROP VIEW IF EXISTS temp.main.pond_set", NULL) ||
        !execute(q, "DROP VIEW IF EXISTS temp.main.pond_numbered", NULL) ||
        !execute(q, "DROP VIEW IF EXISTS temp.main.pond_ranked", NULL) ||
        !execute(q, "DROP VIEW IF EXISTS temp.main.pond_result", NULL) ||
        !execute(q, "DROP VIEW IF EXISTS temp.main.pond_live", NULL) ||
        !execute(q, "DROP VIEW IF EXISTS temp.main.pond_source", NULL) || !drop_index(q)) return false;
    q->live = q->keyed = q->selective = q->filtered = q->reordered = q->numbered = false;
    pond_forget_snapshot(q->conn);
    q->preview = !*q->sql;
    if (!restore_session(q)) return false;
    if (!pond_track_result(q->conn, true)) return fail(q, "Could not initialize file tracking for this result.");
    if (q->preview) {
        if (!q->schema.rows) return fail(q, "This database has no tables or views to preview.");
        // Keep the rows of a small file, or of one that can only be read from
        // the start. Every page, sort and total would read it all again.
        if (!capture(q, "SELECT * FROM temp.main.data")) return false;
    } else if (!script(q)) return false;
    return result_schema(q);
}

static char *order_sql(Query *q) {
    if (!q->order || !*q->order) {
        if (!q->sort) return strdup("");
        if (q->sort > q->width) return NULL;
        return format(" ORDER BY %llu %s", (unsigned long long)q->sort, q->descending ? "DESC" : "ASC");
    }
    const char *p = q->order;
    char *sql = strdup(" ORDER BY ");
    while (sql && *p) {
        if (*p != '-' && !isdigit((unsigned char)*p)) { free(sql); return NULL; }
        char *end;
        errno = 0;
        long long pos = strtoll(p, &end, 10);
        if (errno || pos == LLONG_MIN || !pos || (uint64_t)llabs(pos) > q->width ||
            (*end && (*end != ',' || !end[1]))) { free(sql); return NULL; }
        char *next = format("%s%lld %s%s", sql, llabs(pos), pos < 0 ? "DESC" : "ASC", *end ? "," : "");
        free(sql);
        sql = next;
        p = *end ? end + 1 : end;
    }
    return sql;
}

bool pond_nested_type(const char *type) {
    size_t n = strlen(type);
    return (n && type[n-1] == ']') || !strncmp(type, "STRUCT(", 7) ||
           !strncmp(type, "MAP(", 4) || !strncmp(type, "UNION(", 6);
}

// Whether the row numbers read since the last look at "writes" are still those
// of the table. A stored result keeps its own.
static bool can_index(Query *q) {
    Workspace *w = q->workspace;
    return !q->live || (!atomic_load(&w->checkpointing) && q->writes == atomic_load(&w->writes));
}

// Whether pond_rows still lists the rows of the grid, in its order.
static bool has_index(Query *q) {
    return q->indexed && q->counted && can_index(q);
}

// Which stored rows are on this page, as a list for pond_snapshot_rows.
static char *page_rows(Query *q) {
    uint64_t end = q->offset + q->limit;
    if (!q->indexed)
        return format("range(%llu::BIGINT, %llu::BIGINT)", (unsigned long long)q->offset,
                      (unsigned long long)(end < q->rows ? end : q->rows));
    Rows list = {0};
    char *text = NULL;
    if (query(q, &list, "SELECT list(id ORDER BY rowid)::VARCHAR FROM temp.main.pond_rows WHERE rowid >= %llu AND rowid < %llu",
              (unsigned long long)q->offset, (unsigned long long)end)) text = cell_string(&list, 0, 0);
    release(&list);
    char *rows = format("%s::BIGINT[]", text ? text : "NULL");
    free(text);
    return rows;
}

// Keep the original DuckDB text for the inspector. Serialize nested values
// from the typed snapshot, where string quoting and nested NULLs are unambiguous.
static bool page_cells(Query *q) {
    size_t nested = 0;
    for (idx_t i = 0; i < q->width; ++i) nested += pond_nested_type(q->types[i]);
    idx_t *display = NULL;
    char *extra = NULL;
    if (nested) {
        display = calloc(q->width, sizeof(*display));
        extra = calloc(nested, POND_CELL_SQL_BYTES);
        if (!display || !extra) {
            free(display);
            free(extra);
            return fail(q, "Out of memory preparing grid values.");
        }
        idx_t next = q->width;
        size_t at = 0;
        for (idx_t i = 0; i < q->width; ++i) {
            display[i] = i;
            if (!pond_nested_type(q->types[i])) continue;
            display[i] = next++;
            int len = snprintf(extra + at, POND_CELL_SQL_BYTES, "," POND_JSON_CELL, (unsigned long long)i + 1);
            if (len < 0 || len >= POND_CELL_SQL_BYTES) {
                free(display);
                free(extra);
                return fail(q, "Invalid nested grid column.");
            }
            at += (size_t)len;
        }
    }
    char *rows = NULL;
    const bool indexed = has_index(q);
    bool ok = !q->numbered || (!indexed && (*q->filter || q->sorted)) || (rows = page_rows(q)) != NULL;
    if (!ok) { free(extra); free(display); return fail(q, "Could not find the rows of this page."); }
    ok = rows ? query(q, &q->page, "SELECT COLUMNS(*)::VARCHAR%s FROM system.main.pond_snapshot_rows(%s)", extra ? extra : "", rows) :
        indexed ?
        query(q, &q->page, "SELECT COLUMNS(*)::VARCHAR%s FROM (SELECT s.* EXCLUDE (pond_rowid) FROM temp.main.pond_source s "
              "JOIN (SELECT id, rowid AS n FROM temp.main.pond_rows WHERE rowid >= %llu AND rowid < %llu) r "
              "ON s.pond_rowid = r.id ORDER BY r.n)", extra ? extra : "", (unsigned long long)q->offset,
              (unsigned long long)(q->offset + q->limit)) :
        query(q, &q->page, "SELECT COLUMNS(*)::VARCHAR%s FROM temp.main.pond_visible "
              "LIMIT %llu OFFSET %llu", extra ? extra : "", (unsigned long long)q->limit,
              (unsigned long long)q->offset);
    free(rows);
    free(extra);
    q->page.display = display;
    return ok;
}

// The first pages of a sorted or filtered table come straight from DuckDB. For
// a late one it would sort or search everything again, every time. Number the
// rows once instead. That also counts them.
#define POND_INDEX_FROM 10000

static bool use_index(Query *q, const char *match, const char *order) {
    Rows count = {0};
    bool ok = execute(q, "SELECT count(*) FROM temp.main.pond_rows", &count) && count.rows == 1;
    if (ok) {
        q->total = *(uint64_t *)duckdb_vector_get_data(duckdb_data_chunk_get_vector(count.chunks->data, 0));
        q->counted = true;
        free(q->indexed);
        q->indexed = format("%s%s", match, order);
        ok = q->indexed != NULL;
    }
    release(&count);
    return ok;
}

static bool build_index(Query *q, const char *match, const char *order) {
    // The order names columns by position, so it needs all of them in scope.
    return query(q, NULL, "CREATE OR REPLACE TEMP TABLE pond_rows AS SELECT pond_rowid AS id FROM "
                 "(SELECT * FROM temp.main.pond_live%s%s%s)", match, order, *order ? ", pond_rowid" : "") &&
           use_index(q, match, order);
}

// One pass over the table finds the first page, the count and the index.
static bool search_index(Query *q, const char *match) {
    char *sql = format("SELECT * FROM temp.main.pond_live%s", match);
    bool ok = sql && pond_collect_rows(q->conn, sql, q->partial, q->limit, q->error, sizeof(q->error)) &&
              execute(q, "CREATE OR REPLACE TEMP TABLE pond_rows AS SELECT id FROM system.main.pond_found()", NULL);
    free(sql);
    pond_forget_found(q->conn);
    return ok && use_index(q, match, "");
}

// Whether text of this type can contain every character of the search.
static bool can_contain(const char *type, const char *text) {
    static const struct { const char *type, *characters; } known[] = {
        {"TINYINT", "-0123456789"}, {"SMALLINT", "-0123456789"}, {"INTEGER", "-0123456789"}, {"BIGINT", "-0123456789"},
        {"HUGEINT", "-0123456789"}, {"UTINYINT", "0123456789"}, {"USMALLINT", "0123456789"},
        {"UINTEGER", "0123456789"}, {"UBIGINT", "0123456789"}, {"UHUGEINT", "0123456789"},
        {"FLOAT", "+-.0123456789aefinty"}, {"DOUBLE", "+-.0123456789aefinty"}, {"BOOLEAN", "aeflrstu"},
        {"UUID", "-0123456789abcdef"},
    };
    const char *characters = !strncmp(type, "DECIMAL(", 8) && !strchr(type, '[') ? "-.0123456789" : NULL;
    for (size_t i = 0; i < sizeof(known) / sizeof(*known); i++)
        if (!strcmp(type, known[i].type)) characters = known[i].characters;
    for (; characters && *text; text++)
        if (!strchr(characters, tolower((unsigned char)*text))) return false;
    return true;
}

// The filter searches all of a row as one text, with a space between columns.
// Without a space it can only match inside of one column. Then each is searched
// on its own, and those that can't match aren't read at all.
static char *match_sql(Query *q) {
    if (!*q->filter) return strdup("");
    char *text = literal(q->filter), *sql = NULL;
    if (text && strchr(q->filter, ' ')) {
        sql = format(" WHERE contains(lower(concat_ws(' ', *COLUMNS(*%s))), lower(%s))",
                     q->keyed ? " EXCLUDE (pond_rowid)" : "", text);
    } else if (text) {
        sql = strdup(" WHERE (false");
        for (uint64_t i = 0; sql && i < q->width; i++) {
            if (!can_contain(q->types[i], q->filter)) continue;
            char *next = format("%s OR contains(lower(#%llu::VARCHAR), lower(%s))", sql, (unsigned long long)i + 1, text);
            free(sql);
            sql = next;
        }
        char *closed = sql ? format("%s)", sql) : NULL;
        free(sql);
        sql = closed;
    }
    free(text);
    return sql;
}

#define POND_JOINED "FROM temp.main.pond_source s JOIN temp.main.pond_rows r ON s.pond_rowid = r.id"

// Totals, charts, copies and exports read the rows of the grid through these:
//   pond_visible   all of them, in order
//   pond_set       all of them, in any order
//   pond_ranked    all of them, with a number that rises in the same order
//   pond_numbered  with their place in the grid, while there is an index
static bool make_views(Query *q, const char *match, const char *order) {
    bool indexed = has_index(q);
    // Looking up most of a large table is slower than another search.
    bool joined = indexed && q->total <= 1000000;
    char *key = format("%d%d%s%s", indexed, joined, match, order);
    if (!key) return fail(q, "Could not prepare the rows of the result.");
    if (q->views && !strcmp(key, q->views)) { free(key); return true; }
    free(q->views);
    q->views = NULL;
    bool ok;
    if (joined) {
        ok = execute(q, "CREATE OR REPLACE TEMP VIEW pond_visible AS SELECT s.* EXCLUDE (pond_rowid) " POND_JOINED " ORDER BY r.rowid", NULL);
    } else if (q->keyed) {
        ok = query(q, NULL, "CREATE OR REPLACE TEMP VIEW pond_visible AS SELECT * EXCLUDE (pond_rowid) "
                   "FROM temp.main.pond_live%s%s%s", match, order, *order ? ", pond_rowid" : "");
    } else {
        // DuckDB can reorder equal keys between scans. Pin the final tie to
        // input order so paging, selection, and export all see the same rows.
        // Numbering a live result would read all of it for every page. Its
        // table already numbers the rows. Otherwise rows that tie on every
        // column look the same in any order.
        char *tie = strdup(!*order || q->live ? "" : q->numbered ? ", rowid" : ", row_number() OVER () ASC");
        for (uint64_t i = 1; tie && *order && q->live && i <= q->width; i++) {
            char *next = format("%s, %llu", tie, (unsigned long long)i);
            free(tie);
            tie = next;
        }
        ok = tie && query(q, NULL, "CREATE OR REPLACE TEMP VIEW pond_visible AS "
                        "SELECT * FROM %s%s%s%s", q->numbered ? "system.main.pond_snapshot()" : "temp.main.pond_result",
                        match, order, tie);
        free(tie);
    }
    if (ok && joined && *match)
        ok = execute(q, "CREATE OR REPLACE TEMP VIEW pond_set AS SELECT s.* EXCLUDE (pond_rowid) " POND_JOINED, NULL);
    else if (ok && q->keyed)
        // The query can have an ORDER BY of its own. The source has none, but
        // it also lacks the WHERE.
        ok = query(q, NULL, "CREATE OR REPLACE TEMP VIEW pond_set AS SELECT * EXCLUDE (pond_rowid) FROM temp.main.%s%s",
                   !*match && !q->filtered ? "pond_source" : "pond_live", match);
    else if (ok)
        ok = query(q, NULL, "CREATE OR REPLACE TEMP VIEW pond_set AS SELECT * FROM temp.main.pond_result%s", match);
    if (ok && joined)
        ok = execute(q, "CREATE OR REPLACE TEMP VIEW pond_ranked AS SELECT s.* EXCLUDE (pond_rowid), r.rowid AS pond_number " POND_JOINED, NULL);
    else if (ok && q->keyed && !*order && !q->reordered)
        ok = query(q, NULL, "CREATE OR REPLACE TEMP VIEW pond_ranked AS SELECT * EXCLUDE (pond_rowid), pond_rowid AS pond_number "
                   "FROM temp.main.pond_live%s", match);
    else if (ok)
        // Only one thread can count the rows.
        ok = execute(q, "CREATE OR REPLACE TEMP VIEW pond_ranked AS "
                        "SELECT *, row_number() OVER () AS pond_number FROM temp.main.pond_visible", NULL);
    // Without an index, the row numbers of an old one must not answer.
    if (ok && !indexed) ok = execute(q, "DROP VIEW IF EXISTS temp.main.pond_numbered", NULL);
    if (ok && indexed)
        ok = execute(q, "CREATE OR REPLACE TEMP VIEW pond_numbered AS "
                        "SELECT s.* EXCLUDE (pond_rowid), r.rowid AS pond_number " POND_JOINED, NULL);
    if (ok) q->views = key;
    else free(key);
    return ok;
}

// Another tab can have changed the table since the last page.
static bool refresh_views(Query *q) {
    char *match = match_sql(q), *order = order_sql(q);
    bool ok = match && order && make_views(q, match, order);
    free(match);
    free(order);
    return ok;
}

static bool fetch_page(Query *q, int attempt) {
    if (!q->has_result) return fail(q, "Run a query before requesting results.");
    char *match = match_sql(q);
    char *order = order_sql(q);
    q->sorted = order && *order;
    release(&q->page);
    bool ok = order && match;
    if (!ok) fail(q, "The sort column is unavailable.");
    if (q->live && q->writes != atomic_load(&q->workspace->writes)) {
        q->writes = atomic_load(&q->workspace->writes);
        q->counted = false;
        if (ok) ok = drop_index(q);
    }
    bool search = q->keyed && *q->filter;
    if (ok && q->indexed) {
        char *wanted = format("%s%s", match, order);
        if (!wanted || strcmp(wanted, q->indexed) || !q->counted) ok = drop_index(q);
        free(wanted);
    }
    // An index that is outdated before it was read would be so again. Then let
    // DuckDB sort or search for this page. It reads one state of the table.
    const bool index = can_index(q) && attempt < 3;
    if (ok && !index && q->indexed) ok = drop_index(q);
    if (ok && index && search && !q->indexed)
        // The preview can only show the first page, and only once.
        ok = *order || q->offset || pond_partial_count(q->partial, 1) ? build_index(q, match, order) : search_index(q, match);
    else if (ok && index && q->keyed && !q->indexed && q->offset >= POND_INDEX_FROM && (q->selective || *order))
        ok = build_index(q, match, order);
    if (ok) ok = make_views(q, match, order) && page_cells(q);
    if (ok && q->live && q->indexed && !can_index(q)) {
        // Another tab wrote to the table while this page was read.
        free(match);
        free(order);
        return fetch_page(q, attempt + 1);
    }
    // Show the page while DuckDB counts the rest of the rows.
    if (ok && ((q->op == RUN && (q->preview || q->live)) || !q->counted) && !q->offset && q->page.rows)
        atomic_store(&q->first_page, true);
    if (ok && !q->counted) {
        if (!q->offset && q->page.rows < q->limit) {
            q->total = q->page.rows;
        } else {
            Rows count = {0};
            // A search of a live table has already counted its rows.
            ok = query(q, &count, "SELECT count(*) FROM temp.main.pond_result%s", match);
            if (ok && count.rows == 1) {
                duckdb_vector v = duckdb_data_chunk_get_vector(count.chunks->data, 0);
                q->total = *(int64_t *)duckdb_vector_get_data(v);
            }
            release(&count);
        }
        q->counted = ok;
    }
    free(match);
    free(order);
    return ok;
}

static bool fetch(Query *q) { return fetch_page(q, 0); }

static bool inspect(Query *q) {
    duckdb_extracted_statements extracted = NULL;
    idx_t n = duckdb_extract_statements(q->conn, q->sql, &extracted);
    bool allowed = n == 1 && pond_statement(extracted, 0).kind == POND_SELECT;
    duckdb_destroy_extracted(&extracted);
    if (!allowed) return fail(q, "Analysis must be a single SELECT statement.");
    if (!refresh_views(q)) return false;
    const bool indexed = has_index(q);
    bool ok = query(q, NULL, "CREATE OR REPLACE TEMP VIEW pond_inspection AS %s", q->sql) &&
              execute(q, "SELECT COLUMNS(*)::VARCHAR FROM temp.main.pond_inspection", &q->inspection);
    if (ok && indexed && !has_index(q)) ok = fail(q, "The table changed. Try again.");
    // A pending cancellation is retried from the UI until we reserve cleanup.
    // It must never interrupt DROP and leave this connection's view behind.
    finish_work(q);
    if (!execute(q, "DROP VIEW IF EXISTS temp.main.pond_inspection", NULL) || atomic_load(&q->cancelled)) {
        release(&q->inspection);
        return false;
    }
    return ok;
}
