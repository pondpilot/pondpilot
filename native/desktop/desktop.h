// App-owned interfaces used by the Linux shell built by desktop/setup.sh.
#pragma once
#include <poll.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

// Blood 0.0.23 uses bits 0 through 5 of UiA11yNode.flags. The app uses bit
// 6 for multiline fields, which must be identifiable even while empty.
#define POND_A11Y_MULTILINE 64u
// Blood 0.0.23 orders both endpoints and leaves UiImeCursor.pad unused.
// The Linux SQL editor preserves the selection direction in its low bit.
#define POND_IME_ANCHOR_AT_END 1u
#define POND_URI_LIST "text/uri-list"
// Match ui.engine.MAX_CLIPBOARD_TEXT_BYTES in Blood UI 0.0.23.
#define POND_CLIPBOARD_MAX_BYTES (64u * 1024u * 1024u)
#define POND_DROP_MAX_BYTES (1024u * 1024u)
#define POND_DROP_TIMEOUT_NS UINT64_C(5000000000)

// A window uses one transport. A nonzero deadline belongs to an active drop,
// distinct from the clipboard and from any offer still hovering over the window.
typedef struct {
    char *bytes;
    size_t len, capacity;
    uint64_t deadline;
    struct wl_data_offer *reading;
    int fd;
} PondDrop;

bool pond_drop_append(PondDrop *drop, const void *bytes, size_t size);
bool pond_drop_accept(PondDrop *drop);
void pond_drop_clear(PondDrop *drop);
void pond_drop_forget(PondDrop *drop);

// Returns one absolute UTF-8 path, in bytes excluding NUL. A size query or
// undersized buffer leaves the event queued. Returns zero if the queue is empty.
int64_t pond_desktop_drop(char *dst, size_t cap);

// UI-thread queries for a pending URI-list drag and the last clipboard read.
// A refused selection and an empty Wayland transfer are indistinguishable.
bool pond_desktop_file_drag(uint64_t host);
bool pond_desktop_clipboard_unreadable(uint64_t host);

// Bring the window to the front. The token comes from the launch that asked.
void pond_desktop_show(uint64_t host, const char *token);

// Queue the last press and release of the secondary button once more.
void pond_desktop_press_again(uint64_t host);

// On the UI thread, get the current portal parent identifier. If the host
// cannot export a parent or the buffer is short, return false and an empty ID.
bool pond_desktop_parent(uint64_t host, char *dst, size_t cap);

// Offer a single selection with both text/html and UTF-8 plain text.
bool pond_desktop_copy_html(uint64_t host, const uint8_t *html, uint64_t html_len,
                            const uint8_t *plain, uint64_t plain_len);

int pond_desktop_poll(struct pollfd *fds, nfds_t count, int timeout);
// Nonblocking UI-thread query. 0 unspecified, 1 dark, 2 light.
int64_t pond_desktop_theme(void);
