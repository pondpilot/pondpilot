// Brings the window to the front for another launch of the app. Included by the
// shell after both of its backends.
#include "third_party/xdg-activation-v1-client-protocol.h"
#include "third_party/xdg-activation-v1-protocol.inc"

static void show_global(void *data, struct wl_registry *reg, uint32_t name, const char *iface, uint32_t ver) {
    (void)ver;
    struct xdg_activation_v1 **activation = data;
    if (!*activation && !strcmp(iface, xdg_activation_v1_interface.name))
        *activation = wl_registry_bind(reg, name, &xdg_activation_v1_interface, 1);
}
static void show_global_gone(void *data, struct wl_registry *reg, uint32_t name) { (void)data; (void)reg; (void)name; }
static const struct wl_registry_listener show_registry = { .global = show_global, .global_remove = show_global_gone };

static void show_token(void *data, struct xdg_activation_token_v1 *request, const char *token) {
    (void)request;
    char **own = data;
    if (!*own) *own = strdup(token);
}
static const struct xdg_activation_token_v1_listener show_token_events = { .done = show_token };

// A queue of its own keeps the events of the window out of these round trips.
static void wayland_show(LinuxShell *s, const char *token) {
    struct wl_event_queue *queue = wl_display_create_queue(s->wl_dpy);
    struct wl_display *display = queue ? wl_proxy_create_wrapper(s->wl_dpy) : NULL;
    struct wl_registry *reg = NULL;
    struct xdg_activation_v1 *activation = NULL;
    char *own = NULL;
    if (display) {
        wl_proxy_set_queue((struct wl_proxy *)display, queue);
        reg = wl_display_get_registry(display);
    }
    if (reg) {
        wl_registry_add_listener(reg, &show_registry, &activation);
        wl_display_roundtrip_queue(s->wl_dpy, queue);
    }
    if (activation && !*token) {
        // A terminal passes no token on. The desktop decides what one from
        // here is worth, and marks the window where it keeps the focus.
        struct xdg_activation_token_v1 *request = xdg_activation_v1_get_activation_token(activation);
        xdg_activation_token_v1_add_listener(request, &show_token_events, &own);
        xdg_activation_token_v1_commit(request);
        wl_display_roundtrip_queue(s->wl_dpy, queue);
        xdg_activation_token_v1_destroy(request);
        if (own) token = own;
    }
    if (activation) {
        if (*token) xdg_activation_v1_activate(activation, token, s->wl_surf);
        xdg_activation_v1_destroy(activation);
    }
    free(own);
    if (reg) wl_registry_destroy(reg);
    if (display) wl_proxy_wrapper_destroy(display);
    if (queue) wl_event_queue_destroy(queue);
    wl_display_flush(s->wl_dpy);
}

static void x11_show(LinuxShell *s, const char *token) {
    // Startup IDs end in the time of the user's click.
    const char *stamp = strstr(token, "_TIME");
    xcb_client_message_event_t ev = {
        .response_type = XCB_CLIENT_MESSAGE, .format = 32, .window = s->xwin,
        .type = intern(s->xcb, "_NET_ACTIVE_WINDOW"),
    };
    ev.data.data32[0] = 2; // The user asked for it
    ev.data.data32[1] = stamp ? (uint32_t)strtoul(stamp + 5, NULL, 10) : XCB_CURRENT_TIME;
    xcb_map_window(s->xcb, s->xwin);
    xcb_send_event(s->xcb, 0, s->xroot, XCB_EVENT_MASK_SUBSTRUCTURE_NOTIFY | XCB_EVENT_MASK_SUBSTRUCTURE_REDIRECT,
                   (const char *)&ev);
    xcb_flush(s->xcb);
}

void pond_desktop_show(uint64_t host, const char *token) {
    BORROW_SHELL(s, host);
    if (!s || s->dead || !token) return;
    if (s->kind == UI_SURFACE_WAYLAND && s->wl_dpy && s->wl_surf) wayland_show(s, token);
    else if (s->kind == UI_SURFACE_XCB && s->xcb && s->xwin) x11_show(s, token);
}
