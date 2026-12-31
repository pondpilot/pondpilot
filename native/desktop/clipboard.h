#pragma once

// Each in-flight reader keeps a reference to the exact selection it requested.
// The host pumps both protocols on the UI thread. Only that thread owns these
// references, including the GLib sources used for Wayland writes.
#define POND_CLIP_SENDS 4u
#define POND_CLIP_CHUNK (256u * 1024u)
#define POND_CLIP_SEND_TIMEOUT_NS UINT64_C(5000000000)
// Selection owners can render text on demand. Bound both the wait for
// progress (including the first byte) and the entire synchronous transfer.
#define POND_CLIP_READ_IDLE_NS UINT64_C(400000000)
#define POND_CLIP_READ_TIMEOUT_NS UINT64_C(2000000000)

typedef struct {
    size_t len;
    unsigned refs;
    bool scrub;
    uint8_t bytes[];
} PondSelection;

static PondSelection *pond_selection_copy(const uint8_t *bytes, size_t len) {
    if (!bytes || !len || len > POND_CLIPBOARD_MAX_BYTES) return NULL;
    PondSelection *sel = malloc(sizeof(*sel) + len);
    if (sel) {
        sel->refs = 1;
        sel->len = len;
        sel->scrub = false;
        memcpy(sel->bytes, bytes, len);
    }
    return sel;
}

static void pond_selection_release(PondSelection **slot, bool scrub) {
    PondSelection *sel = *slot;
    if (!sel) return;
    *slot = NULL;
    sel->scrub |= scrub;
    if (!--sel->refs) {
        if (sel->scrub) ui_linux_scrub(sel->bytes, sel->len);
        free(sel);
    }
}

static uint64_t pond_selection_read(const PondSelection *sel, uint8_t *out, uint64_t cap) {
    if (!sel) return 0;
    if (!out || !cap) return sel->len;
    if (sel->len > cap) return 0;
    memcpy(out, sel->bytes, sel->len);
    if (sel->len < cap) out[sel->len] = 0;
    return sel->len;
}

// Swap both representations together. An ordinary copy revokes the HTML target.
// Readers already streaming either format keep their own selection reference.
typedef struct { PondSelection *plain, *html; } PondClipboard;

static void pond_clipboard_release(PondClipboard *slot, bool scrub) {
    pond_selection_release(&slot->plain, scrub);
    pond_selection_release(&slot->html, scrub);
}

static bool pond_clipboard_set(PondClipboard *slot, const uint8_t *text, size_t len,
                               const uint8_t *html, size_t html_len) {
    PondClipboard next = { .plain = pond_selection_copy(text, len) };
    if (!next.plain) return false;
    if (html_len && !(next.html = pond_selection_copy(html, html_len))) {
        pond_clipboard_release(&next, false);
        return false;
    }
    pond_clipboard_release(slot, false);
    *slot = next;
    return true;
}
