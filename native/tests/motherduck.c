// Live MotherDuck check, not part of the offline suites. It only reads from the
// service. The token arrives on stdin and must not appear in any output or file.
#define _DEFAULT_SOURCE
#include "../app/duck.h"
#include "../app/remote.h"
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static uint64_t db, a, b;

static uint32_t settle(uint64_t h) {
    assert(h);
    uint32_t code;
    while ((code = pond_remote_poll(h)) == REMOTE_BUSY) usleep(2000);
    return code;
}

static uint64_t account(bool test, const char *token) {
    return pond_remote_begin(db, test, "motherduck", "MotherDuck", "", "", "", "", "", token, "", "");
}

static void expect(uint64_t tab, const char *sql, const char *value, const char *error) {
    assert(pond_start(tab, "", sql, "", 0, false, 0, 32));
    pond_wait(tab);
    char failure[600] = {0}, cell[200] = {0};
    pond_read(tab, 0, 0, 0, failure, sizeof(failure) - 1);
    if (!*failure) pond_read(tab, 2, 0, 0, cell, sizeof(cell) - 1);
    if (error ? !strstr(failure, error) : *failure || strcmp(cell, value)) {
        fprintf(stderr, "%s\nReturned '%s' %s\n", sql, cell, failure);
        abort();
    }
}

int main(int argc, char **argv) {
    assert(argc == 2);
    setbuf(stdout, NULL);
    char token[4096] = {0}, sum[400], shown[300] = "";
    assert(fgets(token, sizeof(token), stdin));
    token[strcspn(token, "\r\n")] = 0;
    snprintf(sum, sizeof(sum), "SELECT sum(revenue)::INT FROM \"%s\".main.sales", argv[1]);
    db = pond_workspace_remote("workspace.duckdb", true);
    assert(db);
    a = pond_session(db);
    b = pond_session(db);
    expect(a, "CREATE TEMP TABLE marker AS SELECT 731 AS n; SELECT n FROM marker", "731", NULL);

    puts("Rejected token, then a corrected one");
    uint64_t h = account(false, "not-a-token");
    assert(settle(h) == REMOTE_AUTH && !pond_remote_live(h));
    pond_remote_close(h);
    h = account(true, token);
    assert(settle(h) == REMOTE_OK && !pond_remote_live(h));
    pond_remote_close(h);

    puts("Cancelled request, connection, query, join and refresh");
    h = account(false, token);
    pond_remote_cancel(h);
    assert(settle(h) == REMOTE_CANCELLED && !pond_remote_live(h));
    pond_remote_close(h);
    h = account(false, token);
    assert(settle(h) == REMOTE_OK && pond_remote_live(h));
    for (uint64_t i = 0; i < pond_remote_catalogs(h); i++) {
        char name[300] = {0};
        assert(pond_remote_catalog(h, i, name, sizeof(name) - 1) > 0);
        if (!strcmp(name, argv[1])) strcpy(shown, name);
    }
    assert(*shown);
    expect(a, sum, "225", NULL);
    char join[500];
    snprintf(join, sizeof(join), "SELECT count(*)::INT FROM \"%s\".main.sales JOIN range(10) t(k) ON i = k", argv[1]);
    expect(b, join, "10", NULL);
    assert(pond_remote_again(h, false) && settle(h) == REMOTE_OK);
    expect(b, sum, "225", NULL);

    puts("Tabs cannot read or replace the token");
    expect(a, "FROM get_md_token()", NULL, "not permitted");
    expect(a, "PRAGMA print_md_token", NULL, "not permitted");
    expect(a, "SELECT * FROM query('FROM get_' || 'md_token()')", NULL, "not available to queries");
    expect(a, "SELECT * FROM query('FROM md_access_' || 'tokens()')", NULL, "not available to queries");
    expect(a, "SET motherduck_token='other'", NULL, "locked");
    expect(a, "SET motherduck_attach_mode='workspace'", NULL, "locked");
    expect(a, "SELECT count(*)::INT FROM duckdb_settings() WHERE name = 'motherduck_token' AND value NOT LIKE '%redacted%'",
           "0", NULL);

    puts("Another account needs a new workspace. Disconnect and reconnect");
    uint64_t other = account(true, "another-token");
    assert(settle(other) == REMOTE_CONFLICT || settle(other) == REMOTE_ACCOUNT);
    pond_remote_close(other);
    assert(pond_remote_again(h, true) && settle(h) == REMOTE_OK && !pond_remote_live(h));
    pond_remote_close(h);
    expect(a, sum, NULL, "does not exist");
    expect(a, "SELECT n FROM marker", "731", NULL);
    h = account(false, "another-token");
    assert(settle(h) == REMOTE_ACCOUNT);
    pond_remote_close(h);
    h = account(false, token);
    assert(settle(h) == REMOTE_OK);
    expect(b, sum, "225", NULL);
    pond_remote_close(h);
    pond_close(a);
    pond_close(b);
    pond_close(db);
    puts("MotherDuck live checks passed");
}
