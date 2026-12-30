// Headless Sway has no hardware. Send real motion, button and frame requests
// through its wlr-virtual-pointer-unstable-v1 interface. A warp via swaymsg
// does not deliver motion events during GTK's implicit pointer grab.
#define _POSIX_C_SOURCE 200809L
#include <assert.h>
#include <linux/input-event-codes.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <wayland-client.h>

static const struct wl_message requests[] = {
    {"motion", "uff", NULL}, {"motion_absolute", "uuuuu", NULL},
    {"button", "uuu", NULL}, {"axis", "uuf", NULL}, {"frame", "", NULL},
};
static const struct wl_interface pointer = {"zwlr_virtual_pointer_v1", 1, 5, requests, 0, NULL};
static const struct wl_interface *args[] = {&wl_seat_interface, &pointer};
static const struct wl_message create = {"create_virtual_pointer", "?on", args};
static const struct wl_interface manager = {"zwlr_virtual_pointer_manager_v1", 1, 1, &create, 0, NULL};

static void bind_pointer(void *data, struct wl_registry *registry, uint32_t id,
                         const char *name, uint32_t version) {
    (void)version;
    if (strcmp(name, manager.name)) return;
    struct wl_proxy *proxy = wl_registry_bind(registry, id, &manager, 1);
    *(struct wl_proxy **)data = wl_proxy_marshal_flags(proxy, 0, &pointer, 1, 0, NULL, NULL);
}

static void remove_global(void *data, struct wl_registry *registry, uint32_t id) {
    (void)data; (void)registry; (void)id;
}

static uint32_t milliseconds(void) {
    struct timespec now;
    clock_gettime(CLOCK_MONOTONIC, &now);
    return (uint32_t)(now.tv_sec * 1000 + now.tv_nsec / 1000000);
}

// The performance test supplies viewport coordinates and paces each wheel
// event. A simulated button on Sway's IPC interface may omit the axis value.
static void scroll(struct wl_display *display, struct wl_proxy *device) {
    unsigned x, y;
    assert(scanf("%u %u", &x, &y) == 2 && x < 1400 && y < 930);
    wl_proxy_marshal_flags(device, 1, NULL, 1, 0, milliseconds(), x, y, 1400u, 930u);
    wl_proxy_marshal_flags(device, 4, NULL, 1, 0);
    assert(wl_display_roundtrip(display) >= 0);
    int step;
    while (scanf("%d", &step) == 1 && step) {
        assert(step == 1 || step == -1);
        wl_proxy_marshal_flags(device, 3, NULL, 1, 0, milliseconds(), WL_POINTER_AXIS_VERTICAL_SCROLL,
                               wl_fixed_from_int(step * 10));
        wl_proxy_marshal_flags(device, 4, NULL, 1, 0);
        assert(wl_display_roundtrip(display) >= 0);
    }
}

static void step(struct wl_display *display, struct wl_proxy *device, unsigned x, unsigned button, unsigned down) {
    uint32_t t = milliseconds();
    if (button == REL_HWHEEL) wl_proxy_marshal_flags(device, 3, NULL, 1, 0, t,
        WL_POINTER_AXIS_HORIZONTAL_SCROLL, wl_fixed_from_int(10));
    else if (button) wl_proxy_marshal_flags(device, 2, NULL, 1, 0, t, button, down);
    else wl_proxy_marshal_flags(device, 1, NULL, 1, 0, t, x, 100u, 1280u, 720u);
    wl_proxy_marshal_flags(device, 4, NULL, 1, 0);
    assert(wl_display_roundtrip(display) >= 0);
    nanosleep(&(struct timespec){.tv_nsec = 100000000}, NULL);
}

int main(int argc, char **argv) {
    // Never connect to a display inherited from the developer's session.
    assert((argc == 2 || (argc == 3 && !strcmp(argv[2], "scroll"))) &&
           argv[1][0] == '/' && !getenv("WAYLAND_SOCKET"));
    struct wl_display *display = wl_display_connect(argv[1]);
    assert(display);
    struct wl_registry *registry = wl_display_get_registry(display);
    struct wl_proxy *device = NULL;
    const struct wl_registry_listener listener = {bind_pointer, remove_global};
    wl_registry_add_listener(registry, &listener, &device);
    assert(wl_display_roundtrip(display) >= 0 && device && wl_display_roundtrip(display) >= 0);
    puts("ready");
    fflush(stdout);
    if (argc == 3) {
        scroll(display, device);
        wl_display_disconnect(display);
        return 0;
    }
    assert(getchar() == 'g');
    step(display, device, 100, 0, 0);
    const unsigned buttons[] = {BTN_RIGHT, BTN_MIDDLE, BTN_LEFT};
    for (unsigned i = 0; i < 3; i++) {
        step(display, device, 0, buttons[i], 1);
        step(display, device, 0, buttons[i], 0);
    }
    step(display, device, 0, REL_HWHEEL, 0);
    for (int drag = 0; drag < 2; drag++) {
        if (drag) assert(getchar() == 'g');
        step(display, device, 950, 0, 0);
        step(display, device, 0, BTN_LEFT, 1);
        step(display, device, 920, 0, 0);
        step(display, device, 780, 0, 0);
        step(display, device, 480, 0, 0);
        step(display, device, 320, 0, 0);
        step(display, device, 0, BTN_LEFT, 0);
    }
    wl_display_disconnect(display);
}
