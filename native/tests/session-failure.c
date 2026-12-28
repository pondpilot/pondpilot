// Test-only Linux interposer. Observe UI-owned DuckDB connections and reject
// exactly one requested acquisition. Never change the database worker or SQL.
#define _GNU_SOURCE
#include <assert.h>
#include <dlfcn.h>
#include <duckdb.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>

static typeof(&duckdb_connect) connect_real;
static typeof(&duckdb_disconnect) disconnect_real;
static duckdb_connection slots[128];
static unsigned next;
static int log_fd;

__attribute__((constructor)) static void setup(void) {
    connect_real = dlsym(RTLD_NEXT, "duckdb_connect");
    disconnect_real = dlsym(RTLD_NEXT, "duckdb_disconnect");
    assert(connect_real && disconnect_real);
    assert(!unsetenv("LD_PRELOAD"));
    log_fd = open("leases.log", O_CREAT | O_EXCL | O_WRONLY | O_CLOEXEC, 0600);
    assert(log_fd >= 0);
}

duckdb_state duckdb_connect(duckdb_database db, duckdb_connection *out) {
    if (gettid() != getpid()) return connect_real(db, out);
    if (unlink("fail-next-session") == 0) {
        assert(dprintf(log_fd, "failed\n") > 0);
        *out = NULL;
        return DuckDBError;
    }
    duckdb_state status = connect_real(db, out);
    if (status == DuckDBSuccess) {
        assert(++next < sizeof(slots) / sizeof(slots[0]));
        slots[next] = *out;
        assert(dprintf(log_fd, "opened %u\n", next) > 0);
    }
    return status;
}

void duckdb_disconnect(duckdb_connection *conn) {
    if (gettid() == getpid() && conn && *conn) {
        for (unsigned id = 1; id <= next; ++id) {
            if (slots[id] != *conn) continue;
            slots[id] = NULL;
            assert(dprintf(log_fd, "closed %u\n", id) > 0);
            break;
        }
    }
    disconnect_real(conn);
}
