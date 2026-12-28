// A real Blood Linux window. Exercise the wire received after OS dispatch,
// including the FIFO paired with each IME commit.
#include "ui_linux.h"
#include "desktop.h"
#include <assert.h>
#include <glib.h>
#include <unistd.h>
#include <inttypes.h>
#include <stdio.h>
#include <string.h>

#define BUTTON_ID UINT64_C(0xfedcba9876543210)

static void access_frame(uint64_t window) {
    const uint8_t names[] = "QueryRunSQLA🦆B\nSELECT id";
    const uint8_t option[] = "Sourcemixed";
    UiA11yNode nodes[] = {
        {.id = 1, .role = UI_A11Y_ROLE_GROUP, .label_len = 5, .x = 15, .y = 10, .w = 500, .h = 190},
        {.id = BUTTON_ID, .parent = 1, .role = UI_A11Y_ROLE_BUTTON, .label_at = 5, .label_len = 3,
            .pos_in_set = 2, .set_size = 4, .x = 20, .y = 30, .w = 100, .h = 45},
        {.id = 3, .parent = 1, .role = UI_A11Y_ROLE_TEXT_FIELD, .label_at = 8, .label_len = 3,
            .value_at = 11, .value_len = sizeof(names) - 1 - 11, .x = 10, .y = 80, .w = 400, .h = 30}
    };
    assert(blood_ui_capabilities() & UI_CAP_A11Y);
    assert(blood_ui_a11y_update(window, nodes, 3, NULL, 0, names, sizeof(names) - 1, 3, 1));
    UiA11yNode mixed = {.id = 4, .parent = 1, .role = UI_A11Y_ROLE_SWITCH, .label_len = 6,
                        .value_at = 6, .value_len = 5, .x = 120, .y = 30, .w = 80, .h = 45};
    assert(blood_ui_a11y_update(window, &mixed, 1, NULL, 0, option, sizeof(option) - 1, 0, 0));
    UiA11yNode empty = {.id = 5, .parent = 1, .role = UI_A11Y_ROLE_TEXT_FIELD, .label_len = 5,
                        .flags = POND_A11Y_MULTILINE, .x = 10, .y = 110, .w = 400, .h = 70};
    assert(blood_ui_a11y_update(window, &empty, 1, NULL, 0, (const uint8_t *)"Notes", 5, 0, 0));
    const uint8_t labels[] = "Rename×Close tab";
    UiA11yNode actions[] = {
        {.id = 6, .parent = 1, .role = UI_A11Y_ROLE_BUTTON, .value_len = 6},
        {.id = 7, .parent = 1, .role = UI_A11Y_ROLE_BUTTON, .label_at = 6, .label_len = 2,
            .value_at = 8, .value_len = 9}
    };
    assert(blood_ui_a11y_update(window, actions, 2, NULL, 0, labels, sizeof(labels) - 1, 0, 0));
}

static void paint(uint64_t window) {
    blood_linux_present(window, NULL, 0, NULL, 0, NULL, 0, NULL, 0, NULL, 0, NULL, 0, 0, 0);
}

// Each command exchanges clip.txt with a separate GTK process. Keep the
// host poll running to service incremental requests while the peer reads.
static void clipboard(uint64_t host) {
    struct pollfd command = { .fd = STDIN_FILENO, .events = POLLIN };
    puts("ready");
    for (;;) {
        HostEvent ev[32];
        size_t count = blood_ui_poll(host, 10, ev, 32);
        for (size_t i = 0; i < count; ++i) {
            if (ev[i].kind == 2) paint(host);
            assert(ev[i].kind != 10);
        }
        if (poll(&command, 1, 0) <= 0) continue;
        char op;
        assert(read(STDIN_FILENO, &op, 1) == 1);
        if (op == 'q') break;
        size_t len;
        g_autofree char *data = NULL;
        g_assert_true(g_file_get_contents("clip.txt", &data, &len, NULL));
        if (op == 'w') {
            g_assert_cmpuint(blood_ui_clipboard_write(host, (const uint8_t *)data, len), ==, len <= 67108864);
        } else {
            if (op == 'h') {
                g_autofree char *html = NULL;
                size_t size;
                g_assert_true(g_file_get_contents("clip.html", &html, &size, NULL));
                const uint8_t *rich = (const uint8_t *)html, *plain = (const uint8_t *)data;
                g_assert_true(pond_desktop_copy_html(host, rich, size, plain, len));
                // Invalid replacements must not revoke either existing target.
                g_assert_false(pond_desktop_copy_html(0, rich, size, plain, len));
                g_assert_false(pond_desktop_copy_html(host, rich, POND_CLIPBOARD_MAX_BYTES + 1, plain, len));
                g_assert_false(pond_desktop_copy_html(host, rich, size, plain, POND_CLIPBOARD_MAX_BYTES + 1));
                g_assert_false(pond_desktop_copy_html(host, rich, 0, plain, len));
                g_assert_false(pond_desktop_copy_html(host, rich, size, plain, 0));
            } else assert(op == 'r' || op == 't');
            uint64_t n = blood_ui_clipboard_read(host, NULL, 0);
            g_assert_cmpuint(n, ==, op == 't' || len > 67108864 ? 0 : len);
            if (op == 't') g_assert_true(pond_desktop_clipboard_unreadable(host));
            if (n) {
                g_autofree uint8_t *got = g_malloc(n);
                g_assert_cmpuint(blood_ui_clipboard_read(host, got, n), ==, n);
                g_assert_true(memcmp(got, data, n) == 0);
            }
        }
        printf("%c %zu\n", op, len);
    }
}

int main(int argc, char **argv) {
    setvbuf(stdout, NULL, _IOLBF, 0);
    const char title[] = "PondDropTarget";
    uint64_t window = blood_ui_open(600, 420, (const uint8_t *)title, sizeof(title) - 1, 0);
    assert(window);
    char parent[512];
    assert(!pond_desktop_parent(0, parent, sizeof(parent)) && !parent[0]);
    assert(pond_desktop_parent(window, parent, sizeof(parent)));
    printf("parent %s\n", parent);
    assert(!pond_desktop_parent(window, parent, strlen(parent)) && !parent[0]);
    paint(window);
    if (argc == 2 && !strcmp(argv[1], "clipboard")) {
        clipboard(window);
        assert(!blood_ui_close(window));
        return 0;
    }
    UiImeCursor cursor = {.active = 1, .x = 22, .y = 50, .w = 2, .h = 18, .sel_start = 1, .sel_end = 3,
                          .pad = POND_IME_ANCHOR_AT_END};
    printf("ime %" PRIu64 "\n", blood_ui_set_ime_cursor(window, &cursor, 1));
    access_frame(window);
    puts("ready");
    for (;;) {
        HostEvent ev[32];
        size_t count = blood_ui_poll(window, 100, ev, 32);
        for (size_t i = 0; i < count; i++) {
            HostEvent e = ev[i];
            if (e.kind == 2) paint(window);
            if (e.kind == 4 || e.kind == 5)
                printf("%s %u mods %u\n", e.kind == 4 ? "down" : "up", (e.mods >> 16) & 3, e.mods & 15);
            if (e.kind == 6) printf("scroll %d %d\n", e.a, e.b);
            if (e.kind == 7) printf("key %d mods %u\n", e.a, e.mods);
            if (e.kind == 8) printf("text %d\n", e.b);
            if (e.kind == 10) {
                // The clipboard selection must survive the separate DnD offer.
                const char expected[] = "Clipboard 🦆";
                uint8_t copied[64];
                assert(blood_ui_clipboard_read(window, copied, sizeof(copied)) == sizeof(expected) - 1);
                assert(!memcmp(copied, expected, sizeof(expected) - 1));
                assert(!blood_ui_close(window));
                assert(!pond_desktop_parent(window, parent, sizeof(parent)) && !parent[0]);
                puts("closed");
                return 0;
            }
            if (e.kind == UI_EV_A11Y_ACTION) {
                uint64_t id = (uint32_t)e.a | (uint64_t)(uint32_t)e.b << 32;
                printf("action %u %" PRIx64 "\n", e.mods, id);
                if (id == BUTTON_ID && e.mods == UI_A11Y_ACT_FOCUS) {
                    const uint8_t edited[] = "SQLA🦆B\nSELECT 123";
                    UiA11yNode changed = {.id = 3, .parent = 1, .role = UI_A11Y_ROLE_TEXT_FIELD, .label_len = 3,
                        .value_at = 3, .value_len = sizeof(edited) - 1 - 3,
                        .x = 10, .y = 80, .w = 400, .h = 30};
                    // Opening another field emits its IME position before the
                    // focus delta. The outgoing SQL selection must survive.
                    UiImeCursor incoming = {.active = 1, .x = 14, .y = 112, .w = 2, .h = 18};
                    assert(blood_ui_set_ime_cursor(window, &incoming, 1));
                    assert(blood_ui_a11y_update(window, NULL, 0, NULL, 0, NULL, 0, 5, 1));
                    assert(blood_ui_a11y_update(window, &changed, 1, NULL, 0, edited, sizeof(edited) - 1, id, 1));
                }
                if (id == BUTTON_ID && e.mods == UI_A11Y_ACT_PRESS) {
                    const uint8_t msg[] = "Complete";
                    uint64_t removed[] = {3, 4, 5, 6, 7};
                    UiA11yNode changed = {.id = id, .parent = 1, .role = UI_A11Y_ROLE_BUTTON, .label_len = 8,
                                           .flags = UI_A11Y_FLAG_DISABLED, .w = 100, .h = 45};
                    assert(blood_ui_a11y_update(window, &changed, 1, removed, 5, msg, 8, 0, 1));
                    assert(blood_ui_a11y_announce(window, msg, 8, 1));
                }
            }
            if (e.kind == UI_EV_PREEDIT || e.kind == UI_EV_COMMIT) {
                uint8_t buf[1024];
                uint64_t n = e.kind == UI_EV_PREEDIT
                    ? blood_ui_ime_preedit(window, buf, sizeof(buf))
                    : blood_ui_ime_commit(window, buf, sizeof(buf));
                printf("%s %.*s\n", e.kind == UI_EV_PREEDIT ? "preedit" : "commit", (int)n, buf);
            }
        }
        int64_t n;
        while ((n = pond_desktop_drop(NULL, 0)) > 0) {
            char path[4096];
            assert(n < (int64_t)sizeof(path));
            assert(pond_desktop_drop(path, 1) == n);
            assert(pond_desktop_drop(path, sizeof(path)) == n);
            printf("drop %s\n", path);
        }
    }
}
