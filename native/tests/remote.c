// Run through tests/remote.py. All endpoints and credentials are synthetic.
#define _DEFAULT_SOURCE
#include "../app/duck.h"
#include "../app/remote.h"
#include "../app/export.h"
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static uint64_t db, a, b;
static const char *port;

static void expect(uint64_t tab, uint32_t kind, uint64_t row, uint64_t col, const char *expected) {
    char value[256] = {0};
    int64_t n = pond_read(tab, kind, row, col, value, sizeof(value) - 1);
    if (n < 0 || n > 255 || strcmp(value, expected)) {
        fprintf(stderr, "Read kind %u expected '%s' but received '%s'\n", kind, expected, value);
        abort();
    }
}

static void query(uint64_t tab, const char *sql, const char *expected) {
    assert(pond_start(tab, "", sql, "", 0, false, 0, 32));
    pond_wait(tab);
    expect(tab, 0, 0, 0, "");
    expect(tab, 2, 0, 0, expected);
}

static void table(const char *name) {
    assert(pond_describe(b));
    pond_wait(b);
    expect(b, 0, 0, 0, "");
    for (uint64_t i = 0; i < pond_count(b, 4); i++) {
        char value[256] = {0};
        pond_read(b, 4, i, 1, value, 255);
        if (!strcmp(value, "probe")) {
            expect(b, 4, i, 3, name);
            return;
        }
    }
    fprintf(stderr, "Missing table %s\n", name);
    abort();
}

// Check the underlying engine, even for details deliberately hidden from scripts.
static void checked_sql(const char *sql) {
    duckdb_result result;
    assert(duckdb_query(pond_result_conn(db), sql, &result) == DuckDBSuccess);
    duckdb_data_chunk chunk = duckdb_fetch_chunk(result);
    assert(chunk && duckdb_data_chunk_get_size(chunk) == 1);
    duckdb_vector values = duckdb_data_chunk_get_vector(chunk, 0);
    assert(*(bool *)duckdb_vector_get_data(values));
    duckdb_destroy_data_chunk(&chunk);
    duckdb_destroy_result(&result);
}

static void clean(void) {
    checked_sql("SELECT current_setting('lock_configuration') AND NOT current_setting('enable_external_access') "
                "AND NOT current_setting('allow_persistent_secrets')");
    checked_sql("SELECT count(*)=0 FROM duckdb_secrets()");
    checked_sql("SELECT count(*)=0 FROM duckdb_databases() WHERE database_name='probe'");
    checked_sql("SELECT count(*)=0 FROM unnest(current_setting('allowed_paths')) AS paths(p) WHERE p LIKE '%://%'");
}

static void wait_for(uint64_t h, PondRemoteStatus wanted) {
    assert(h);
    uint32_t code;
    while ((code = pond_remote_poll(h)) == REMOTE_BUSY) usleep(2000);
    if (code != wanted) {
        fprintf(stderr, "Expected remote status %d, received %u\n", wanted, code);
        abort();
    }
}

static void online(uint64_t h) {
    wait_for(h, REMOTE_OK);
    assert(pond_remote_live(h) && pond_remote_catalogs(h) == 1);
    char name[16] = {0};
    assert(pond_remote_catalog(h, 0, name, 2) == 5 && !*name);
    assert(pond_remote_catalog(h, 0, name, sizeof(name)) == 5 && !strcmp(name, "probe"));
    assert(pond_remote_catalog(h, 1, name, sizeof(name)) == -1);
}

static void disconnect(uint64_t h) {
    assert(pond_remote_again(h, true));
    wait_for(h, REMOTE_OK);
    assert(!pond_remote_live(h));
    assert(!pond_remote_again(h, false));
    clean();
    pond_remote_close(h);
}

static uint64_t file(const char *endpoint, const char *name, bool test, bool bearer) {
    char target[256], attach[400], secret[400] = {0};
    snprintf(target, sizeof(target), "%s/%s.duckdb", endpoint, name);
    snprintf(attach, sizeof(attach), "ATTACH '%s' AS probe (READ_ONLY)", target);
    bool azure = !strncmp(name, "my-container/", strlen("my-container/"));
    if (bearer || azure) snprintf(secret, sizeof(secret),
        "CREATE TEMPORARY SECRET pond_remote_probe IN pondpilot (TYPE HTTP%s%s, SCOPE '%s')",
        bearer ? ", BEARER_TOKEN $1" : "",
        azure ? ", EXTRA_HTTP_HEADERS MAP {'x-ms-version': '2023-11-03'}" : "", target);
    return pond_remote_begin(db, test, "file", "probe", target, "", "", secret, attach, "localfixture", "", "", "", 0);
}

// Blood tests cover the provider hostname mapping. Exercise the resulting
// storage paths and headers on loopback without relying on a cloud account.
static void cloud(const char *endpoint) {
    puts("GCS and Azure Blob REST paths, anonymous and session-only bearer");
    const char *locations[] = {"test-bucket", "my-container"};
    for (size_t i = 0; i < 2; i++) {
        char name[96];
        snprintf(name, sizeof(name), "%s/reports/public", locations[i]);
        uint64_t h = file(endpoint, name, false, false);
        online(h);
        query(a, "SELECT sum(revenue) FROM probe.main.sales", "225");
        disconnect(h);
        snprintf(name, sizeof(name), "%s/reports/private", locations[i]);
        h = file(endpoint, name, true, false);
        wait_for(h, REMOTE_AUTH);
        pond_remote_close(h);
        clean();
        h = file(endpoint, name, false, true);
        online(h);
        query(b, "SELECT sum(revenue) FROM probe.main.sales", "225");
        disconnect(h);
    }
}

// DuckDB opens the .wal file without a client transaction. An older snapshot
// in another tab must neither hide a new credential nor keep a dropped one.
static void concurrent(const char *endpoint) {
    puts("Connect and disconnect while another tab holds a transaction");
    duckdb_connection other = pond_result_conn(b);
    const char *pin = "BEGIN; SELECT count(*) FROM duckdb_secrets()";
    assert(!duckdb_query(other, pin, NULL));
    uint64_t h = file(endpoint, "private", false, true);
    online(h);
    assert(!duckdb_query(other, "ROLLBACK", NULL));
    disconnect(h);
    h = file(endpoint, "shared", false, true);
    online(h);
    assert(!duckdb_query(other, pin, NULL));
    assert(pond_remote_again(h, true));
    wait_for(h, REMOTE_OK);
    pond_remote_close(h);
    h = file(endpoint, "shared", false, false);
    online(h);
    assert(!duckdb_query(other, "ROLLBACK", NULL));
    disconnect(h);
}

static void files(const char *endpoint, const char *tls) {
    puts("HTTP test, protected file, joins in two tabs and reconnect");
    // The fixture sets every common proxy spelling, even for loopback. Verify
    // the settings on the locked workspace before the first bearer request.
    checked_sql("SELECT current_setting('http_proxy')='' AND current_setting('http_proxy_username')='' "
                "AND current_setting('http_proxy_password')='' AND NOT current_setting('enable_global_s3_configuration')");
    uint64_t h = file(endpoint, "private", true, true);
    wait_for(h, REMOTE_OK);
    assert(!pond_remote_live(h));
    clean();
    pond_remote_close(h);
    for (int i = 0; i < 2; i++) {
        h = file(endpoint, "private", false, true);
        online(h);
        table("sales");
        query(a, "USE probe; SELECT sum(revenue) FROM probe.main.sales", "225");
        query(b, "SELECT sum(revenue) FROM probe.main.sales JOIN pondpilot.main.local_items USING(i)", "15");
        assert(pond_remote_again(h, false));
        assert(!pond_remote_again(h, true));
        online(h);
        checked_sql("SELECT sum(revenue)=225 FROM probe.main.sales");
        disconnect(h);
        // Grid snapshots on both tabs survive the detach.
        expect(a, 2, 0, 0, "225");
        expect(b, 2, 0, 0, "15");
        query(a, "USE pondpilot; SELECT 1", "1");
    }
    puts("Refresh loads new metadata and drops a rejected session");
    h = file(endpoint, "changed", false, false);
    online(h);
    table("sales");
    query(a, "SELECT sum(revenue) FROM probe.main.sales", "225");
    assert(pond_remote_again(h, false));
    online(h);
    table("news");
    // Existing snapshots survive refresh. New queries see the updated file.
    expect(a, 2, 0, 0, "225");
    query(b, "SELECT revision FROM probe.main.news", "23");
    disconnect(h);
    h = file(endpoint, "expires", false, true);
    online(h);
    query(a, "SELECT sum(revenue) FROM probe.main.sales", "225");
    assert(pond_remote_again(h, false));
    wait_for(h, REMOTE_AUTH);
    assert(!pond_remote_live(h));
    assert(!pond_remote_again(h, false));
    clean();
    pond_remote_close(h);
    puts("Collision, TLS, denied access and cancellation");
    assert(!duckdb_query(pond_result_conn(db), "ATTACH ':memory:' AS probe", NULL));
    h = file(endpoint, "sales", false, false);
    wait_for(h, REMOTE_CONFLICT);
    pond_remote_close(h);
    assert(!duckdb_query(pond_result_conn(db), "DETACH probe", NULL));
    clean();
    h = file(tls, "sales", true, false);
    wait_for(h, REMOTE_CERTIFICATE);
    pond_remote_close(h);
    clean();
    h = file(endpoint, "denied", false, true);
    wait_for(h, REMOTE_AUTH);
    clean();
    pond_remote_close(h);
    h = file(endpoint, "missing403", false, true);
    wait_for(h, REMOTE_FORMAT);
    clean();
    pond_remote_close(h);
    h = file(endpoint, "slow", false, false);
    usleep(100000);
    assert(pond_remote_poll(h) == REMOTE_BUSY);
    query(b, "SELECT 123", "123");
    pond_remote_cancel(h);
    wait_for(h, REMOTE_CANCELLED);
    assert(!pond_remote_live(h));
    clean();
    pond_remote_close(h);
    h = file(endpoint, "sales", false, false);
    pond_remote_close(h);
    clean();
}

static void flat(const char *endpoint) {
    puts("Direct CSV and JSON, path proxy and signed S3-compatible Parquet");
    const char *paths[] = {"/data/numbers.csv", "/proxy-path/https/files.example.com/data.csv", "/data/numbers.json"};
    for (int i = 0; i < 3; i++) {
        const char *reader = i == 2 ? "read_json_auto" : "read_csv_auto";
        char url[256], sql[400];
        snprintf(url, sizeof(url), "%s%s", endpoint, paths[i]);
        snprintf(sql, sizeof(sql), "CREATE VIEW probe.main.data AS SELECT * FROM %s('%s')", reader, url);
        uint64_t h = pond_remote_begin(db, false, "flat", "probe", url, "", "", "", sql, "", "", "", "", 0);
        online(h);
        table("data");
        query(a, "SELECT sum(number) FROM probe.main.data", "15");
        assert(pond_remote_again(h, false));
        online(h);
        checked_sql("SELECT sum(number)=15 FROM probe.main.data");
        disconnect(h);
        snprintf(sql, sizeof(sql), "SELECT * FROM %s('%s')", reader, url);
        duckdb_result denied;
        assert(duckdb_query(pond_result_conn(db), sql, &denied) == DuckDBError);
        assert(duckdb_result_error_type(&denied) == DUCKDB_ERROR_PERMISSION);
        duckdb_destroy_result(&denied);
    }
    char secret[400];
    snprintf(secret, sizeof(secret), "CREATE TEMPORARY SECRET pond_remote_probe IN pondpilot (TYPE S3, REGION 'us-east-1', "
             "KEY_ID $1, SECRET $2, SESSION_TOKEN $3, ENDPOINT '127.0.0.1:%s', URL_STYLE 'path', USE_SSL false, "
             "SCOPE 's3://test-bucket/data.parquet')", port);
    uint64_t h = pond_remote_begin(db, false, "flat", "probe", "s3://test-bucket/data.parquet", "", "", secret,
        "CREATE VIEW probe.main.data AS SELECT * FROM read_parquet('s3://test-bucket/data.parquet')",
        "fakeid", "fakekey", "session-key", "", 0);
    online(h);
    query(b, "SELECT sum(revenue) FROM probe.main.data", "90");
    assert(pond_remote_again(h, false));
    online(h);
    checked_sql("SELECT sum(revenue)=90 FROM probe.main.data");
    disconnect(h);
    snprintf(secret, sizeof(secret), "CREATE TEMPORARY SECRET pond_remote_probe IN pondpilot (TYPE S3, REGION 'us-east-1', "
             "ENDPOINT '127.0.0.1:%s', URL_STYLE 'path', USE_SSL false, SCOPE 's3://test-bucket/public.duckdb')", port);
    h = pond_remote_begin(db, false, "file", "probe", "s3://test-bucket/public.duckdb", "", "", secret,
        "ATTACH 's3://test-bucket/public.duckdb' AS probe (READ_ONLY)", "", "", "", "", 0);
    online(h);
    table("sales");
    query(a, "SELECT sum(revenue) FROM probe.main.sales", "225");
    disconnect(h);
}

static void ducklake(const char *endpoint) {
    puts("DuckLake catalog with external data");
    char url[256], storage[300], sql[800];
    snprintf(url, sizeof(url), "%s/lake.ducklake", endpoint);
    snprintf(storage, sizeof(storage), "%s.files/", url);
    snprintf(sql, sizeof(sql), "ATTACH 'ducklake:%s' AS probe (READ_ONLY, DATA_PATH '%s', OVERRIDE_DATA_PATH true)",
             url, storage);
    uint64_t h = pond_remote_begin(db, false, "ducklake", "probe", url, storage, "", "", sql, "", "", "", "", 0);
    online(h);
    table("items");
    query(a, "SELECT sum(revenue) FROM probe.main.items", "225");
    assert(pond_remote_again(h, false));
    online(h);
    checked_sql("SELECT sum(revenue)=225 FROM probe.main.items");
    disconnect(h);
}

static void iceberg(const char *endpoint) {
    puts("Iceberg anonymous, bearer, OAuth2 and SigV4 with Avro manifests");
    const char *modes[] = {"AUTHORIZATION_TYPE 'none'", "SECRET 'pond_remote_probe'", "SECRET 'pond_remote_probe'",
        "SECRET 'pond_remote_probe', AUTHORIZATION_TYPE 'sigv4', SIGV4_SERVICE 'execute-api', SIGV4_REGION 'us-east-1'"};
    const char *options[] = {"", "TYPE ICEBERG, TOKEN $1",
        "TYPE ICEBERG, CLIENT_ID $1, CLIENT_SECRET $2, OAUTH2_SERVER_URI '%s/v1/oauth/tokens'",
        "TYPE S3, KEY_ID $1, SECRET $2, REGION 'us-east-1', SCOPE '%s'"};
    char storage[256], oauth[256], sql[600];
    snprintf(storage, sizeof(storage), "%s/data/", endpoint);
    snprintf(oauth, sizeof(oauth), "%s/v1/oauth/tokens", endpoint);
    snprintf(sql, sizeof(sql), "ATTACH 'warehouse' AS probe (TYPE ICEBERG, URI '%s', %s, READ_ONLY)", endpoint, modes[0]);
    uint64_t browse = pond_remote_begin(db, false, "iceberg", "probe", endpoint, "", "", "", sql, "", "", "", "", 0);
    online(browse);
    table("orders");
    assert(duckdb_query(pond_result_conn(db), "SELECT * FROM probe.sales.orders", NULL) == DuckDBError);
    disconnect(browse);
    uint64_t denied = pond_remote_begin(db, true, "iceberg", "probe", endpoint, "s3://other/", "", "", sql, "", "", "", "", 0);
    wait_for(denied, REMOTE_STORAGE);
    clean();
    pond_remote_close(denied);
    for (int i = 0; i < 4; i++) {
        char fields[400], secret[500] = {0};
        snprintf(fields, sizeof(fields), options[i], endpoint);
        if (i) snprintf(secret, sizeof(secret), "CREATE TEMPORARY SECRET pond_remote_probe IN pondpilot (%s)", fields);
        snprintf(sql, sizeof(sql), "ATTACH 'warehouse' AS probe (TYPE ICEBERG, URI '%s', %s, READ_ONLY)", endpoint, modes[i]);
        uint64_t h = pond_remote_begin(db, false, "iceberg", "probe", endpoint, storage, i == 2 ? oauth : "",
                                       secret, sql, "localfixture", "secret", "", "", 0);
        online(h);
        if (i == 2) sleep(2); // Let the OAuth grant expire before the next read.
        table("orders");
        query(b, "SELECT sum(revenue) FROM probe.sales.orders", "90");
        assert(pond_remote_again(h, false));
        online(h);
        checked_sql("SELECT sum(revenue)=90 FROM probe.sales.orders");
        disconnect(h);
    }
    puts("OAuth refresh asks for one new grant and clears the rejected session");
    snprintf(oauth, sizeof(oauth), "%s/v1/oauth/limited", endpoint);
    char limited[512];
    snprintf(limited, sizeof(limited), "CREATE TEMPORARY SECRET pond_remote_probe IN pondpilot (TYPE ICEBERG, "
        "CLIENT_ID $1, CLIENT_SECRET $2, OAUTH2_SERVER_URI '%s')", oauth);
    snprintf(sql, sizeof(sql), "ATTACH 'warehouse' AS probe (TYPE ICEBERG, URI '%s', %s, READ_ONLY)", endpoint, modes[2]);
    uint64_t h = pond_remote_begin(db, false, "iceberg", "probe", endpoint, storage, oauth,
                                   limited, sql, "localfixture", "secret", "", "", 0);
    online(h);
    sleep(5);  // The grant lasts four seconds.
    assert(pond_remote_again(h, false));
    wait_for(h, REMOTE_AUTH);
    assert(!pond_remote_live(h));
    clean();
    pond_remote_close(h);

    // The grant is fetched inside CREATE SECRET. The statement can store the
    // secret and still report the interrupt.
    puts("Cancelling an OAuth grant leaves no credential and allows a retry");
    snprintf(oauth, sizeof(oauth), "%s/v1/oauth/slow", endpoint);
    snprintf(limited, sizeof(limited), "CREATE TEMPORARY SECRET pond_remote_probe IN pondpilot (TYPE ICEBERG, "
        "CLIENT_ID $1, CLIENT_SECRET $2, OAUTH2_SERVER_URI '%s')", oauth);
    h = pond_remote_begin(db, false, "iceberg", "probe", endpoint, storage, oauth,
                          limited, sql, "localfixture", "secret", "", "", 0);
    usleep(150000);
    assert(pond_remote_poll(h) == REMOTE_BUSY);
    pond_remote_cancel(h);
    wait_for(h, REMOTE_CANCELLED);
    clean();
    pond_remote_close(h);
    h = pond_remote_begin(db, false, "iceberg", "probe", endpoint, storage, oauth,
                          limited, sql, "localfixture", "secret", "", "", 0);
    online(h);
    // A name collision must not remove the credential of the live connection.
    uint64_t taken = pond_remote_begin(db, true, "iceberg", "probe", endpoint, storage, oauth,
                                       limited, sql, "localfixture", "secret", "", "", 0);
    wait_for(taken, REMOTE_CONFLICT);
    pond_remote_close(taken);
    checked_sql("SELECT count(*)=1 FROM duckdb_secrets()");
    disconnect(h);

    puts("Iceberg catalog rejection with an unexpired grant, missing catalog and server failure");
    snprintf(oauth, sizeof(oauth), "%s/v1/oauth/current", endpoint);
    snprintf(limited, sizeof(limited), "CREATE TEMPORARY SECRET pond_remote_probe IN pondpilot (TYPE ICEBERG, "
        "CLIENT_ID $1, CLIENT_SECRET $2, OAUTH2_SERVER_URI '%s')", oauth);
    const struct { int reply; PondRemoteStatus expected; } cases[] = {
        {403, REMOTE_AUTH}, {401, REMOTE_AUTH}, {404, REMOTE_FORMAT}, {500, REMOTE_NETWORK},
    };
    for (size_t i = 0; i < sizeof(cases) / sizeof(cases[0]); i++) {
        h = pond_remote_begin(db, false, "iceberg", "probe", endpoint, storage, oauth,
                              limited, sql, "localfixture", "secret", "", "", 0);
        online(h);
        query(b, "SELECT sum(revenue) FROM probe.sales.orders", "90");
        FILE *flag = fopen("catalog-reply", "w");
        assert(flag && fprintf(flag, "%d", cases[i].reply) == 3 && fclose(flag) == 0);
        assert(pond_remote_again(h, false));
        wait_for(h, cases[i].expected);
        assert(!pond_remote_live(h) && !pond_remote_again(h, false));
        clean();
        pond_remote_close(h);
        assert(remove("catalog-reply") == 0);
    }
}

static void quack(const char *qp) {
    puts("Quack local server and session token");
    char url[256], secret[400], sql[400];
    snprintf(url, sizeof(url), "http://127.0.0.1:%s/quack", qp);
    snprintf(secret, sizeof(secret), "CREATE TEMPORARY SECRET pond_remote_probe IN pondpilot (TYPE QUACK, TOKEN $1, SCOPE 'quack:127.0.0.1:%s')", qp);
    snprintf(sql, sizeof(sql), "ATTACH 'quack:127.0.0.1:%s' AS probe (DISABLE_SSL true)", qp);
    uint64_t wrong = pond_remote_begin(db, false, "quack", "probe", url, "", "", secret, sql, "wrong", "", "", "", 0);
    wait_for(wrong, REMOTE_AUTH);
    clean();
    pond_remote_close(wrong);
    uint64_t h = pond_remote_begin(db, false, "quack", "probe", url, "", "", secret, sql, "localfixture", "", "", "", 0);
    online(h);
    table("items");
    query(a, "SELECT sum(revenue) FROM probe.main.items", "225");
    assert(pond_remote_again(h, false));
    online(h);
    checked_sql("SELECT sum(revenue)=225 FROM probe.main.items");
    char target[256], attach[400];
    snprintf(target, sizeof(target), "http://127.0.0.1:%s/sales.duckdb", port);
    snprintf(attach, sizeof(attach), "ATTACH '%s' AS finance (READ_ONLY)", target);
    uint64_t other = pond_remote_begin(db, false, "file", "finance", target, "", "", "", attach, "", "", "", "", 0);
    wait_for(other, REMOTE_OK);
    query(a, "SELECT count(*) FROM (SELECT * FROM probe.main.items EXCEPT SELECT * FROM finance.main.sales)", "0");
    query(b, "SELECT sum(q.revenue) AS total FROM probe.main.items q JOIN finance.main.sales r USING(i)", "225");
    pond_remote_close(other);
    // The result snapshot remains exportable even after detaching one input.
    uint64_t job = pond_export_start(b, "csv", "remote.csv", ",", "", true, false, false, false, NULL, 0, NULL, 0);
    assert(job);
    pond_export_wait(job);
    assert(pond_export_status(job) == 1 && pond_export_rows(job) == 1);
    pond_export_finish(job);
    query(b, "SELECT count(*) FROM probe.main.items", "10");
    disconnect(h);
}

int main(int argc, char **argv) {
    assert(argc == 4);
    setbuf(stdout, NULL);
    port = argv[1];
    char endpoint[128], tls[128];
    snprintf(endpoint, sizeof(endpoint), "http://127.0.0.1:%s", port);
    snprintf(tls, sizeof(tls), "https://127.0.0.1:%s", argv[2]);
    db = pond_workspace("workspace.duckdb");
    assert(db);
    a = pond_session(db);
    b = pond_session(db);
    assert(a && b);
    assert(!duckdb_query(pond_result_conn(db), "CREATE TABLE pondpilot.main.local_items AS SELECT * FROM (VALUES (1), (2)) v(i)", NULL));
    clean();
    concurrent(endpoint);
    files(endpoint, tls);
    cloud(endpoint);
    flat(endpoint);
    ducklake(endpoint);
    iceberg(endpoint);
    quack(argv[3]);
    // Without its extension a connector stops before it contacts anyone.
    char *extensions = strdup(getenv("POND_DUCKDB_EXTENSIONS")), *data = strdup(getenv("XDG_DATA_HOME") ?: "");
    assert(!setenv("POND_DUCKDB_EXTENSIONS", "/nonexistent", 1) && !setenv("XDG_DATA_HOME", "/nonexistent", 1));
    uint64_t md = pond_remote_begin(db, true, "motherduck", "probe", "", "", "",
        "", "", "fake", "", "", "", 0);
    wait_for(md, REMOTE_MOTHERDUCK);
    pond_remote_close(md);
    setenv("POND_DUCKDB_EXTENSIONS", extensions, 1);
    if (*data) setenv("XDG_DATA_HOME", data, 1); else unsetenv("XDG_DATA_HOME");
    free(extensions);
    free(data);
    clean();
    uint64_t h = file(endpoint, "private", false, true);
    online(h);
    pond_remote_close(h);
    pond_close(a);
    pond_close(b);
    pond_close(db);
    db = pond_workspace("workspace.duckdb");
    assert(db);
    clean();
    query(db, "SELECT count(*) FROM pondpilot.main.local_items", "2");
    pond_close(db);
    puts("Offline workspace reopened without sessions or credentials");
}
