// XIM uses the window's existing XCB connection and event pump. Keys the
// server forwards back must take the same XKB/Compose path as unmanaged keys.
#include <glib.h>
#include <xcb-imdkit/encoding.h>
#include <xcb-imdkit/imclient.h>

struct PondXim {
    xcb_xim_t *im;
    xcb_xic_t ic;
    bool active;
};

static void x11_dispatch_key(LinuxShell *s, const xcb_key_press_event_t *event);

static void xim_forward(xcb_xim_t *im, xcb_xic_t ic, xcb_key_press_event_t *event, void *data) {
    (void)im;
    LinuxShell *s = data;
    if (ic == s->xim->ic && s->xim->active) x11_dispatch_key(s, event);
}

static char *xim_utf8(xcb_xim_t *im, const char *text, size_t len) {
    if (!len) return g_strdup("");
    if (!text) return NULL;
    char *converted = NULL;
    if (xcb_xim_get_encoding(im) == XCB_XIM_COMPOUND_TEXT) {
        converted = xcb_compound_text_to_utf8(text, len, &len);
        if (!converted) return NULL;
        text = converted;
    }
    char *utf8 = g_utf8_validate(text, (gssize)len, NULL) ? g_strndup(text, len) : NULL;
    free(converted);
    return utf8;
}

// The server indexes characters. Blood uses byte offsets in its UTF-8 buffer.
static size_t xim_offset(const char *text, uint32_t chars) {
    if (chars >= (uint32_t)g_utf8_strlen(text, -1)) return strlen(text);
    return (size_t)(g_utf8_offset_to_pointer(text, chars) - text);
}

static void xim_preedit_locked(LinuxShell *s, const char *text, uint32_t caret) {
    size_t n = ui_utf8_clamp((const uint8_t *)text, strlen(text), UI_IME_BUF_CAP - 1);
    if (!n && !s->ime_preedit_len) return;
    memcpy(s->ime_preedit, text, n);
    s->ime_preedit[n] = 0;
    s->ime_preedit_len = (uint32_t)n;
    int32_t at = (int32_t)xim_offset(s->ime_preedit, caret);
    ui_linux_push_locked(s, (HostEvent){ .kind = UI_EV_PREEDIT, .mods = (uint32_t)n,
                                         .a = at, .b = at, .t_ns = mono_ns() });
}

static void xim_draw(xcb_xim_t *im, xcb_xic_t ic, xcb_im_preedit_draw_fr_t *draw, void *data) {
    LinuxShell *s = data;
    if (ic != s->xim->ic || !s->xim->active) return;
    char *insert = xim_utf8(im, (const char *)draw->preedit_string, draw->length_of_preedit_string);
    if (!insert) return;
    pthread_mutex_lock(&s->mu);
    size_t start = xim_offset(s->ime_preedit, draw->chg_first);
    size_t end = start + xim_offset(s->ime_preedit + start, draw->chg_length);
    char *next = g_strdup_printf("%.*s%s%s", (int)start, s->ime_preedit, insert, s->ime_preedit + end);
    xim_preedit_locked(s, next, draw->caret);
    pthread_mutex_unlock(&s->mu);
    g_free(next);
    g_free(insert);
}

static void xim_done(xcb_xim_t *im, xcb_xic_t ic, void *data) {
    (void)im;
    LinuxShell *s = data;
    if (ic != s->xim->ic) return;
    pthread_mutex_lock(&s->mu);
    xim_preedit_locked(s, "", 0);
    pthread_mutex_unlock(&s->mu);
}

static void xim_commit(xcb_xim_t *im, xcb_xic_t ic, uint32_t flags, char *text, uint32_t len,
                       uint32_t *keys, size_t count, void *data) {
    LinuxShell *s = data;
    if (ic != s->xim->ic || !s->xim->active) return;
    if (!(flags & XCB_XIM_LOOKUP_CHARS)) {
        if (flags & XCB_XIM_LOOKUP_KEYSYM)
            for (size_t i = 0; i < count; i++)
                key_down_sym_repeat(s, keys[i], xkb_keysym_to_utf32(keys[i]), false);
        return;
    }
    char *utf8 = xim_utf8(im, text, len);
    if (!utf8) return;
    pthread_mutex_lock(&s->mu);
    ui_linux_ime_queue_commit_locked(s, (const uint8_t *)utf8, (uint32_t)strlen(utf8),
                                     s->ime_preedit_len != 0, mono_ns());
    xim_preedit_locked(s, "", 0);
    pthread_mutex_unlock(&s->mu);
    g_free(utf8);
}

static void xim_sync(LinuxShell *s, UiImeCursor cursor) {
    struct PondXim *x = s->xim;
    if (!x || !x->ic) return;
    bool active = s->focused && cursor.active;
    if (!active && x->active) {
        x->active = false;
        xcb_xim_reset_ic(x->im, x->ic, NULL, NULL);
        xcb_xim_unset_ic_focus(x->im, x->ic);
        xim_done(x->im, x->ic, s);
    }
    if (active && !x->active) x->active = xcb_xim_set_ic_focus(x->im, x->ic);
    if (x->active) {
        float scale = effective_scale(s);
        xcb_point_t spot = {
            (int16_t)fminf(INT16_MAX, fmaxf(INT16_MIN, cursor.x * scale)),
            (int16_t)fminf(INT16_MAX, fmaxf(INT16_MIN, (cursor.y + cursor.h) * scale))
        };
        xcb_xim_nested_list attrs = xcb_xim_create_nested_list(x->im, XCB_XIM_XNSpotLocation, &spot, NULL);
        if (attrs.data) {
            xcb_xim_set_ic_values(x->im, x->ic, NULL, NULL, XCB_XIM_XNPreeditAttributes, &attrs, NULL);
            free(attrs.data);
        }
    }
    xcb_flush(s->xcb);
}

static void xim_created(xcb_xim_t *im, xcb_xic_t ic, void *data) {
    (void)im;
    LinuxShell *s = data;
    s->xim->ic = ic;
    xim_sync(s, s->ime_cursor);
}

static void xim_opened(xcb_xim_t *im, void *data) {
    LinuxShell *s = data;
    uint32_t style = XCB_IM_PreeditCallbacks | XCB_IM_StatusNothing;
    xcb_xim_create_ic(im, xim_created, s, XCB_XIM_XNInputStyle, &style,
                       XCB_XIM_XNClientWindow, &s->xwin, XCB_XIM_XNFocusWindow, &s->xwin, NULL);
}

static void xim_disconnected(xcb_xim_t *im, void *data) {
    LinuxShell *s = data;
    xim_done(im, s->xim->ic, s);
    s->xim->active = false;
    s->xim->ic = 0;
}

static void xim_init(LinuxShell *s, int screen) {
    static pthread_once_t once = PTHREAD_ONCE_INIT;
    static const xcb_xim_im_callback callbacks = {
        .forward_event = xim_forward, .commit_string = xim_commit,
        .preedit_draw = xim_draw, .preedit_done = xim_done, .disconnected = xim_disconnected
    };
    const char *modifiers = getenv("XMODIFIERS");
    if (!modifiers || !*modifiers || !strcmp(modifiers, "@im=none")) return;
    pthread_once(&once, xcb_compound_text_init);
    s->xim = calloc(1, sizeof(*s->xim));
    if (!s->xim) return;
    xcb_xim_t *im = s->xim->im = xcb_xim_create(s->xcb, screen, NULL);
    if (im) {
        xcb_xim_set_use_utf8_string(im, true);
        xcb_xim_set_im_callback(im, &callbacks, s);
        if (xcb_xim_open(im, xim_opened, true, s)) return;
        xcb_xim_destroy(im);
    }
    free(s->xim);
    s->xim = NULL;
}

static bool xim_filter(LinuxShell *s, xcb_generic_event_t *event) {
    struct PondXim *x = s->xim;
    if (!x) return false;
    if (xcb_xim_filter_event(x->im, event)) return true;
    uint8_t type = event->response_type & 0x7f;
    if (!x->active || (type != XCB_KEY_PRESS && type != XCB_KEY_RELEASE)) return false;
    if (!xcb_xim_forward_event(x->im, x->ic, (xcb_key_press_event_t *)event)) return false;
    xcb_flush(s->xcb);
    return true;
}

static void xim_close(LinuxShell *s) {
    struct PondXim *x = s->xim;
    if (!x) return;
    if (x->ic) xcb_xim_destroy_ic(x->im, x->ic, NULL, NULL);
    xcb_xim_close(x->im);
    xcb_xim_destroy(x->im);
    free(x);
    s->xim = NULL;
}
