// Run through tests/warehouses.sh, against stand-ins for both services.
#define _DEFAULT_SOURCE
#include "../app/duck.h"
#include "../app/duck_bridge.h"
#include "../app/remote.h"
#include <arpa/inet.h>
#include <assert.h>
#include <poll.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>

static uint64_t db, a, b;

static uint32_t settle(uint64_t h) {
    assert(h);
    uint32_t code;
    while ((code = pond_remote_poll(h)) == REMOTE_BUSY || code == REMOTE_UNLOCKING) usleep(1000);
    return code;
}

// The same statements as remote_plan in remote_config.blood.
static uint64_t login(const char *kind, const char *port, const char *database, const char *token, bool test) {
    const bool snow = !strcmp(kind, "snowflake");
    char secret[600], attach[300], target[200];
    if (snow) snprintf(secret, sizeof(secret), "CREATE TEMPORARY SECRET pond_remote_probe IN pondpilot (TYPE snowflake, ACCOUNT 'test', "
                       "HOST 'localhost', PORT %s, PROTOCOL 'http', USER 'fake', PASSWORD $1, DATABASE '%s', WAREHOUSE 'WH')", port, database);
    else snprintf(secret, sizeof(secret), "CREATE TEMPORARY SECRET pond_remote_probe IN pondpilot (TYPE databricks, "
                  "HOST 'http://localhost:%s', WAREHOUSE_ID 'w', CATALOG '%s', TOKEN $1)", port, database);
    snprintf(attach, sizeof(attach), "ATTACH '' AS probe (TYPE %s, SECRET 'pond_remote_probe', READ_ONLY, HIDDEN true%s)", kind,
             snow ? ", enable_pushdown true" : "");
    snprintf(target, sizeof(target), "%s://localhost:%s/%s", kind, port, database);
    return pond_remote_begin(db, test, kind, "probe", target, "", "", secret, attach, token, "", "", "", 0);
}
static void expect(uint64_t tab, const char *sql, const char *value, const char *error) {
    assert(pond_start(tab, "", sql, "", 0, false, 0, 32));
    pond_wait(tab);
    char failure[900] = {0}, cell[400] = {0};
    pond_read(tab, 0, 0, 0, failure, sizeof(failure) - 1);
    if (!*failure) pond_read(tab, 2, 0, 0, cell, sizeof(cell) - 1);
    if (error ? !strstr(failure, error) : *failure || strcmp(cell, value)) {
        fprintf(stderr, "%s\nReturned '%s' %s\n", sql, cell, failure);
        abort();
    }
    assert(!strstr(failure, "pa'ss"));
}

// One line per table, the way the explorer reads them.
static uint64_t listed(uint64_t tab, uint32_t kind, const char *first) {
    uint64_t count = 0;
    for (uint64_t i = 0; i < pond_count(tab, kind); i++) {
        char name[200] = {0};
        pond_read(tab, kind, i, 0, name, sizeof(name) - 1);
        count += !strncmp(name, first, strlen(first));
    }
    return count;
}

static void describe(uint64_t tab) {
    assert(pond_describe(tab));
    pond_wait(tab);
    char failure[400] = {0};
    pond_read(tab, 0, 0, 0, failure, sizeof(failure) - 1);
    if (*failure) { fprintf(stderr, "%s\n", failure); abort(); }
}

static void column(uint64_t tab, const char *table, const char *name, const char *type, const char *flags) {
    for (uint64_t i = 0; i < pond_count(tab, 9); i++) {
        char cell[6][120] = {0};
        for (uint64_t k = 0; k < 6; k++) pond_read(tab, 9, i, k, cell[k], sizeof(cell[k]) - 1);
        if (strcmp(cell[0], table) || strcmp(cell[1], name)) continue;
        char found[4] = { cell[3][0], cell[4][0], cell[5][0], 0 };
        if (!strcmp(cell[2], type) && !strcmp(found, flags)) return;
        fprintf(stderr, "%s.%s is %s %s\n", table, name, cell[2], found);
        abort();
    }
    fprintf(stderr, "Missing column %s.%s\n", table, name);
    abort();
}

// Stands between the app and a server. Once frozen it still accepts data, as a
// server behind a lost VPN seems to, but nothing ever answers.
typedef struct {
    int listener, port, target;
    atomic_bool frozen, stop;
    pthread_t thread;
} Relay;

static void *relay(void *arg) {
    Relay *r = arg;
    struct pollfd fds[65] = {{ .fd = r->listener, .events = POLLIN }};
    int count = 1;
    while (!atomic_load(&r->stop)) {
        if (atomic_load(&r->frozen)) { usleep(1000); continue; }
        poll(fds, (nfds_t)count, 2);
        if (fds[0].revents && count < 64) {
            struct sockaddr_in to = { .sin_family = AF_INET, .sin_port = htons((uint16_t)r->target), .sin_addr.s_addr = htonl(INADDR_LOOPBACK) };
            fds[count] = (struct pollfd){ accept(r->listener, NULL, NULL), POLLIN, 0 };
            fds[count + 1] = (struct pollfd){ socket(AF_INET, SOCK_STREAM, 0), POLLIN, 0 };
            assert(!connect(fds[count + 1].fd, (struct sockaddr *)&to, sizeof(to)));
            count += 2;
        }
        for (int i = 1; i < count; i++) {
            if (!fds[i].revents || fds[i].fd < 0) continue;
            char data[16384];
            const int other = i % 2 ? i + 1 : i - 1;
            ssize_t n = recv(fds[i].fd, data, sizeof(data), 0);
            if (n > 0 && send(fds[other].fd, data, (size_t)n, MSG_NOSIGNAL) == n) continue;
            close(fds[i].fd);
            close(fds[other].fd);
            fds[i].fd = fds[other].fd = -1;
        }
    }
    for (int i = 0; i < count; i++) if (fds[i].fd >= 0) close(fds[i].fd);
    return NULL;
}

static double seconds(void) {
    struct timespec now;
    clock_gettime(CLOCK_MONOTONIC, &now);
    return (double)now.tv_sec + (double)now.tv_nsec / 1e9;
}

static void quick(const char *what, double since) {
    const double spent = seconds() - since;
    printf("  %s: %.0f ms\n", what, spent * 1000);
    if (spent > 2) { fprintf(stderr, "%s waited for the server\n", what); abort(); }
}


static void reads(const char *kind, const char *port) {
    const bool snow = !strcmp(kind, "snowflake");
    uint64_t h = login(kind, port, snow ? "SHOP" : "main", snow ? "snow" : "token", false);
    uint32_t code = settle(h);
    if (code != REMOTE_OK) { fprintf(stderr, "%s returned %u\n", kind, code); abort(); }
    expect(a, "SELECT current_setting('enable_external_access')", "false", NULL);
    describe(b);
    const char *orders = snow ? "\"probe\".\"SALES\".\"ORDERS\"" : "\"probe\".\"sales\".\"orders\"";
    assert(listed(b, 4, orders) == 1 && listed(b, 4, "\"probe\".") >= (snow ? 2u : 4u));
    column(b, orders, snow ? "AMOUNT" : "amount", snow ? "DECIMAL(12,2)" : "DECIMAL(10,2)", "fff");
    expect(a, "SELECT count(*) FROM probe.sales.orders", snow ? "2" : "3", NULL);
    expect(a, "SELECT amount::VARCHAR FROM probe.sales.orders WHERE id = 2", snow ? "20.25" : "20.00", NULL);
    expect(a, "CREATE OR REPLACE TABLE pondpilot.main.names AS SELECT 2 AS id, 'two' AS label; "
              "SELECT label || amount FROM names JOIN probe.sales.orders USING (id)", snow ? "two20.25" : "two20.00", NULL);

    // Each query function reads, and refuses everything else.
    const char *call = snow ? "SELECT * FROM snowflake_query('%s', 'probe')" : "SELECT * FROM databricks_query('probe', '%s')";
    const char *const writes[] = {
        "CREATE TABLE %ssales.sneaky(i INT)", "DROP TABLE %ssales.orders", "WITH x AS (SELECT 1) SELECT 1",
        "SELECT 1; DROP TABLE %ssales.orders", "/* SELECT */ DROP TABLE %ssales.orders", "-- x\nSELECT 1", "SELECT 1 ->> DROP TABLE x",
        "selection", "", ";",
    };
    char text[300], sql[400];
    snprintf(sql, sizeof(sql), call, "  select 7 AS n ; ");
    expect(a, sql, "7", NULL);
    for (size_t i = 0; i < sizeof(writes) / sizeof(*writes); i++) {
        snprintf(text, sizeof(text), writes[i], snow ? "SHOP." : "main.");
        snprintf(sql, sizeof(sql), call, text);
        expect(a, sql, NULL, "only reads from");
    }
    expect(a, "DELETE FROM probe.sales.orders", NULL, "");
    if (!snow) expect(a, "CALL databricks_execute('probe', 'DROP TABLE main.sales.orders')", NULL, "disabled");
    expect(a, "SELECT count(*) FROM probe.sales.orders", snow ? "2" : "3", NULL);

    assert(pond_remote_again(h, false) && settle(h) == REMOTE_OK);
    expect(a, "SELECT count(*) FROM probe.sales.orders", snow ? "2" : "3", NULL);
    assert(pond_remote_again(h, true) && settle(h) == REMOTE_OK && !pond_remote_live(h));
    pond_remote_close(h);
    describe(b);
    assert(!listed(b, 4, "\"probe\"."));
    expect(a, "SELECT 1 FROM probe.sales.orders", NULL, "probe");
    // Connecting again finds the guard in place.
    h = login(kind, port, snow ? "SHOP" : "main", snow ? "snow" : "token", false);
    assert(settle(h) == REMOTE_OK);
    snprintf(sql, sizeof(sql), call, "DROP TABLE x");
    expect(a, sql, NULL, "only reads from");
    pond_remote_close(h);
}

static void freezes(const char *kind, const char *port) {
    const bool snow = !strcmp(kind, "snowflake");
    // It outlives this function, so that nothing here can end by itself.
    Relay *r = calloc(1, sizeof(*r));
    assert(r);
    r->listener = socket(AF_INET, SOCK_STREAM, 0);
    r->target = atoi(port);
    struct sockaddr_in at = { .sin_family = AF_INET, .sin_addr.s_addr = htonl(INADDR_LOOPBACK) };
    socklen_t size = sizeof(at);
    assert(!bind(r->listener, (struct sockaddr *)&at, sizeof(at)) && !listen(r->listener, 16));
    assert(!getsockname(r->listener, (struct sockaddr *)&at, &size));
    assert(!pthread_create(&r->thread, NULL, relay, r));
    char local[8];
    snprintf(local, sizeof(local), "%d", ntohs(at.sin_port));
    uint64_t h = login(kind, local, snow ? "SHOP" : "main", snow ? "snow" : "token", false);
    assert(settle(h) == REMOTE_OK);
    atomic_store(&r->frozen, true);
    assert(pond_start(a, "", "SELECT sum(amount) FROM probe.sales.orders", "", 0, false, 0, 32));
    double since = seconds();
    expect(b, "CREATE OR REPLACE TABLE pondpilot.main.mine AS SELECT 5 AS i; SELECT i FROM mine", "5", NULL);
    describe(b);
    quick("Local work and the list of tables", since);
    since = seconds();
    pond_cancel(a);
    while (!pond_ready(a) && !pond_stuck(a) && seconds() - since < 20) usleep(1000);
    printf("  Cancel: %.0f ms, %s\n", (seconds() - since) * 1000, pond_stuck(a) ? "left to itself" : "ended");
    assert(seconds() - since < 6);
    since = seconds();
    pond_close(a);
    quick("Give up that tab", since);
    a = pond_session(db);
    expect(a, "SELECT i FROM mine", "5", NULL);
    since = seconds();
    pond_remote_close(h);
    printf("  Close the connection: %.0f ms\n", (seconds() - since) * 1000);
    assert(seconds() - since < 5);
    h = login(kind, local, snow ? "SHOP" : "main", snow ? "snow" : "token", false);
    usleep(300000);
    since = seconds();
    pond_remote_close(h);
    printf("  Quit while connecting: %.0f ms\n", (seconds() - since) * 1000);
    assert(seconds() - since < 5);
}

int main(int argc, char **argv) {
    assert(argc == 3);
    setbuf(stdout, NULL);
    db = pond_workspace("workspace.duckdb");
    assert(db);
    a = pond_session(db);
    b = pond_session(db);
    puts("An address where nothing answers, and a name that does not exist");
    const char *kinds[] = {"databricks", "snowflake"};
    for (int i = 0; i < 2; i++) {
        double since = seconds();
        uint64_t h = login(kinds[i], "1", "main", "x", true);
        assert(settle(h) == REMOTE_NETWORK);
        pond_remote_close(h);
        quick(kinds[i], since);
    }
    for (int i = 0; i < 2; i++) {
        printf("%s: tables, reads, joins, the guard and refresh\n", kinds[i]);
        reads(kinds[i], argv[1 + i]);
    }
    for (int i = 0; i < 2; i++) {
        printf("%s: a server that stops answering\n", kinds[i]);
        freezes(kinds[i], argv[1 + i]);
    }
    pond_close(a);
    pond_close(b);
    pond_close(db);
    puts("Left with work that never ended");
    pond_leave(0);
    return 0;
}
