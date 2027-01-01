// Loaded only in the Linux workspace fixture's own child process. Stop at a
// real publication boundary so a sleep or slow filesystem cannot move the test
// to the other side of a write. The test arms it after earlier writes settle.
#define _GNU_SOURCE
#include <assert.h>
#include <dlfcn.h>
#include <errno.h>
#include <limits.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static typeof(&renameat) publish;
static typeof(&rename) move_file;
static typeof(&fdatasync) sync_data;
static const char *target;

__attribute__((constructor)) static void setup(void) {
    publish = dlsym(RTLD_NEXT, "renameat");
    move_file = dlsym(RTLD_NEXT, "rename");
    sync_data = dlsym(RTLD_NEXT, "fdatasync");
    assert(publish && move_file && sync_data && !unsetenv("LD_PRELOAD"));
    target = getenv("POND_CRASH_AT");
    assert(target && *target == '/' && strstr(target, "/state/pondpilot/"));
}

static void interrupt(const char *path) {
    int saved = errno;
    if (!strcmp(path, target)) {
        if (!unlink("interrupt")) {
            raise(SIGKILL);
            _exit(1);
        }
        // Hold the worker before its rename so a second edit and
        // another launch can arrive while the first snapshot is still on disk.
        if (!move_file("pause", "paused")) {
            for (unsigned n = 0; !access("paused", F_OK); ++n) {
                assert(n < 3000);
                usleep(10000);
            }
        }
    }
    errno = saved;
}

int renameat(int from, const char *source, int to, const char *destination) {
    // AtomicFile uses renameat. Leave a complete staging file before
    // publishing an autosave, or a published backup during migration.
    bool before = !strcmp(strrchr(target, '/') + 1, "workspace.json");
    if (before) interrupt(destination);
    int result = publish(from, source, to, destination);
    // The reset journal is published twice. The second write commits
    // the reset, before removal of the staged files.
    static bool prepared;
    if (!result && !strcmp(destination, target) &&
        !strcmp(strrchr(target, '/') + 1, "workspace.reset") && !prepared) {
        prepared = true;
        return result;
    }
    if (!result && !before) interrupt(destination);
    return result;
}

// The reset journal's existing-file moves use Fs.rename instead.
int rename(const char *source, const char *destination) {
    int result = move_file(source, destination);
    if (!result) interrupt(destination);
    return result;
}

int fdatasync(int fd) {
    int result = sync_data(fd);
    if (!result) {
        int saved = errno;
        char link[64], path[PATH_MAX];
        snprintf(link, sizeof(link), "/proc/self/fd/%d", fd);
        ssize_t n = readlink(link, path, sizeof(path) - 1);
        if (n >= 0) {
            path[n] = 0;
            interrupt(path);
        }
        errno = saved;
    }
    return result;
}
