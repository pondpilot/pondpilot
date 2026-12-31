// A Wayland data source may be asked to serve several clients at once.
// Drive each pipe from the existing GLib poll and bound work per dispatch.
#include <glib-unix.h>

typedef struct {
    PondSelection *sel;
    GSource *source;
    size_t sent;
    int fd;
} PondPipe;

static void wl_send_close(PondPipe *pipe) {
    if (!pipe->source) return;
    g_source_destroy(pipe->source);
    g_source_unref(pipe->source);
    pipe->source = NULL;
    close(pipe->fd);
    pond_selection_release(&pipe->sel, false);
}

// A client closing its pipe is normal cancellation. Consume only SIGPIPE
// raised by this write, without changing the application's signal handlers.
static ssize_t wl_send_write(int fd, const uint8_t *data, size_t size) {
    sigset_t block, old, pending;
    sigemptyset(&block);
    sigaddset(&block, SIGPIPE);
    if (pthread_sigmask(SIG_BLOCK, &block, &old)) { errno = EIO; return -1; }
    bool already_pending = sigpending(&pending) || sigismember(&pending, SIGPIPE);
    ssize_t n = write(fd, data, size);
    int saved = errno;
    if (n < 0 && saved == EPIPE && !already_pending) {
        struct timespec zero = {0};
        while (sigtimedwait(&block, NULL, &zero) < 0 && errno == EINTR) {}
    }
    pthread_sigmask(SIG_SETMASK, &old, NULL);
    errno = saved;
    return n;
}

static gboolean wl_send_ready(int fd, GIOCondition condition, gpointer data) {
    PondPipe *pipe = data;
    if (condition & G_IO_OUT && !(condition & (G_IO_HUP | G_IO_ERR | G_IO_NVAL))) {
        size_t left = pipe->sel->len - pipe->sent;
        ssize_t n = wl_send_write(fd, pipe->sel->bytes + pipe->sent, MIN(left, POND_CLIP_CHUNK));
        if (n > 0) {
            pipe->sent += (size_t)n;
            if (pipe->sent < pipe->sel->len) {
                g_source_set_ready_time(pipe->source, g_get_monotonic_time() + POND_CLIP_SEND_TIMEOUT_NS / 1000);
                return G_SOURCE_CONTINUE;
            }
        } else if (n < 0 && (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK)
                   && g_get_monotonic_time() < g_source_get_ready_time(pipe->source)) {
            return G_SOURCE_CONTINUE;
        }
    }
    wl_send_close(pipe);
    return G_SOURCE_REMOVE;
}

static void wl_send_start(PondPipe *pipes, PondSelection *sel, int fd) {
    int flags = fcntl(fd, F_GETFL);
    if (flags >= 0 && !fcntl(fd, F_SETFL, flags | O_NONBLOCK)) {
        for (unsigned i = 0; i < POND_CLIP_SENDS; ++i) {
            if (pipes[i].source) continue;
            GSource *source = g_unix_fd_source_new(fd, G_IO_OUT | G_IO_HUP | G_IO_ERR | G_IO_NVAL);
            sel->refs++;
            pipes[i] = (PondPipe){ .sel = sel, .source = source, .fd = fd };
            g_source_set_callback(source, G_SOURCE_FUNC(wl_send_ready), &pipes[i], NULL);
            g_source_set_ready_time(source, g_get_monotonic_time() + POND_CLIP_SEND_TIMEOUT_NS / 1000);
            g_source_attach(source, NULL);
            return;
        }
    }
    close(fd);
}
