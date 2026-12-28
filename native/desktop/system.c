// The ATK bridge and the settings portal both use GLib's default context.
// Include its descriptors in Blood's existing wait on the UI thread. Running
// an independent main loop here would race frame updates and window teardown.
#include "desktop.h"
#include <errno.h>
#include <gio/gio.h>
#include <string.h>

int pond_desktop_poll(struct pollfd *fds, nfds_t count, int timeout) {
    if (count > G_MAXINT) { errno = EINVAL; return -1; }
    GMainContext *ctx = g_main_context_default();
    if (!g_main_context_acquire(ctx)) return poll(fds, count, timeout);
    int priority, wait;
    g_main_context_prepare(ctx, &priority);
    GPollFD stack[320]; // Blood has at most 256 watched descriptors per window.
    int slots = MAX((int)G_N_ELEMENTS(stack), (int)count);
    GPollFD *all = count > G_N_ELEMENTS(stack) ? g_new(GPollFD, slots) : stack;
    int n;
    while ((n = g_main_context_query(ctx, priority, &wait, all + count, slots - (int)count)) > slots - (int)count) {
        if (all != stack) g_free(all);
        if (n > G_MAXINT - (int)count) { g_main_context_release(ctx); errno = EOVERFLOW; return -1; }
        slots = n + (int)count;
        all = g_new(GPollFD, slots);
    }
    if (wait >= 0 && (timeout < 0 || wait < timeout)) timeout = wait;
    for (nfds_t i = 0; i < count; i++)
        all[i] = (GPollFD){.fd = fds[i].fd, .events = (gushort)fds[i].events};
    int ready = g_poll(all, (guint)count + (guint)n, timeout);
    int saved = errno;
    if (ready >= 0) {
        for (nfds_t i = 0; i < count; i++) fds[i].revents = (short)all[i].revents;
        if (g_main_context_check(ctx, priority, all + count, n)) g_main_context_dispatch(ctx);
    }
    if (all != stack) g_free(all);
    g_main_context_release(ctx);
    errno = saved;
    return ready;
}

#define PORTAL "org.freedesktop.portal.Desktop"
#define SETTINGS "org.freedesktop.portal.Settings"
#define APPEARANCE "org.freedesktop.appearance"
#define SCHEME "color-scheme"

// The preference and its subscriptions live for the process. Only the UI
// thread reads the cache and dispatches the main context.
static int64_t portal_scheme, local_scheme;
static GDBusConnection *session;

static void set_scheme(GVariant *value) {
    // Older Settings.Read implementations return an extra variant wrapper.
    g_autoptr(GVariant) inner = g_variant_is_of_type(value, G_VARIANT_TYPE_VARIANT)
        ? g_variant_get_variant(value) : g_variant_ref(value);
    if (g_variant_is_of_type(inner, G_VARIANT_TYPE_UINT32)) {
        uint32_t scheme = g_variant_get_uint32(inner);
        portal_scheme = scheme <= 2 ? scheme : 0;
    }
}

static void portal_changed(GDBusConnection *bus, const char *sender, const char *path, const char *iface,
                           const char *signal, GVariant *args, void *data) {
    (void)bus; (void)sender; (void)path; (void)iface; (void)signal; (void)data;
    if (!g_variant_is_of_type(args, G_VARIANT_TYPE("(ssv)"))) return;
    const char *group, *key;
    g_autoptr(GVariant) value = NULL;
    g_variant_get(args, "(&s&sv)", &group, &key, &value);
    if (!strcmp(group, APPEARANCE) && !strcmp(key, SCHEME)) set_scheme(value);
}

static void portal_read(GObject *bus, GAsyncResult *result, void *data) {
    (void)data;
    g_autoptr(GVariant) reply = g_dbus_connection_call_finish(G_DBUS_CONNECTION(bus), result, NULL);
    if (!reply) return;
    g_autoptr(GVariant) value = NULL;
    g_variant_get(reply, "(v)", &value);
    set_scheme(value);
}

static void bus_ready(GObject *source, GAsyncResult *result, void *data) {
    (void)source; (void)data;
    session = g_bus_get_finish(result, NULL);
    if (!session) return;
    const char *path = "/org/freedesktop/portal/desktop";
    g_dbus_connection_signal_subscribe(session, PORTAL, SETTINGS, "SettingChanged", path, APPEARANCE,
                                       G_DBUS_SIGNAL_FLAGS_NONE, portal_changed, NULL, NULL);
    g_dbus_connection_call(session, PORTAL, path, SETTINGS, "Read", g_variant_new("(ss)", APPEARANCE, SCHEME),
                           G_VARIANT_TYPE("(v)"), G_DBUS_CALL_FLAGS_NONE, 1500, NULL, portal_read, NULL);
}

static void local_changed(GSettings *settings, const char *key, void *data) {
    (void)data;
    g_autofree char *value = g_settings_get_string(settings, key);
    local_scheme = !strcmp(value, "prefer-dark") ? 1 : !strcmp(value, "prefer-light") ? 2 : 0;
}

int64_t pond_desktop_theme(void) {
    static bool started;
    static GSettings *settings;
    if (!started) {
        started = true;
        GSettingsSchemaSource *source = g_settings_schema_source_get_default();
        g_autoptr(GSettingsSchema) schema = source
            ? g_settings_schema_source_lookup(source, "org.gnome.desktop.interface", true) : NULL;
        if (schema && g_settings_schema_has_key(schema, SCHEME)) {
            settings = g_settings_new_full(schema, NULL, NULL);
            g_signal_connect(settings, "changed::" SCHEME, G_CALLBACK(local_changed), NULL);
            local_changed(settings, SCHEME, NULL);
        }
        if (g_getenv("DBUS_SESSION_BUS_ADDRESS"))
            g_bus_get(G_BUS_TYPE_SESSION, NULL, bus_ready, NULL);
    }
    return portal_scheme ? portal_scheme : local_scheme;
}
