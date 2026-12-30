// Xdnd 3–5. Keep selection traffic separate from regular clipboard transfers,
// including INCR notifications, which may interleave with a paste.
enum {
    XD_AWARE, XD_ENTER, XD_POSITION, XD_STATUS, XD_LEAVE, XD_DROP, XD_FINISHED,
    XD_TYPES, XD_COPY, XD_SELECTION, XD_URI, XD_INCR, XD_PROPERTY, XD_COUNT
};

struct PondXdnd {
    xcb_atom_t atom[XD_COUNT];
    xcb_window_t source;
    xcb_timestamp_t time;
    uint32_t version;
    bool accepts, incremental;
};

static void xdnd_init(LinuxShell *s) {
    static const char *const names[XD_COUNT] = {
        "XdndAware", "XdndEnter", "XdndPosition", "XdndStatus", "XdndLeave",
        "XdndDrop", "XdndFinished", "XdndTypeList", "XdndActionCopy",
        "XdndSelection", POND_URI_LIST, "INCR", "PONDPILOT_DROP"
    };
    struct PondXdnd *d = calloc(1, sizeof(*d));
    if (!d) return;
    xcb_intern_atom_cookie_t cookies[XD_COUNT];
    for (int i = 0; i < XD_COUNT; i++)
        cookies[i] = xcb_intern_atom(s->xcb, false, (uint16_t)strlen(names[i]), names[i]);
    bool ok = true;
    for (int i = 0; i < XD_COUNT; i++) {
        xcb_intern_atom_reply_t *r = xcb_intern_atom_reply(s->xcb, cookies[i], NULL);
        if (r && r->atom) d->atom[i] = r->atom;
        else ok = false;
        free(r);
    }
    if (!ok) { free(d); return; }
    s->xdnd = d;
    uint32_t version = 5;
    xcb_change_property(s->xcb, XCB_PROP_MODE_REPLACE, s->xwin, d->atom[XD_AWARE],
                        XCB_ATOM_ATOM, 32, 1, &version);
}

static void xdnd_reply(LinuxShell *s, int kind, bool accepted) {
    struct PondXdnd *d = s->xdnd;
    xcb_client_message_event_t reply = {
        .response_type = XCB_CLIENT_MESSAGE, .format = 32,
        .window = d->source, .type = d->atom[kind],
        .data.data32 = {s->xwin}
    };
    if (kind == XD_STATUS) {
        reply.data.data32[1] = 2u | (accepted ? 1u : 0u); // request further positions
        if (accepted) reply.data.data32[4] = d->atom[XD_COPY];
    } else if (d->version >= 5 && accepted) {
        reply.data.data32[1] = 1;
        reply.data.data32[2] = d->atom[XD_COPY];
    }
    xcb_send_event(s->xcb, false, d->source, XCB_EVENT_MASK_NO_EVENT, (const char *)&reply);
    xcb_flush(s->xcb);
}

static void xdnd_finish(LinuxShell *s, bool received) {
    struct PondXdnd *d = s->xdnd;
    if (!received) xcb_delete_property(s->xcb, s->xwin, d->atom[XD_PROPERTY]);
    xdnd_reply(s, XD_FINISHED, received && pond_drop_accept(&s->drop));
    pond_drop_clear(&s->drop);
    d->source = XCB_WINDOW_NONE;
    d->incremental = false;
}

static bool xdnd_has_uri(LinuxShell *s, const uint32_t *data) {
    struct PondXdnd *d = s->xdnd;
    if (!(data[1] & 1))
        return data[2] == d->atom[XD_URI] || data[3] == d->atom[XD_URI] || data[4] == d->atom[XD_URI];
    xcb_get_property_reply_t *r = xcb_get_property_reply(s->xcb,
        xcb_get_property(s->xcb, false, d->source, d->atom[XD_TYPES], XCB_ATOM_ATOM, 0, 1024), NULL);
    bool found = false;
    if (r && r->type == XCB_ATOM_ATOM && r->format == 32) {
        const xcb_atom_t *types = xcb_get_property_value(r);
        for (uint32_t i = 0; i < r->value_len; i++) {
            if (types[i] == d->atom[XD_URI]) { found = true; break; }
        }
    }
    free(r);
    return found;
}

static void xdnd_message(LinuxShell *s, const xcb_client_message_event_t *msg) {
    struct PondXdnd *d = s->xdnd;
    const uint32_t *data = msg->data.data32;
    if (!d || msg->window != s->xwin || msg->format != 32 || !data[0]) return;
    if (msg->type == d->atom[XD_ENTER]) {
        if (s->drop.deadline) xdnd_finish(s, false);
        d->source = data[0];
        d->version = data[1] >> 24;
        d->accepts = d->version >= 3 && d->version <= 5 && xdnd_has_uri(s, data);
    } else if (data[0] == d->source && !s->drop.deadline) {
        if (msg->type == d->atom[XD_POSITION]) {
            xdnd_reply(s, XD_STATUS, d->accepts);
        } else if (msg->type == d->atom[XD_LEAVE]) {
            d->source = XCB_WINDOW_NONE;
        } else if (msg->type == d->atom[XD_DROP]) {
            if (!d->accepts) { xdnd_finish(s, false); return; }
            d->time = data[2];
            s->drop.deadline = mono_ns() + POND_DROP_TIMEOUT_NS;
            xcb_convert_selection(s->xcb, s->xwin, d->atom[XD_SELECTION],
                                  d->atom[XD_URI], d->atom[XD_PROPERTY], d->time);
            xcb_flush(s->xcb);
        }
    }
}

static void xdnd_read(LinuxShell *s) {
    struct PondXdnd *d = s->xdnd;
    xcb_get_property_reply_t *r = xcb_get_property_reply(s->xcb,
        xcb_get_property(s->xcb, true, s->xwin, d->atom[XD_PROPERTY],
                         XCB_GET_PROPERTY_TYPE_ANY, 0, POND_DROP_MAX_BYTES / 4), NULL);
    bool ok = r && !r->bytes_after;
    bool done = false;
    if (ok && !d->incremental && r->type == d->atom[XD_INCR]) {
        ok = r->format == 32 && r->value_len == 1 &&
             *(const uint32_t *)xcb_get_property_value(r) <= POND_DROP_MAX_BYTES;
        d->incremental = ok;
    } else if (ok) {
        ok = r->type == d->atom[XD_URI] && r->format == 8 &&
             pond_drop_append(&s->drop, xcb_get_property_value(r), r->value_len);
        done = !d->incremental || !r->value_len;
    }
    free(r);
    if (!ok || done) xdnd_finish(s, ok);
}

static void xdnd_selection(LinuxShell *s, const xcb_selection_notify_event_t *ev) {
    struct PondXdnd *d = s->xdnd;
    if (!d || !s->drop.deadline || d->incremental || ev->requestor != s->xwin ||
        ev->selection != d->atom[XD_SELECTION] || ev->target != d->atom[XD_URI] ||
        (d->time && ev->time != d->time)) return;
    if (ev->property == d->atom[XD_PROPERTY]) xdnd_read(s);
    else xdnd_finish(s, false);
}

static void xdnd_property(LinuxShell *s, const xcb_property_notify_event_t *ev) {
    struct PondXdnd *d = s->xdnd;
    if (d && d->incremental && ev->window == s->xwin && ev->atom == d->atom[XD_PROPERTY] &&
        ev->state == XCB_PROPERTY_NEW_VALUE) xdnd_read(s);
}
