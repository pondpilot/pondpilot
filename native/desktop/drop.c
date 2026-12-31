#define _POSIX_C_SOURCE 200809L
#include "desktop.h"
#include <glib.h>
#include <limits.h>
#include <string.h>

// The app polls one process-wide queue. Retain the owner so an adopted or
// closed window cannot pass an old drop to its successor.
#define MAX_PATHS 1024u
typedef struct {
    const PondDrop *owner;
    char *path;
} DroppedPath;
static GQueue paths = G_QUEUE_INIT;
G_LOCK_DEFINE_STATIC(paths);

bool pond_drop_append(PondDrop *drop, const void *bytes, size_t size) {
    if (!size) return true;
    if (!bytes || size > POND_DROP_MAX_BYTES - drop->len) return false;
    if (drop->len + size > drop->capacity) {
        size_t n = MAX(4096u, drop->capacity);
        while (n < drop->len + size) n *= 2;
        char *grown = g_try_realloc(drop->bytes, n + 1);
        if (!grown) return false;
        drop->bytes = grown;
        drop->capacity = n;
    }
    memcpy(drop->bytes + drop->len, bytes, size);
    drop->len += size;
    drop->bytes[drop->len] = 0;
    return true;
}

static char *local_path(const char *uri) {
    // URI fragments and queries are not filename bytes. An actual '#' or '?'
    // in a filename arrives percent-encoded. Never treat a remote host as local.
    if (g_ascii_strncasecmp(uri, "file:/", 6) || strpbrk(uri, "?#\r")) return NULL;
    char *host = NULL;
    char *path = g_filename_from_uri(uri, &host, NULL);
    if (path && ((host && *host && g_ascii_strcasecmp(host, "localhost"))
            || path[0] != '/' || strlen(path) >= PATH_MAX || !g_utf8_validate(path, -1, NULL))) {
        g_clear_pointer(&path, g_free);
    }
    g_free(host);
    return path;
}

static void free_path(void *item) {
    DroppedPath *entry = item;
    g_free(entry->path);
    g_free(entry);
}

bool pond_drop_accept(PondDrop *drop) {
    if (!drop->len || memchr(drop->bytes, 0, drop->len)) return false;
    GQueue incoming = G_QUEUE_INIT;
    char *line = drop->bytes;
    while (*line) {
        char *end = strchr(line, '\n');
        if (end) *end++ = 0;
        size_t n = strlen(line);
        if (n && line[n - 1] == '\r') line[n - 1] = 0;
        char *path = local_path(line);
        if (path) {
            DroppedPath *entry = g_new(DroppedPath, 1);
            *entry = (DroppedPath){drop, path};
            g_queue_push_tail(&incoming, entry);
            if (incoming.length > MAX_PATHS) break;
        }
        if (!end) break;
        line = end;
    }

    // Ignore non-file offers in mixed lists. Never silently truncate a batch.
    G_LOCK(paths);
    bool accepted = incoming.length && incoming.length <= MAX_PATHS - paths.length;
    if (accepted) {
        while (incoming.head) g_queue_push_tail_link(&paths, g_queue_pop_head_link(&incoming));
    }
    G_UNLOCK(paths);
    g_queue_clear_full(&incoming, free_path);
    return accepted;
}

void pond_drop_clear(PondDrop *drop) {
    g_free(drop->bytes);
    *drop = (PondDrop){0};
}

void pond_drop_forget(PondDrop *drop) {
    G_LOCK(paths);
    for (GList *it = paths.head, *next; it; it = next) {
        next = it->next;
        DroppedPath *entry = it->data;
        if (entry->owner == drop) {
            g_queue_delete_link(&paths, it);
            free_path(entry);
        }
    }
    G_UNLOCK(paths);
}

int64_t pond_desktop_drop(char *dst, size_t cap) {
    G_LOCK(paths);
    DroppedPath *entry = g_queue_peek_head(&paths);
    size_t n = entry ? strlen(entry->path) : 0;
    if (n && dst && cap >= n) {
        memcpy(dst, entry->path, n);
        if (cap > n) dst[n] = 0;
        free_path(g_queue_pop_head(&paths));
    }
    G_UNLOCK(paths);
    return (int64_t)n;
}
