// XDG FileChooser. All callbacks run on the UI thread through pond_desktop_poll.
// A request owns its bus connection, so losing the bus cannot terminate the app
// and abandoning this request cannot cancel another window's chooser.
#include "desktop.h"
#include <gio/gio.h>
#include <string.h>

#define PORTAL "org.freedesktop.portal.Desktop"
#define DESKTOP "/org/freedesktop/portal/desktop"
#define CHOOSER "org.freedesktop.portal.FileChooser"
#define REQUEST "org.freedesktop.portal.Request"

enum { PENDING = -3, FAILED = -2, UNAVAILABLE = -1, CANCELLED = 0 };
typedef struct {
    GDBusConnection *bus;
    GDBusProxy *chooser;
    GCancellable *stop;
    char parent[512];
    char *owner, *handle, *name;
    guint subscription;
    bool folder, scripts, multiple, save;
    gint64 deadline, status;
    GByteArray *paths;
} Picker;

static void picker_destroy(void *data) {
    Picker *p = data;
    if (p->subscription) g_dbus_connection_signal_unsubscribe(p->bus, p->subscription);
    g_clear_object(&p->chooser);
    g_clear_object(&p->bus);
    g_clear_object(&p->stop);
    g_clear_pointer(&p->paths, g_byte_array_unref);
    g_free(p->name);
    g_free(p->owner);
    g_free(p->handle);
}

// The Blood owner and each outstanding GIO call hold one reference. Signal
// subscription and unsubscription both happen on this same thread.
static void picker_release(Picker *p) { g_rc_box_release_full(p, picker_destroy); }
G_DEFINE_AUTOPTR_CLEANUP_FUNC(Picker, picker_release)

static GVariant *filters(bool scripts) {
    const char *data[] = {"csv", "tsv", "json", "parquet", "xlsx", "db", "duckdb",
                          "dta", "xpt", "sas7bdat", "sav", "zsav", "por", NULL};
    const char *sql[] = {"sql", "zip", NULL};
    GVariantBuilder list, patterns;
    g_variant_builder_init(&list, G_VARIANT_TYPE("a(sa(us))"));
    g_variant_builder_init(&patterns, G_VARIANT_TYPE("a(us)"));
    // Portal globs are case sensitive. Allow mixed-case extensions too.
    for (const char **ext = scripts ? sql : data; *ext; ++ext) {
        g_autoptr(GString) glob = g_string_new("*.");
        for (const char *c = *ext; *c; ++c) {
            if (g_ascii_isalpha(*c)) g_string_append_printf(glob, "[%c%c]", *c, g_ascii_toupper(*c));
            else g_string_append_c(glob, *c);
        }
        g_variant_builder_add(&patterns, "(us)", 0u, glob->str);
    }
    g_variant_builder_add(&list, "(sa(us))", scripts ? "SQL scripts and archives" : "Data files", &patterns);
    g_variant_builder_init(&patterns, G_VARIANT_TYPE("a(us)"));
    g_variant_builder_add(&patterns, "(us)", 0u, "*");
    g_variant_builder_add(&list, "(sa(us))", "All files", &patterns);
    return g_variant_builder_end(&list);
}

static GVariant *options(Picker *p, const char *token) {
    GVariantBuilder opts;
    g_variant_builder_init(&opts, G_VARIANT_TYPE_VARDICT);
    g_variant_builder_add(&opts, "{sv}", "handle_token", g_variant_new_string(token));
    if (p->save) {
        g_autofree char *base = g_path_get_basename(p->name);
        g_variant_builder_add(&opts, "{sv}", "current_name", g_variant_new_string(base));
        if (g_path_is_absolute(p->name)) {
            g_autofree char *folder = g_path_get_dirname(p->name);
            g_variant_builder_add(&opts, "{sv}", "current_folder", g_variant_new_bytestring(folder));
        }
    } else if (p->folder) {
        g_variant_builder_add(&opts, "{sv}", "directory", g_variant_new_boolean(true));
    } else {
        g_variant_builder_add(&opts, "{sv}", "multiple", g_variant_new_boolean(p->multiple));
        g_variant_builder_add(&opts, "{sv}", "filters", filters(p->scripts));
    }
    return g_variant_builder_end(&opts);
}

static void response(GDBusConnection *bus, const char *sender, const char *path,
                     const char *iface, const char *signal, GVariant *args, void *data) {
    (void)bus; (void)sender; (void)iface; (void)signal;
    Picker *p = data;
    if (p->status != PENDING || strcmp(path, p->handle)) return;
    p->status = FAILED;
    if (!g_variant_is_of_type(args, G_VARIANT_TYPE("(ua{sv})"))) return;
    guint code;
    g_autoptr(GVariant) results = NULL;
    g_variant_get(args, "(u@a{sv})", &code, &results);
    g_autoptr(GVariant) uris = g_variant_lookup_value(results, "uris", G_VARIANT_TYPE_STRING_ARRAY);
    // GTK reports Escape / window close as 2 with an explicit empty URI
    // array. A failed request (2 without that result) is still an error.
    if (code == 1 || (code == 2 && uris && !g_variant_n_children(uris))) {
        p->status = CANCELLED;
        return;
    }
    if (code != 0) return;
    if (!uris || !g_variant_n_children(uris) || (!p->multiple && g_variant_n_children(uris) != 1)) return;

    // No partial selections. In particular, never turn a remote file URI
    // into a local path or treat a newline in a filename as a separator.
    g_autoptr(GByteArray) paths = g_byte_array_new();
    GVariantIter iter;
    g_variant_iter_init(&iter, uris);
    const char *uri;
    while (g_variant_iter_next(&iter, "&s", &uri)) {
        g_autofree char *host = NULL;
        g_autofree char *file = g_filename_from_uri(uri, &host, NULL);
        if (!file || !g_path_is_absolute(file) || !g_utf8_validate(file, -1, NULL) ||
            (host && *host && g_ascii_strcasecmp(host, "localhost")) || strpbrk(uri, "?#")) return;
        if (paths->len) g_byte_array_append(paths, (const guint8 *)"", 1);
        g_byte_array_append(paths, (const guint8 *)file, strlen(file));
    }
    p->paths = g_steal_pointer(&paths);
    p->status = p->paths->len;
}

static void opened(GObject *bus, GAsyncResult *result, void *data) {
    g_autoptr(Picker) p = data;
    g_autoptr(GError) error = NULL;
    g_autoptr(GVariant) reply = g_dbus_connection_call_finish(G_DBUS_CONNECTION(bus), result, &error);
    if (p->status != PENDING) return;
    if (!reply) {
        p->status = g_error_matches(error, G_DBUS_ERROR, G_DBUS_ERROR_UNKNOWN_METHOD) ||
                    g_error_matches(error, G_DBUS_ERROR, G_DBUS_ERROR_UNKNOWN_INTERFACE) ||
                    g_error_matches(error, G_DBUS_ERROR, G_DBUS_ERROR_UNKNOWN_OBJECT) ? UNAVAILABLE : FAILED;
        return;
    }
    // Older portals can return a different handle. The subscription is
    // scoped to our dedicated connection and the unique portal owner.
    g_free(p->handle);
    g_variant_get(reply, "(o)", &p->handle);
    p->deadline = 0; // The user may take as long as needed.
}

static void chooser_ready(GObject *source, GAsyncResult *result, void *data) {
    (void)source;
    g_autoptr(Picker) p = data;
    p->chooser = g_dbus_proxy_new_finish(result, NULL);
    if (p->status != PENDING) return;
    if (!p->chooser || !(p->owner = g_dbus_proxy_get_name_owner(p->chooser))) {
        p->status = UNAVAILABLE;
        return;
    }
    if (p->folder) {
        g_autoptr(GVariant) version = g_dbus_proxy_get_cached_property(p->chooser, "version");
        if (!version || !g_variant_is_of_type(version, G_VARIANT_TYPE_UINT32) || g_variant_get_uint32(version) < 3) {
            p->status = UNAVAILABLE;
            return;
        }
    }
    // A response can arrive before the method reply. Subscribe first.
    g_autofree char *uuid = g_uuid_string_random();
    g_autofree char *token = g_strconcat("pond_", g_strdelimit(uuid, "-", '_'), NULL);
    g_autofree char *sender = g_strdup(g_dbus_connection_get_unique_name(p->bus) + 1);
    p->handle = g_strdup_printf(DESKTOP "/request/%s/%s", g_strdelimit(sender, ".", '_'), token);
    p->subscription = g_dbus_connection_signal_subscribe(p->bus, p->owner, REQUEST, "Response", NULL, NULL,
        G_DBUS_SIGNAL_FLAGS_NONE, response, p, NULL);
    const char *title = p->save ? "Save file" : p->folder ? "Add folder" :
                        p->scripts ? "Import queries" : p->multiple ? "Add data files" : "Relink file";
    g_dbus_connection_call(p->bus, p->owner, DESKTOP, CHOOSER, p->save ? "SaveFile" : "OpenFile",
        g_variant_new("(ss@a{sv})", p->parent, title, options(p, token)), G_VARIANT_TYPE("(o)"),
        G_DBUS_CALL_FLAGS_NONE, 5000, p->stop, opened, g_rc_box_acquire(p));
}

static void connected(GObject *source, GAsyncResult *result, void *data) {
    (void)source;
    g_autoptr(Picker) p = data;
    p->bus = g_dbus_connection_new_for_address_finish(result, NULL);
    if (p->status != PENDING) return;
    if (!p->bus) { p->status = UNAVAILABLE; return; }
    g_dbus_proxy_new(p->bus, G_DBUS_PROXY_FLAGS_DO_NOT_CONNECT_SIGNALS, NULL, PORTAL, DESKTOP, CHOOSER,
                     p->stop, chooser_ready, g_rc_box_acquire(p));
}

uint64_t pond_picker_open(uint64_t host, const char *kind, const char *name) {
    const char *address = g_getenv("DBUS_SESSION_BUS_ADDRESS");
    g_autofree char *fallback = NULL;
    if (!address || !*address) {
        // systemd user sessions may expose just the well-known runtime
        // socket. Never launch another bus or block waiting on a helper.
        const char *runtime = g_getenv("XDG_RUNTIME_DIR");
        if (!runtime || !g_path_is_absolute(runtime)) return 0;
        g_autofree char *path = g_build_filename(runtime, "bus", NULL);
        g_autofree char *escaped = g_dbus_address_escape_value(path);
        address = fallback = g_strconcat("unix:path=", escaped, NULL);
    }
    Picker *p = g_rc_box_new0(Picker);
    p->status = PENDING;
    p->stop = g_cancellable_new();
    p->deadline = g_get_monotonic_time() + 10 * G_TIME_SPAN_SECOND;
    p->save = !strcmp(kind, "save");
    p->folder = !strcmp(kind, "folder");
    p->scripts = !strcmp(kind, "script");
    p->multiple = p->scripts || !strcmp(kind, "data");
    p->name = g_strdup(name);
    pond_desktop_parent(host, p->parent, sizeof(p->parent));
    g_dbus_connection_new_for_address(address, G_DBUS_CONNECTION_FLAGS_AUTHENTICATION_CLIENT |
        G_DBUS_CONNECTION_FLAGS_MESSAGE_BUS_CONNECTION, NULL, p->stop, connected, g_rc_box_acquire(p));
    return (uint64_t)(uintptr_t)p;
}

// Positive values report the exact number of bytes in NUL-separated paths,
// with no trailing NUL. A size probe or a short buffer never consumes them.
int64_t pond_picker_read(uint64_t id, uint8_t *dst, size_t cap) {
    Picker *p = (Picker *)(uintptr_t)id;
    if (!p) return UNAVAILABLE;
    if (p->status == PENDING) {
        if (p->deadline && g_get_monotonic_time() > p->deadline) return FAILED;
        if (p->bus && g_dbus_connection_is_closed(p->bus)) return FAILED;
        if (p->owner) {
            g_autofree char *owner = g_dbus_proxy_get_name_owner(p->chooser);
            if (g_strcmp0(owner, p->owner)) return FAILED;
        }
    }
    if (p->paths && dst && cap >= p->paths->len) memcpy(dst, p->paths->data, p->paths->len);
    return p->status;
}

void pond_picker_close(uint64_t id) {
    Picker *p = (Picker *)(uintptr_t)id;
    if (!p) return;
    if (p->status == PENDING) {
        p->status = CANCELLED;
        if (p->handle && !g_dbus_connection_is_closed(p->bus)) {
            g_dbus_connection_call(p->bus, p->owner, p->handle, REQUEST, "Close", NULL,
                                   NULL, G_DBUS_CALL_FLAGS_NONE, 1000, NULL, NULL, NULL);
            // A fire-and-forget call alone does not keep this dedicated
            // connection alive until the close message reaches the bus.
            g_dbus_connection_flush(p->bus, NULL, NULL, NULL);
        }
        g_cancellable_cancel(p->stop);
    }
    picker_release(p);
}
