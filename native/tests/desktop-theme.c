#include "desktop.h"
#include <gio/gio.h>
#include <stdio.h>

static void wait_for_scheme(int expected) {
    gint64 deadline = g_get_monotonic_time() + 5 * G_TIME_SPAN_SECOND;
    while (pond_desktop_theme() != expected && g_get_monotonic_time() < deadline)
        g_assert_cmpint(pond_desktop_poll(NULL, 0, 100), >=, 0);
    g_assert_cmpint(pond_desktop_theme(), ==, expected);
}

int main(void) {
    // Use a private in-memory backend. In the portal test the GTK provider
    // has its own keyfile, so its updates cannot come from our local settings.
    g_assert_cmpstr(g_getenv("GSETTINGS_BACKEND"), ==, "memory");
    if (g_getenv("DBUS_SESSION_BUS_ADDRESS")) {
        wait_for_scheme(1);
        puts("portal dark");
        fflush(stdout);
        wait_for_scheme(2);
        puts("portal light");
    } else {
        g_autoptr(GSettings) local = g_settings_new("org.gnome.desktop.interface");
        g_assert_true(g_settings_set_string(local, "color-scheme", "prefer-dark"));
        wait_for_scheme(1);
        g_assert_true(g_settings_set_string(local, "color-scheme", "prefer-light"));
        wait_for_scheme(2);
        g_assert_true(g_settings_set_string(local, "color-scheme", "default"));
        wait_for_scheme(0);
        puts("GSettings appearance changes passed");
    }
}
