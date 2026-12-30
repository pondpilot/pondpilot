// ICCCM 2.7.2. The receiver deletes each property when ready for more.
// Keep the connection's original event mask until its last transfer finishes.
typedef struct {
    PondSelection *sel;
    xcb_window_t requestor;
    xcb_atom_t property, target;
    uint32_t mask, chunk;
    size_t sent;
    uint64_t deadline;
} PondXSend;

static bool x11_offer_text(LinuxShell *s, PondXSend *sends, PondSelection *sel,
                           const xcb_selection_request_event_t *request, xcb_atom_t prop, xcb_atom_t incr) {
    xcb_window_t to = request->requestor;
    uint64_t limit = (uint64_t)xcb_get_maximum_request_length(s->xcb) * 4;
    if (limit <= 1024) return false;
    uint32_t chunk = limit - 1024 < POND_CLIP_CHUNK ? (uint32_t)limit - 1024 : POND_CLIP_CHUNK;
    if (sel->len <= chunk) {
        xcb_change_property(s->xcb, XCB_PROP_MODE_REPLACE, to, prop, request->target, 8, (uint32_t)sel->len, sel->bytes);
        return true;
    }
    if (!incr) return false;
    PondXSend *slot = NULL, *existing = NULL;
    for (unsigned i = 0; i < POND_CLIP_SENDS; ++i) {
        if (!sends[i].sel) slot = &sends[i];
        else if (sends[i].requestor == to) {
            if (sends[i].property == prop) return false;
            existing = &sends[i];
        }
    }
    if (!slot) return false;
    uint32_t mask;
    if (existing) mask = existing->mask;
    else {
        xcb_get_window_attributes_reply_t *attrs = xcb_get_window_attributes_reply(
            s->xcb, xcb_get_window_attributes(s->xcb, to), NULL);
        if (!attrs) return false;
        mask = attrs->your_event_mask;
        free(attrs);
        uint32_t events = mask | XCB_EVENT_MASK_PROPERTY_CHANGE | XCB_EVENT_MASK_STRUCTURE_NOTIFY;
        xcb_change_window_attributes(s->xcb, to, XCB_CW_EVENT_MASK, &events);
    }
    sel->refs++;
    *slot = (PondXSend){ .sel = sel, .requestor = to, .property = prop, .target = request->target,
                         .mask = mask, .chunk = chunk, .deadline = mono_ns() + POND_CLIP_SEND_TIMEOUT_NS };
    uint32_t len = (uint32_t)sel->len;
    xcb_change_property(s->xcb, XCB_PROP_MODE_REPLACE, to, prop, incr, 32, 1, &len);
    return true;
}

static void x11_send_done(LinuxShell *s, PondXSend *sends, PondXSend *slot) {
    pond_selection_release(&slot->sel, false);
    for (unsigned i = 0; i < POND_CLIP_SENDS; ++i)
        if (sends[i].sel && sends[i].requestor == slot->requestor) return;
    xcb_change_window_attributes(s->xcb, slot->requestor, XCB_CW_EVENT_MASK, &slot->mask);
    xcb_flush(s->xcb);
}

static void x11_send_next(LinuxShell *s, PondXSend *sends, const xcb_property_notify_event_t *ev) {
    if (ev->state != XCB_PROPERTY_DELETE) return;
    for (unsigned i = 0; i < POND_CLIP_SENDS; ++i) {
        PondXSend *slot = &sends[i];
        if (!slot->sel || ev->window != slot->requestor || ev->atom != slot->property) continue;
        size_t left = slot->sel->len - slot->sent;
        uint32_t n = left < slot->chunk ? (uint32_t)left : slot->chunk;
        // The final, empty property marks EOF. Cancellation never sends it.
        xcb_change_property(s->xcb, XCB_PROP_MODE_REPLACE, ev->window, ev->atom, slot->target, 8,
                            n, slot->sel->bytes + slot->sent);
        xcb_flush(s->xcb);
        slot->sent += n;
        slot->deadline = mono_ns() + POND_CLIP_SEND_TIMEOUT_NS;
        if (!n) x11_send_done(s, sends, slot);
        return;
    }
}

static void x11_send_expire(LinuxShell *s, PondXSend *sends) {
    uint64_t now = mono_ns();
    for (unsigned i = 0; i < POND_CLIP_SENDS; ++i)
        if (sends[i].sel && sends[i].deadline <= now) x11_send_done(s, sends, &sends[i]);
}

static void x11_send_cancel(PondXSend *sends, xcb_window_t window) {
    for (unsigned i = 0; i < POND_CLIP_SENDS; ++i)
        if (!window || sends[i].requestor == window) pond_selection_release(&sends[i].sel, false);
}
