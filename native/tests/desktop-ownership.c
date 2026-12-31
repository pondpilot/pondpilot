// Exercise the native backends before a valid seat serial or window exists.
// Use the generated shell directly so failure injection stays out of production.
#include "../pkg/ui/pond/shell_linux.c"
#include <assert.h>

static const uint8_t sql[] = "SELECT 'retained'";
static const uint8_t html[] = "<pre>retained</pre>";

static void x11_denied(void) {
    LinuxShell s = {.xcb = xcb_connect(NULL, NULL)};
    assert(!xcb_connection_has_error(s.xcb));
    X11ClipState *cs = x11_clip_acquire(&s);
    assert(cs);
    cs->atom_clipboard = intern(s.xcb, "PONDPILOT_TEST_CLIPBOARD");
    cs->atom_html = intern(s.xcb, "text/html");
    assert(cs->atom_clipboard && cs->atom_html);
    // A valid XID without an associated window forces the server to
    // reject SetSelectionOwner. Neither representation may become local.
    s.xwin = xcb_generate_id(s.xcb);
    assert(!x11_clipboard_write(&s, sql, sizeof(sql) - 1, NULL, 0));
    assert(!x11_clipboard_write(&s, sql, sizeof(sql) - 1, html, sizeof(html) - 1));
    assert(!cs->owns_sel && !cs->owned.plain && !cs->owned.html);
    xcb_window_t root = xcb_setup_roots_iterator(xcb_get_setup(s.xcb)).data->root;
    xcb_create_window(s.xcb, XCB_COPY_FROM_PARENT, s.xwin, root, 0, 0, 1, 1, 0,
                      XCB_WINDOW_CLASS_INPUT_ONLY, XCB_COPY_FROM_PARENT, 0, NULL);
    assert(x11_clipboard_write(&s, sql, sizeof(sql) - 1, NULL, 0));
    assert(cs->owns_sel && cs->owned.plain && !cs->owned.html);
    assert(x11_clipboard_write(&s, NULL, 0, NULL, 0));
    assert(!cs->owns_sel && !cs->owned.plain);
    x11_clip_release(&s);
    xcb_disconnect(s.xcb);
}

static void bind_global(void *data, struct wl_registry *reg, uint32_t name,
                        const char *interface, uint32_t version) {
    (void)version;
    LinuxShell *s = data;
    WlClipState *cs = wl_clip_find(s);
    if (!s->wl_seat && !strcmp(interface, wl_seat_interface.name))
        s->wl_seat = wl_registry_bind(reg, name, &wl_seat_interface, 1);
    if (!cs->mgr && !strcmp(interface, wl_data_device_manager_interface.name)) {
        cs->mgr_ver = 1;
        cs->mgr = wl_registry_bind(reg, name, &wl_data_device_manager_interface, cs->mgr_ver);
    }
}

static void wayland_denied(void) {
    LinuxShell s = {.wl_dpy = wl_display_connect(NULL)};
    assert(s.wl_dpy);
    WlClipState *cs = wl_clip_acquire(&s);
    assert(cs);
    // Bind a real seat and data device, but no focused input surface.
    struct wl_registry *reg = wl_display_get_registry(s.wl_dpy);
    const struct wl_registry_listener listener = {.global = bind_global};
    wl_registry_add_listener(reg, &listener, &s);
    assert(wl_display_roundtrip(s.wl_dpy) >= 0);
    wl_clip_ensure_device(&s);
    assert(cs->mgr && cs->dev && !cs->has_serial);
    assert(!wayland_clipboard_write(&s, sql, sizeof(sql) - 1, NULL, 0));
    assert(!wayland_clipboard_write(&s, sql, sizeof(sql) - 1, html, sizeof(html) - 1));
    assert(!wayland_clipboard_write(&s, NULL, 0, NULL, 0));
    assert(!cs->src && !cs->owns_sel && !cs->owned.plain && !cs->owned.html);
    wl_clip_release(&s);
    wl_seat_destroy(s.wl_seat);
    wl_registry_destroy(reg);
    wl_display_disconnect(s.wl_dpy);
}

int main(int argc, char **argv) {
    assert(argc == 2 && getenv("XDG_SESSION_TYPE") && !strcmp(argv[1], getenv("XDG_SESSION_TYPE")));
    if (!strcmp(argv[1], "x11")) x11_denied();
    else { assert(!strcmp(argv[1], "wayland")); wayland_denied(); }
    puts("Desktop clipboard ownership rejection passed");
}
