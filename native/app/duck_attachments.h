#pragma once

static void free_attachments(Attachment *list) {
    while (list) {
        Attachment *next = list->next;
        free(list->alias);
        free(list->path);
        free(list->oid);
        free(list);
        list = next;
    }
}

void pond_clear_attachments(uint64_t id) {
    Query *q = (Query *)(uintptr_t)id;
    if (!q || q->running) return;
    free_attachments(q->review.files);
    free(q->review.sql);
    duckdb_destroy_extracted(&q->review.statements);
    q->review = (AttachmentReview){0};
}

int64_t pond_review_attachments(uint64_t id, const char *sql) {
    Query *q = (Query *)(uintptr_t)id;
    if (!q || q->running) return -1;
    pond_clear_attachments(id);
    if (!sql) return -1;
    // This is a fast negative check only. The AST is mandatory for both
    // review and execution, and the worker always rejects unapproved paths.
    const char *p = sql;
    while (*p && ((*p != 'a' && *p != 'A') || strncasecmp(p, "attach", 6))) p++;
    if (!*p) return 0;
    AttachmentReview *r = &q->review;
    r->sql = strdup(sql);
    if (!r->sql) return -1;
    r->count = duckdb_extract_statements(q->conn, sql, &r->statements);
    int64_t requests = 0;
    Attachment **tail = &r->files;
    for (idx_t i = 0; i < r->count; ++i) {
        PondStatement s = pond_statement(r->statements, i);
        if (s.kind != POND_ATTACH || !strcmp(s.path, ":memory:")) continue;
        if (!s.name || !*s.name || reserved(s.name)) continue;
        char *path = pond_attachment_path(s.path);
        if (!path) continue;
        Attachment *file = calloc(1, sizeof(*file));
        if (!file || !(file->alias = strdup(s.name))) {
            free(file);
            free(path);
            pond_clear_attachments(id);
            fail(q, "Could not prepare attachment review.");
            return -1;
        }
        file->path = path;
        *tail = file;
        tail = &file->next;
        requests++;
    }
    return requests;
}

bool pond_approve_attachments(uint64_t id) {
    Query *q = (Query *)(uintptr_t)id;
    if (!q || q->running || !q->review.files || q->review.approved) return false;
    q->error[0] = 0;
    for (Attachment *a = q->review.files; a; a = a->next) {
        char *path = source_path(q, a->path, &a->id);
        if (!path || !source_wal(q, path, &a->wal)) {
            free(path);
            pond_clear_attachments(id);
            return false;
        }
        free(a->path);
        a->path = path;
    }
    q->review.approved = true;
    return true;
}

static Attachment **reviewed_file(Query *q, const PondStatement *s) {
    if (!q->review.approved) return NULL;
    for (Attachment **slot = &q->review.files; *slot; slot = &(*slot)->next) {
        Attachment *a = *slot;
        if (!strcmp(a->alias, s->name) && pond_same_path(s->path, a->path)) return slot;
    }
    return NULL;
}

// Keep the catalog OID so a later attachment reusing a name cannot acquire
// the previous catalog's DETACH permission. Connectors can also own memory
// catalogs, so the storage type alone does not authorize DETACH.
static char *attachment_oid(Query *q, const Attachment *a) {
    char *label = literal(a->alias);
    Rows rows = {0};
    bool ok = label && query(q, &rows, "SELECT database_oid::VARCHAR FROM system.main.duckdb_databases() "
        "WHERE database_name=%s AND type='duckdb' AND NOT internal AND %s", label,
        a->path ? "path IS NOT NULL AND readonly" : "path IS NULL");
    char *oid = ok && rows.rows == 1 ? cell_string(&rows, 0, 0) : NULL;
    free(label);
    release(&rows);
    return oid;
}

// The caller owns mutation until the transaction settles. Serialize the
// short-lived filesystem permission with all other changes to DuckDB grants.
static bool open_attachment(Query *q, const Attachment *a) {
    Workspace *w = q->workspace;
    PondFileId current = {0}, wal = {0};
    char *path = source_path(q, a->path, &current);
    bool ok = path && source_wal(q, path, &wal);
    if (ok && (!same_identity(a->id, current) || wal.present != a->wal.present ||
               (wal.present && !same_identity(a->wal, wal))))
        ok = fail(q, "The database changed after approval. Review it again.");
    if (ok && protected_target(w, path, current))
        ok = fail(q, "This file belongs to the workspace or another open source.");
    free(path);
    if (ok && pond_sqlite_file(a->path)) ok = open_sqlite(q);
    if (!ok || atomic_load(&q->cancelled)) return false;
    char *file = literal(a->path), *name = identifier(a->alias);
    char *sql = file && name ? format("ATTACH %s AS %s (READ_ONLY)", file, name) : NULL;
    duckdb_result result = {0};
    ok = sql && pond_attach_file(q->conn, sql, a->path, a->id, a->wal, &result);
    if (!ok) fail(q, duckdb_result_error(&result));
    duckdb_destroy_result(&result);
    free(sql);
    free(file);
    free(name);
    return ok;
}

static bool attach_script(Query *q, const PondStatement *s) {
    Workspace *w = q->workspace;
    if (!lock_catalog(q, true)) return false;
    Attachment *memory = NULL;
    Attachment **slot = NULL;
    bool ok = false;
    if (!strcmp(s->path, ":memory:")) {
        memory = calloc(1, sizeof(*memory));
        slot = &memory;
        char *name = identifier(s->name);
        ok = memory && name && (memory->alias = strdup(s->name)) &&
             query(q, NULL, "ATTACH ':memory:' AS %s", name);
        free(name);
    } else {
        slot = reviewed_file(q, s);
        ok = slot && open_attachment(q, *slot);
    }
    if (ok) {
        Attachment *a = *slot;
        a->oid = attachment_oid(q, a);
        if (!a->oid) ok = fail(q, "Cannot verify the attached database.");
        else {
            *slot = a->next;
            a->added = true;
            pthread_mutex_lock(&w->registry);
            a->next = w->attachments;
            w->attachments = a;
            pthread_mutex_unlock(&w->registry);
            q->changing_attachments = true;
        }
    }
    free_attachments(memory);
    pthread_rwlock_unlock(&w->catalog);
    return ok;
}

static bool detach_script(Query *q, const char *alias) {
    Attachment *file = q->workspace->attachments;
    while (file && (file->removed || strcasecmp(file->alias, alias))) file = file->next;
    char *oid = file ? attachment_oid(q, file) : NULL;
    bool allowed = file && oid && !strcmp(file->oid, oid);
    free(oid);
    if (!allowed) return fail(q, "Use the explorer to disconnect this catalog.");
    if (!stage_detach(q, file->alias, NULL)) return false;
    file->removed = true;
    q->changing_attachments = true;
    return true;
}

// Both old and new files remain protected from export through COMMIT or
// ROLLBACK, including DETACH followed by ATTACH under the original alias.
static void settle_attachments(Query *q, bool committed, bool settled) {
    Workspace *w = q->workspace;
    write_catalog(w);
    pthread_mutex_lock(&w->registry);
    for (Attachment **slot = &w->attachments; *slot;) {
        Attachment *a = *slot;
        // Keep protecting the file if DETACH cleanup needs a restart.
        if (committed ? a->removed && settled : a->added) {
            *slot = a->next;
            a->next = NULL;
            free_attachments(a);
        } else {
            a->added = a->removed = false;
            slot = &a->next;
        }
    }
    pthread_mutex_unlock(&w->registry);
    q->changing_attachments = false;
    pthread_rwlock_unlock(&w->catalog);
}
