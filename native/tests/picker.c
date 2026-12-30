// Exercise the real GDBus client, with a controlled peer on a private bus.
// The companion session test drives the installed portal and GTK backend.
#include "desktop.h"
#include <gio/gio.h>
#include <stdio.h>
#include <string.h>

uint64_t pond_picker_open(uint64_t host, const char *kind, const char *name);
int64_t pond_picker_read(uint64_t id, uint8_t *dst, size_t cap);
void pond_picker_close(uint64_t id);

bool pond_desktop_parent(uint64_t host, char *dst, size_t cap) {
    g_assert_cmpuint(host, ==, 42);
    return g_strlcpy(dst, "wayland:test-parent", cap) < cap;
}

#define PORTAL "org.freedesktop.portal.Desktop"
#define DESKTOP "/org/freedesktop/portal/desktop"
#define CHOOSER "org.freedesktop.portal.FileChooser"
#define REQUEST "org.freedesktop.portal.Request"

static const char xml[] =
    "<node><interface name='" CHOOSER "'>"
    "<property name='version' type='u' access='read'/>"
    "<method name='OpenFile'><arg type='s'/><arg type='s'/><arg type='a{sv}'/><arg type='o' direction='out'/></method>"
    "<method name='SaveFile'><arg type='s'/><arg type='s'/><arg type='a{sv}'/><arg type='o' direction='out'/></method>"
    "</interface><interface name='" REQUEST "'><method name='Close'/></interface></node>";

static GDBusNodeInfo *node;
static guint version = 4, calls, request_object;
static bool closed;
static const char *kind, *bad_uri;
static enum { SELECT, CANCEL, DISMISS, OTHER, MALFORMED, REMOTE, INVALID, EXTRA, ERROR, HOLD, LEGACY } scenario;
static const char *expected[] = {"file:///dir/a%20%25%23%0A%F0%9F%A6%86.csv", "file://localhost/path/2+.csv", NULL};

static GVariant *property(GDBusConnection *bus, const char *sender, const char *path, const char *iface,
                          const char *name, GError **error, void *data) {
    (void)bus; (void)sender; (void)path; (void)iface; (void)error; (void)data;
    g_assert_cmpstr(name, ==, "version");
    return g_variant_new_uint32(version);
}

static void call(GDBusConnection *bus, const char *sender, const char *path, const char *iface,
                 const char *method, GVariant *args, GDBusMethodInvocation *invocation, void *data);
static const GDBusInterfaceVTable vtable = {.method_call = call, .get_property = property};

static void send_response(GDBusConnection *bus, const char *sender, const char *path, unsigned code, GVariant *uris) {
    GVariantBuilder results;
    g_variant_builder_init(&results, G_VARIANT_TYPE_VARDICT);
    if (uris) g_variant_builder_add(&results, "{sv}", "uris", uris);
    g_assert_true(g_dbus_connection_emit_signal(bus, sender, path, REQUEST, "Response",
                                               g_variant_new("(ua{sv})", code, &results), NULL));
}

static void call(GDBusConnection *bus, const char *sender, const char *path, const char *iface,
                 const char *method, GVariant *args, GDBusMethodInvocation *invocation, void *data) {
    (void)data; (void)path;
    if (!strcmp(iface, REQUEST)) {
        g_assert_cmpstr(method, ==, "Close");
        closed = true;
        g_dbus_method_invocation_return_value(invocation, NULL);
        return;
    }
    calls++;
    const char *parent, *title, *token;
    g_autoptr(GVariant) opts = NULL;
    g_variant_get(args, "(&s&s@a{sv})", &parent, &title, &opts);
    g_assert_cmpstr(parent, ==, "wayland:test-parent");
    g_assert_true(g_variant_lookup(opts, "handle_token", "&s", &token));
    g_assert_true(*title && *token);
    bool save = !strcmp(kind, "save");
    g_assert_cmpstr(method, ==, save ? "SaveFile" : "OpenFile");
    if (save) {
        const char *name, *folder;
        g_assert_true(g_variant_lookup(opts, "current_name", "&s", &name));
        g_assert_cmpstr(name, ==, "a '$ducks'.sql");
        g_assert_true(g_variant_lookup(opts, "current_folder", "^&ay", &folder));
        g_assert_cmpstr(folder, ==, "/dir/sub folder");
    } else if (!strcmp(kind, "folder")) {
        gboolean directory;
        g_assert_true(g_variant_lookup(opts, "directory", "b", &directory) && directory);
    } else {
        gboolean many;
        g_assert_true(g_variant_lookup(opts, "multiple", "b", &many));
        g_assert_cmpint(many, ==, strcmp(kind, "one") != 0);
        g_autoptr(GVariant) list = g_variant_lookup_value(opts, "filters", G_VARIANT_TYPE("a(sa(us))"));
        g_assert_nonnull(list);
        g_assert_cmpuint(g_variant_n_children(list), ==, 2);
    }
    g_autofree char *encoded = g_strdup(sender + 1);
    g_autofree char *handle = g_strdup_printf(DESKTOP "/request/%s/%s", g_strdelimit(encoded, ".", '_'),
                                               scenario == LEGACY ? "different" : token);
    if (scenario == ERROR) {
        g_dbus_method_invocation_return_dbus_error(invocation, "org.freedesktop.portal.Error.Failed", "failed");
        return;
    }
    if (scenario == HOLD) {
        request_object = g_dbus_connection_register_object(bus, handle, node->interfaces[1], &vtable, NULL, NULL, NULL);
        g_assert_cmpuint(request_object, !=, 0);
    }
    // A mismatched signal must not consume the request. Deliver the real
    // signal before the method reply, except on old portals with a new path.
    send_response(bus, sender, DESKTOP "/request/unrelated", 1, NULL);
    if (scenario == LEGACY) g_dbus_method_invocation_return_value(invocation, g_variant_new("(o)", handle));
    const char *remote[] = {"file:///ok.csv", "file://another-host/root/not-local.csv", NULL};
    switch (scenario) {
    case HOLD: break;
    case CANCEL: send_response(bus, sender, handle, 1, NULL); break;
    case DISMISS: send_response(bus, sender, handle, 2, g_variant_new_strv(NULL, 0)); break;
    case OTHER: send_response(bus, sender, handle, 2, NULL); break;
    case MALFORMED: send_response(bus, sender, handle, 0, g_variant_new_string("file:///not-an-array")); break;
    case INVALID: send_response(bus, sender, handle, 0, g_variant_new_strv(&bad_uri, 1)); break;
    case REMOTE: send_response(bus, sender, handle, 0, g_variant_new_strv(remote, -1)); break;
    default:
        send_response(bus, sender, handle, 0, g_variant_new_strv(expected, scenario == EXTRA || !strcmp(kind, "data") ? 2 : 1));
    }
    if (scenario != LEGACY) g_dbus_method_invocation_return_value(invocation, g_variant_new("(o)", handle));
}

static uint64_t start(const char *type) {
    kind = type;
    uint64_t id = pond_picker_open(42, kind, !strcmp(kind, "save") ? "/dir/sub folder/a '$ducks'.sql" : "");
    g_assert_cmpuint(id, !=, 0);
    g_assert_cmpint(pond_picker_read(id, NULL, 0), ==, -3);
    return id;
}

// Bound each wait independently so a missing method, signal or Close
// identifies its own failure and cannot strand an isolated bus.
#define WAIT_FOR(condition) do { \
    gint64 deadline = g_get_monotonic_time() + 5 * G_TIME_SPAN_SECOND; \
    while (!(condition) && g_get_monotonic_time() < deadline) g_assert_cmpint(pond_desktop_poll(NULL, 0, 20), >=, 0); \
    g_assert_true(condition); \
} while (0)

static int64_t wait_for_result(uint64_t id) {
    int64_t size;
    WAIT_FOR((size = pond_picker_read(id, NULL, 0)) != -3);
    return size;
}

static void check(const char *type, int64_t n) {
    uint64_t id = start(type);
    g_assert_cmpint(wait_for_result(id), ==, n);
    if (n > 0) {
        uint8_t bytes[128] = {42};
        g_assert_cmpint(pond_picker_read(id, bytes, n - 1), ==, n);
        g_assert_cmpint(bytes[0], ==, 42);
        g_assert_cmpint(pond_picker_read(id, bytes, n), ==, n);
        g_assert_cmpmem(bytes, n, "/dir/a %#\n🦆.csv\0/path/2+.csv", n);
    }
    pond_picker_close(id);
}

int main(void) {
    g_autofree char *cwd = g_get_current_dir();
    g_autofree char *address = g_strdup_printf("unix:path=%s/run/bus", cwd);
    const char *session = g_getenv("DBUS_SESSION_BUS_ADDRESS");
    g_assert_true(session && g_str_has_prefix(session, address) &&
                  (!session[strlen(address)] || session[strlen(address)] == ','));
    g_assert_null(g_getenv("DISPLAY"));
    g_assert_null(g_getenv("WAYLAND_DISPLAY"));
    check("data", -1);
    g_autoptr(GDBusConnection) bus = g_bus_get_sync(G_BUS_TYPE_SESSION, NULL, NULL);
    g_assert_nonnull(bus);
    node = g_dbus_node_info_new_for_xml(xml, NULL);
    g_assert_nonnull(node);
    guint obj = g_dbus_connection_register_object(bus, DESKTOP, node->interfaces[0], &vtable, NULL, NULL, NULL);
    g_assert_cmpuint(obj, !=, 0);
    guint owner = g_bus_own_name_on_connection(bus, PORTAL, G_BUS_NAME_OWNER_FLAGS_NONE, NULL, NULL, NULL, NULL);
    g_assert_true(g_dbus_connection_flush_sync(bus, NULL, NULL));
    const int64_t single = sizeof("/dir/a %#\n🦆.csv") - 1;
    check("data", sizeof("/dir/a %#\n🦆.csv\0/path/2+.csv") - 1);
    check("script", single);
    check("folder", single);
    check("one", single);
    check("save", single);
    version = 2;
    check("folder", -1);
    version = 4;
    g_assert_cmpuint(calls, ==, 5);
    scenario = CANCEL; check("one", 0);
    scenario = DISMISS; check("save", 0);
    scenario = OTHER; check("one", -2);
    scenario = EXTRA; check("save", -2);
    scenario = MALFORMED; check("one", -2);
    scenario = REMOTE; check("data", -2);
    scenario = INVALID;
    const char *malformed[] = {"file:///data%00.csv", "file:///data%FF.csv", "file:///bad%xy", "file:relative",
                               "https://example.invalid/data", "file:///ambiguous?query", "file:///ambiguous#anchor", NULL};
    for (unsigned i = 0; malformed[i]; i++) { bad_uri = malformed[i]; check("one", -2); }
    scenario = ERROR; check("data", -2);
    scenario = LEGACY; check("one", single);

    scenario = HOLD;
    for (int i = 0; i < 16; i++) {
        closed = false;
        uint64_t request = start("script");
        WAIT_FOR(request_object);
        pond_picker_close(request);
        WAIT_FOR(closed);
        g_dbus_connection_unregister_object(bus, request_object);
        request_object = 0;
    }
    for (int i = 0; i < 32; i++) pond_picker_close(start("one"));
    uint64_t id = start("folder");
    WAIT_FOR(request_object);
    g_bus_unown_name(owner);
    g_assert_cmpint(wait_for_result(id), ==, -2);
    pond_picker_close(id);
    g_dbus_connection_unregister_object(bus, request_object);
    g_dbus_connection_unregister_object(bus, obj);
    g_dbus_node_info_unref(node);
    puts("Private bus picker lifecycle, response races, path boundaries and cancellation passed");
}
