// After wl_data_device.drop the source writes asynchronously. A following
// leave ends the hover, but the transferred offer lives until EOF or timeout.
static void wl_clip_dd_drop(void *data, struct wl_data_device *dev) {
    (void)dev;
    WlClipState *cs = data;
    struct wl_data_offer *offer = cs->dnd_offer;
    cs->dnd_offer = NULL;
    if (!offer) return;
    PondDrop *drop = &cs->owner->drop;
    int fds[2];
    if (!cs->dnd_uri || !cs->dnd_copy || drop->reading || pipe2(fds, O_CLOEXEC) != 0) {
        wl_data_offer_destroy(offer);
        return;
    }
    if (fcntl(fds[0], F_SETFL, O_NONBLOCK) < 0) {
        close(fds[0]);
        close(fds[1]);
        wl_data_offer_destroy(offer);
        return;
    }
    drop->fd = fds[0];
    drop->reading = offer;
    drop->deadline = mono_ns() + POND_DROP_TIMEOUT_NS;
    wl_data_offer_receive(offer, POND_URI_LIST, fds[1]);
    close(fds[1]);
}

static void wl_drop_end(PondDrop *drop, bool eof) {
    if (!drop->reading) return;
    if (eof && pond_drop_accept(drop) &&
        wl_data_offer_get_version(drop->reading) >= WL_DATA_OFFER_FINISH_SINCE_VERSION)
        wl_data_offer_finish(drop->reading);
    wl_data_offer_destroy(drop->reading);
    close(drop->fd);
    pond_drop_clear(drop);
}

static void wl_drop_read(PondDrop *drop) {
    char buf[8192];
    while (mono_ns() < drop->deadline) {
        ssize_t n = read(drop->fd, buf, sizeof(buf));
        if (n < 0 && errno == EINTR) continue;
        if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) return;
        if (n <= 0) { wl_drop_end(drop, n == 0); return; }
        if (!pond_drop_append(drop, buf, (size_t)n)) break;
    }
    wl_drop_end(drop, false);
}
