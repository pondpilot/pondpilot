#define _GNU_SOURCE
#include <assert.h>
#include <inttypes.h>
#include <unistd.h>
#include "../app/duck.c"
#include "../.blood/readstat.h"

static void wait_for_query(uint64_t id) {
    int polls = 10000;
    // DuckDB's CSV detector scans each candidate dialect. The 17 MiB and
    // 21 MiB fields take 4 s on a free machine, up to 14 s on a slow one and
    // about 40 s and 70 s under TSan. The callers still limit the whole test.
    const char *path = ((Query *)(uintptr_t)id)->path;
    struct stat st;
    if (path && *path && !stat(path, &st) && st.st_size > 16 * 1024 * 1024) polls = 120000;
    for (int i = 0; i < polls && !pond_ready(id); ++i) usleep(1000);
    assert(pond_ready(id));
}

static void expect(uint64_t id, int kind, int row, int col, const char *want) {
    char buf[2049] = {0};
    int64_t n = pond_read(id, kind, row, col, buf, sizeof(buf) - 1);
    if (n < 0 || strcmp(want, buf)) {
        if (id && ((Query *)(uintptr_t)id)->sql)
            fprintf(stderr, "After SQL: %.140s\n", ((Query *)(uintptr_t)id)->sql);
        fprintf(stderr, "expected '%s', got '%s' (%" PRId64 ")\n", want, buf, n);
        abort();
    }
}

static uint64_t run(const char *path, const char *sql) {
    uint64_t id = pond_open();
    assert(pond_start(id, path, sql, "", 0, false, 0, 12));
    wait_for_query(id);
    return id;
}

static void finished(uint64_t id) {
    wait_for_query(id);
    expect(id, 0, 0, 0, "");
}

static void submit(uint64_t id, const char *sql) {
    assert(pond_start(id, "", sql, "", 0, false, 0, 12));
    finished(id);
}

static void failed(uint64_t id, const char *message) {
    wait_for_query(id);
    char error[4097] = {0};
    if (pond_read(id, 0, 0, 0, error, sizeof(error) - 1) <= 0 || !strstr(error, message)) {
        fprintf(stderr, "expected error containing '%s', got '%s'\n", message, error);
        abort();
    }
}

static void rejects(uint64_t id, const char *sql, const char *message) {
    assert(pond_start(id, "", sql, "", 0, false, 0, 12));
    failed(id, message);
}

static void test_workspace(const char *base) {
    char *path = format("%s.workspace", base);
    uint64_t db = pond_workspace(path);
    uint64_t a = pond_session(db), b = pond_session(db);
    assert(db && a && b && pond_protected_path(a, path));
    const char *extensions[] = {"excel", "httpfs", "avro", "iceberg", "quack", "ducklake"};
    for (size_t i = 0; i < sizeof(extensions) / sizeof(*extensions); i++) assert(pond_remote_load(a, extensions[i]));
    // Nothing loads until a connection needs it, and SQL can't ask for it.
    assert(!(((Query *)(uintptr_t)b)->workspace->extensions >> 5));
    rejects(b, "LOAD sqlite_scanner", "not permitted");
    assert(!pond_remote_load(b, "spatial") && !pond_plugin_installed("spatial") && !pond_plugin_bytes("spatial"));
    submit(a, "SELECT current_setting('enable_server_cert_verification'), "
              "current_setting('allow_persistent_secrets'), current_setting('enable_external_access'), "
              "current_setting('http_proxy')='', current_setting('http_proxy_username')='', "
              "current_setting('http_proxy_password')='', current_setting('enable_global_s3_configuration')");
    expect(a, 2, 0, 0, "true");
    expect(a, 2, 0, 1, "false");
    expect(a, 2, 0, 2, "false");
    for (int i = 3; i <= 5; ++i) expect(a, 2, 0, i, "true");
    expect(a, 2, 0, 6, "false");
    rejects(a, "SET http_proxy='http://127.0.0.1:12345'", "locked");

    submit(a, "CREATE TABLE parent(i INTEGER PRIMARY KEY); CREATE TABLE child(j INTEGER REFERENCES parent(i)); "
              "INSERT INTO parent VALUES (1); SELECT i FROM parent");
    expect(a, 2, 0, 0, "1");
    assert(pond_describe(db));
    finished(db);
    assert(pond_count(db, 10) == 1);
    expect(db, 10, 0, 0, "\"pondpilot\".\"main\".\"child\"");
    expect(db, 10, 0, 1, "j");
    expect(db, 10, 0, 2, "\"pondpilot\".\"main\".\"parent\"");
    expect(db, 10, 0, 3, "i");
    expect(db, 9, 1, 3, "true");
    expect(db, 9, 1, 4, "true");
    expect(db, 9, 1, 5, "false");

    // A composite UNIQUE constraint does not make either member unique.
    submit(a, "CREATE TABLE person(email VARCHAR UNIQUE, first_name VARCHAR, last_name VARCHAR, "
              "UNIQUE(first_name, last_name)); SELECT * FROM person");
    assert(pond_describe(db));
    finished(db);
    expect(db, 9, 2, 1, "email");
    expect(db, 9, 2, 3, "false");
    expect(db, 9, 2, 4, "false");
    expect(db, 9, 2, 5, "true");
    expect(db, 9, 3, 5, "false");
    expect(db, 9, 4, 5, "false");
    submit(a, "DROP TABLE person; SELECT 1");

    submit(a, "CREATE TEMP TABLE same_name AS SELECT 10 x; SET VARIABLE v = 7; SELECT * FROM same_name");
    rejects(b, "SELECT * FROM same_name", "does not exist");
    submit(b, "CREATE TEMP TABLE same_name AS SELECT 20 x; SET VARIABLE v = 13; SELECT x + getvariable('v') FROM same_name");
    expect(b, 2, 0, 0, "33");
    submit(a, "SELECT x + getvariable('v') FROM same_name");
    expect(a, 2, 0, 0, "17");
    submit(a, "RESET VARIABLE v; SELECT getvariable('v')");
    assert(pond_read(a, 2, 0, 0, NULL, 0) == -1);

    // A failing final read must not commit earlier DML. USE splits the batch.
    rejects(a, "INSERT INTO parent VALUES (2); SELECT '🦆;';\n-- comment;\nSELECT * FROM missing_table",
            "Line 3, statement 3");
    submit(b, "SELECT count(*) FROM parent");
    expect(b, 2, 0, 0, "1");
    rejects(a, "INSERT INTO parent VALUES (2); USE memory; INSERT INTO pondpilot.main.parent VALUES (3); "
               "SELECT * FROM missing_table", "statement 4");
    submit(b, "SELECT sum(i) FROM parent");
    expect(b, 2, 0, 0, "3");
    rejects(a, "CHECKPOINT; INSERT INTO pondpilot.main.parent VALUES (7)", "CHECKPOINT separately");
    rejects(a, "INSERT INTO pondpilot.main.parent VALUES (9); USE pondpilot; COPY parent TO 'forbidden'",
            "not permitted");
    submit(a, "USE memory; CREATE SCHEMA s1; CREATE SCHEMA s2; "
              "CREATE TABLE s2.search_path_probe AS SELECT 7 AS value; "
              "SET search_path='s1,s2'; SELECT * FROM search_path_probe");
    expect(a, 2, 0, 0, "7");
    expect(a, 7, 0, 0, "memory");
    expect(a, 7, 0, 1, "s1");
    expect(a, 7, 0, 2, "memory.s1,memory.s2");
    assert(pond_restore(b, "memory", "s1", "memory.s1,memory.s2"));
    submit(b, "SELECT * FROM search_path_probe");
    expect(b, 2, 0, 0, "7");
    submit(b, "USE pondpilot.main; ATTACH ':memory:' AS other; USE other; CREATE TABLE nums AS SELECT 1 i");
    expect(b, 7, 0, 0, "other");
    submit(b, "USE pondpilot.main; DETACH other");
    expect(b, 2, 0, 0, "All statements executed successfully");
    assert(pond_restore(b, "other", "main", ""));
    rejects(b, "SELECT 1", "other");
    submit(b, "SELECT current_database()");
    expect(b, 2, 0, 0, "pondpilot");

    // Connectors issue their own ATTACH and DETACH. Even a quick reconnect
    // reusing an alias must invalidate an old session's search path.
    duckdb_connection connector = pond_result_conn(db);
    assert(!duckdb_query(connector, "ATTACH ':memory:' AS ext", NULL));
    // Flat-file connectors own a memory catalog too. Only a script-owned
    // catalog can be detached by SQL, even after its alias is reused.
    rejects(b, "DETACH ext", "explorer");
    submit(b, "SET search_path='pondpilot.main,ext.main'; SELECT current_database()");
    assert(!duckdb_query(connector, "DETACH ext; ATTACH ':memory:' AS ext", NULL));
    rejects(b, "INSERT INTO parent VALUES(88)", "Switched to pondpilot.main");
    expect(b, 7, 0, 2, "pondpilot.main,memory.main");
    submit(b, "USE ext; SELECT current_database()");
    assert(!duckdb_query(connector, "DETACH ext", NULL));
    rejects(b, "INSERT INTO parent VALUES(89)", "Switched to pondpilot.main");
    expect(b, 7, 0, 0, "pondpilot");
    submit(b, "SELECT count(*) FROM parent");
    expect(b, 2, 0, 0, "2");
    submit(b, "ATTACH ':memory:' AS by_script");
    assert(!duckdb_query(connector, "DETACH by_script; ATTACH ':memory:' AS by_script", NULL));
    rejects(b, "DETACH by_script", "explorer");
    assert(!duckdb_query(connector, "DETACH by_script", NULL));

    // Exercise a live result while a second tab and the catalog continue working.
    assert(pond_start(a, "", "INSERT INTO pondpilot.main.parent VALUES (42); "
        "SELECT i, length(md5(i::VARCHAR)) AS len FROM range(5000000) t(i)", "", 0, false, 0, 128));
    for (int i = 0; i < 10000 && !pond_count(a, 14); i++) usleep(100);
    assert(pond_count(a, 14) >= 128 && pond_count(a, 2) == 128 && pond_count(a, 1) == 2);
    expect(a, 1, 0, 0, "i");
    expect(a, 6, 0, 0, "BIGINT");
    expect(a, 2, 127, 0, "127");
    assert(!pond_start(a, "", "SELECT 1", "", 0, false, 0, 1));
    assert(pond_describe(db));
    assert(pond_start(b, "", "SELECT count(*) FROM parent", "", 0, false, 0, 1));
    pond_cancel(a);
    finished(b);
    finished(db);
    failed(a, "Query cancelled");
    assert(!pond_count(a, 14) && !pond_count(a, 1));
    expect(b, 2, 0, 0, "2");
    submit(a, "SELECT count(*) FROM pondpilot.main.parent");
    expect(a, 2, 0, 0, "2");

    submit(db, "CHECKPOINT pondpilot");
    pond_close(db);
    submit(b, "SELECT max(i) FROM parent");
    expect(b, 2, 0, 0, "2");
    pond_close(b);
    pond_close(a);
    db = pond_workspace(path);
    assert(db);
    submit(db, "SELECT max(i) FROM parent");
    expect(db, 2, 0, 0, "2");
    rejects(db, "SELECT * FROM same_name", "does not exist");
    pond_close(db);
    free(path);
}

static void test_rows(void) {
    uint64_t id = pond_open();
    assert(id);
    // Read a real first chunk without fetching EOF. The second page
    // and every subsequent read must share the original typed result.
    const char *series = "SELECT * FROM UNNEST(GENERATE_SERIES(1,101)) AS numbers";
    submit(id, "CREATE TEMP SEQUENCE page_calls START 1");
    assert(pond_start_grid(id, "", "SELECT *, nextval('page_calls') "
                           "FROM UNNEST(GENERATE_SERIES(1,101)) AS numbers",
                           "", 0, false, 0, 128, 100));
    for (int i = 0; i < 10000 && !pond_count(id, 14); ++i) usleep(100);
    assert(pond_count(id, 14) == 101 && !pond_ready(id));
    expect(id, 2, 0, 0, "1");
    expect(id, 2, 100, 0, "101");
    // A noninteractive reader on the same workspace joins normally while
    // the first tab still has an outstanding handoff.
    uint64_t other = pond_session(id);
    assert(other && pond_start(other, "", series, "", 0, false, 0, 128));
    finished(other);
    assert(pond_count(other, 0) == 101 && !pond_ready(id));
    pond_close(other);
    pond_resume(id);
    finished(id);
    assert(pond_count(id, 0) == 101);
    assert(pond_start_grid(id, "", "", "", 0, false, 1, 128, 100));
    finished(id);
    expect(id, 2, 0, 0, "2");
    expect(id, 2, 99, 0, "101");
    submit(id, "SELECT currval('page_calls')");
    expect(id, 2, 0, 0, "101");

    // Stopping before or during the handoff cannot strand the worker.
    for (int i = 0; i < 6; ++i) {
        assert(pond_start_grid(id, "", series, "", 0, false, 0, 128, 100));
        if (i % 2) {
            for (int n = 0; n < 10000 && !pond_count(id, 14); ++n) usleep(100);
            assert(pond_count(id, 14) && !pond_ready(id));
        }
        if (i < 2) {
            pond_cancel(id);
            failed(id, "Query cancelled");
            assert(!pond_count(id, 0) && !pond_count(id, 14));
        } else if (i < 4) {
            pond_wait(id);
            expect(id, 2, 0, 0, "1");
        } else {
            pond_close(id);
            id = pond_open();
            assert(id);
        }
    }
    // Neither small queries nor transactions may wait on the interface.
    assert(pond_start_grid(id, "", "SELECT * FROM range(100)", "", 0, false, 0, 128, 100));
    finished(id);
    assert(pond_count(id, 0) == 100);
    assert(pond_start_grid(id, "", "CREATE TEMP TABLE calls AS SELECT 1 x; "
                           "INSERT INTO calls VALUES (2); SELECT * FROM range(101)",
                           "", 0, false, 0, 128, 100));
    finished(id);
    submit(id, "SELECT count(*) FROM calls");
    expect(id, 2, 0, 0, "2");
    submit(id, "SELECT 1 AS price, 2 AS price, NULL, '' AS blank, "
               "9999999999999999999::UBIGINT AS big, 1.20::DECIMAL(6,2) AS amount, [1,2] AS items, "
               "from_hex('ff00') AS bin, {'field': 'value'} AS nested");
    expect(id, 1, 0, 0, "price");
    expect(id, 1, 0, 1, "price");
    expect(id, 2, 0, 1, "2");
    assert(pond_read(id, 2, 0, 2, NULL, 0) == -1);
    assert(pond_read(id, 2, 0, 3, NULL, 0) == 0);
    expect(id, 2, 0, 4, "9999999999999999999");
    expect(id, 6, 0, 4, "UBIGINT");
    expect(id, 6, 0, 5, "DECIMAL(6,2)");
    expect(id, 2, 0, 5, "1.20");
    expect(id, 2, 0, 6, "[1, 2]");
    expect(id, 6, 0, 7, "BLOB");
    expect(id, 2, 0, 8, "{'field': value}");
    expect(id, 19, 0, 5, "1.20");
    expect(id, 19, 0, 6, "[1,2]");
    expect(id, 20, 0, 8, "{\"field\":\"value\"}");
    assert(pond_read(id, 2, 0, 9, NULL, 0) == -1);
    assert(pond_read(id, 19, 0, 9, NULL, 0) == -1);
    submit(id, "SELECT NULL::INT[] AS x, ['a,b', NULL, '\"'] AS x, "
               "[0.123456789012345678::DECIMAL(38,18)] AS x, [1,2]::INT[2] AS x, "
               "map(['k'], [[1,NULL]]) AS x");
    assert(pond_read(id, 19, 0, 0, NULL, 0) == -1);
    expect(id, 19, 0, 1, "[\"a,b\",null,\"\\\"\"]");
    expect(id, 20, 0, 2, "[0.123456789012345678]");
    expect(id, 19, 0, 3, "[1,2]");
    expect(id, 19, 0, 4, "{\"k\":[1,null]}");
    char part[4] = {0};
    assert(pond_read(id, 19, 0, 3, part, 3) == 3 && !strcmp(part, "[1,"));
    assert(pond_read(id, 20, 0, 3, part, 3) == 5 && !strcmp(part, "[1,"));
    submit(id, "SET timezone='America/Los_Angeles'; SELECT to_timestamp(0) AS n");
    expect(id, 6, 0, 0, "TIMESTAMP WITH TIME ZONE");
    expect(id, 2, 0, 0, "1969-12-31 16:00:00-08");
    // Capture the published preview before the join, even if this small
    // query already finished. The settled grid must have identical text.
    assert(pond_start(id, "", "SELECT to_timestamp(i), {'x':'a,b', 'y':i}, [1,NULL,i], "
                      "['α','\"']::VARCHAR[2], map(['k'],[i]), union_value(num:=i), "
                      "{'when':to_timestamp(i)}, NULL::INTEGER[] FROM range(2049) t(i)",
                      "", 0, false, 0, 12));
    for (int i = 0; i < 10000 && !pond_count(id, 14); ++i) usleep(100);
    assert(pond_count(id, 14));
    const char *preview[] = {"1969-12-31 16:00:00-08", "{\"x\":\"a,b\",\"y\":0}", "[1,null,0]",
                             "[\"α\",\"\\\"\"]", "{\"k\":0}", "{\"num\":0}", "{\"when\":\"1969-12-31 16:00:00-08\"}"};
    for (int pass = 0; pass < 2; ++pass) {
        int kind = pass ? 19 : 2;
        if (pass) finished(id);
        for (int col = 0; col < 7; ++col) expect(id, kind, 0, col, preview[col]);
        assert(pond_read(id, kind, 0, 7, NULL, 0) == -1);
    }
    submit(id, "SELECT 1 x,2 x WHERE false");
    assert(pond_count(id, 0) == 0 && pond_count(id, 1) == 2);
    expect(id, 1, 0, 1, "x");
    submit(id, "PIVOT (SELECT i%2 AS key, i FROM range(4) t(i)) ON key USING sum(i)");
    expect(id, 2, 0, 0, "2");
    expect(id, 2, 0, 1, "4");
    submit(id, "EXPLAIN SELECT 1");
    expect(id, 2, 0, 0, "physical_plan");
    submit(id, "CALL duckdb_tables()");
    assert(pond_count(id, 1) >= 3);

    submit(id, "CREATE TEMP TABLE events(x INTEGER); INSERT INTO events VALUES (1); "
               "SELECT i % 2 AS category, i AS amount FROM range(1000000) t(i)");
    assert(pond_count(id, 0) == 1000000 && pond_count(id, 2) == 12);
    assert(pond_order(id, "1,-2") && pond_start(id, "", "", "", 0, false, 0, 5));
    finished(id);
    expect(id, 2, 0, 1, "999998");
    expect(id, 2, 4, 1, "999990");
    assert(pond_inspect(id, "SELECT count(*), sum(amount) FROM pond_visible"));
    finished(id);
    expect(id, 12, 0, 0, "1000000");
    expect(id, 12, 0, 1, "499999500000");
    expect(id, 2, 0, 1, "999998");
    assert(pond_inspect(id, "DROP TABLE events"));
    failed(id, "single SELECT");
    assert(pond_order(id, "") && pond_start(id, "", "", "", 0, false, 999998, 5));
    finished(id);
    assert(pond_count(id, 2) == 2);
    expect(id, 2, 1, 1, "999999");
    submit(id, "SELECT count(*) FROM events");
    expect(id, 2, 0, 0, "1"); // Reading and sorting a result never replay an INSERT.

    submit(id, "SELECT i % 2 AS item, i AS item FROM range(10000) t(i)");
    assert(pond_order(id, "1") && pond_start(id, "", "", "", 0, false, 0, 5));
    finished(id);
    expect(id, 2, 0, 1, "0");
    expect(id, 2, 4, 1, "8");
    assert(pond_order(id, "1") && pond_start(id, "", "", "", 0, false, 5, 5));
    finished(id);
    expect(id, 2, 0, 1, "10");
    expect(id, 2, 4, 1, "18");
    assert(pond_order(id, "1,-2") && pond_start(id, "", "", "", 0, false, 0, 5));
    finished(id);
    expect(id, 2, 0, 1, "9998");
    assert(pond_order(id, ""));

    // Exceed the prototype metadata cap without relying on external test files.
    submit(id, "CREATE TABLE wide AS PIVOT (SELECT i AS key, i FROM range(1100) t(i)) ON key USING max(i); "
               "SELECT * FROM wide");
    assert(pond_count(id, 1) == 1100 && pond_count(id, 9) >= 1100);
    pond_close(id);

    // File previews publish a completed page while the count is pending,
    // without going through the SQL stream's PondPreview.
    char *path = format("%s/pond-grid-XXXXXX.json", getenv("TMPDIR"));
    int fd = mkstemps(path, 5);
    assert(fd >= 0 && dprintf(fd, "{\"items\":[\"a,b\",null]}\n") > 0 && !close(fd));
    id = pond_open();
    assert(id && pond_start(id, path, "", "", 0, false, 0, 12));
    for (int i = 0; i < 10000 && !pond_count(id, 14); ++i) usleep(100);
    assert(pond_count(id, 14) == 1);
    expect(id, 2, 0, 0, "[\"a,b\",null]");
    finished(id);
    expect(id, 19, 0, 0, "[\"a,b\",null]");
    pond_close(id);
    assert(!unlink(path));
    free(path);
}

static void test_catalog_readers(const char *csv) {
    uint64_t db = pond_open(), writer = pond_session(db), other = pond_session(db);
    assert(db && writer && other);
    Query *anchor = (Query *)(uintptr_t)db;
    Workspace *w = anchor->workspace;

    // Keep an explorer read open. Another tab must still be able to acquire
    // its own metadata, execute and return a result while the read is held.
    assert(lock_catalog(anchor, false));
    submit(other, "SELECT 17");
    expect(other, 2, 0, 0, "17");

    // USE commits earlier DDL. Cancelling a later read cannot leave a
    // different tab's metadata stale, even while this reader remains open.
    assert(pond_start(writer, "", "CREATE TABLE published AS SELECT 38 AS n; USE memory; "
                      "SELECT md5(i::VARCHAR) FROM range(5000000) t(i)", "", 0, false, 0, 12));
    for (int n = 0; n < 10000 && !pond_count(writer, 14); ++n) usleep(100);
    assert(pond_count(writer, 14));
    pond_cancel(writer);
    failed(writer, "Earlier changes were committed");
    submit(other, "SELECT n FROM published");
    expect(other, 2, 0, 0, "38");
    expect(other, 4, 0, 3, "published");

    for (int pass = 0; pass < 2; ++pass) {
        assert(pond_register(writer, csv, "current_sales", ""));
        for (int i = 0; i < 10000 && !atomic_load(&w->writers); ++i) usleep(100);
        assert(atomic_load(&w->writers) == 1 && !pond_ready(writer));
        if (!pass) {
            // Both waiting for a read and waiting for a write are cancellable.
            assert(pond_describe(other));
            pond_cancel(other);
            failed(other, "Query cancelled.");
            pond_cancel(writer);
            failed(writer, "Query cancelled.");
            assert(!atomic_load(&w->writers) && !w->sources);
            submit(other, "SELECT 18");
            expect(other, 2, 0, 0, "18");
        }
    }

    // New readers cannot barge ahead of a queued writer and observe a
    // partially published or missing registration.
    uint64_t readers[6];
    for (size_t i = 0; i < 6; ++i) {
        readers[i] = pond_session(db);
        assert(readers[i] && pond_start(readers[i], "", "SELECT count(*) FROM current_sales", "", 0, false, 0, 8));
    }
    pthread_rwlock_unlock(&w->catalog);
    finished(writer);
    assert(!atomic_load(&w->writers));
    for (size_t i = 0; i < 6; ++i) {
        finished(readers[i]);
        expect(readers[i], 2, 0, 0, "36");
        assert(pond_count(readers[i], 8) == 1);
        pond_close(readers[i]);
    }
    assert(pond_describe(db));
    finished(db);
    expect(db, 8, 0, 0, "current_sales");
    pond_close(other);
    pond_close(writer);
    pond_close(db);
}

// DuckDB can evaluate the next vector on a pool worker. Share state with
// that callback, and block it only once this client starts fetching again.
typedef struct {
    duckdb_result stream;
    atomic_bool reading, blocked, closing;
    int64_t after;
} FetchGate;

static void fetch_gate(duckdb_function_info info, duckdb_data_chunk input, duckdb_vector output) {
    FetchGate *scan = duckdb_scalar_function_get_extra_info(info);
    int64_t *values = duckdb_vector_get_data(duckdb_data_chunk_get_vector(input, 0));
    idx_t count = duckdb_data_chunk_get_size(input);
    if (count && values[0] >= scan->after && atomic_load(&scan->reading)) {
        atomic_store(&scan->blocked, true);
        for (int n = 0; !atomic_load(&scan->closing); ++n) {
            // The eager reader spans a second tab's query and replacement.
            assert(n < 30000);
            usleep(1000);
        }
    }
    memcpy(duckdb_vector_get_data(output), values, sizeof(int64_t) * count);
}

static void register_gate(duckdb_connection conn, FetchGate *scan) {
    duckdb_scalar_function gate = duckdb_create_scalar_function();
    duckdb_logical_type type = duckdb_create_logical_type(DUCKDB_TYPE_BIGINT);
    duckdb_scalar_function_set_name(gate, "fetch_gate");
    duckdb_scalar_function_add_parameter(gate, type);
    duckdb_scalar_function_set_return_type(gate, type);
    duckdb_scalar_function_set_function(gate, fetch_gate);
    duckdb_scalar_function_set_extra_info(gate, scan, NULL);
    duckdb_scalar_function_set_volatile(gate);
    assert(duckdb_register_scalar_function(conn, gate) == DuckDBSuccess);
    duckdb_destroy_scalar_function(&gate);
    duckdb_destroy_logical_type(&type);
}

static void test_eager_read(const char *csv) {
    uint64_t owner = pond_open(), a = pond_session(owner), b = pond_session(owner);
    assert(owner && a && b && pond_register(owner, csv, "current_sales", ""));
    finished(owner);
    submit(a, "SET VARIABLE keeper=43; SELECT getvariable('keeper')");
    duckdb_connection conn = pond_result_conn(a);
    FetchGate gate = {.reading = true};
    register_gate(conn, &gate);
    for (int pass = 0; pass < 2; pass++) {
        // First block the very first vector, then produce enough VARCHAR
        // vectors to exceed DuckDB's stream buffer before stopping again.
        gate.after = pass ? 2000000 : 0;
        atomic_store(&gate.blocked, false);
        atomic_store(&gate.closing, false);
        const char *from = pass ? "second_sales" : "current_sales";
        const char *to = pass ? "final_sales" : "second_sales";
        char *sql = format("SELECT fetch_gate(i+(SELECT count(*) FROM duckdb_columns() WHERE table_name='%s')) "
                           "FROM range(3000000) t(i)", from);
        assert(pond_inspect(a, sql));
        free(sql);
        for (int n = 0; !atomic_load(&gate.blocked); ++n) {
            assert(n < 10000);
            usleep(1000);
        }
        assert(!pond_ready(a) && !pond_describe(a) && !pond_count(a, 12));
        submit(b, "SELECT 17");
        expect(b, 2, 0, 0, "17");
        assert(pond_replace(owner, from, csv, to, ""));
        finished(owner);
        pond_cancel(a);
        assert(!pond_ready(a) && !pond_result_conn(a));
        atomic_store(&gate.closing, true);
        failed(a, "Query cancelled.");
        Rows *rows = &((Query *)(uintptr_t)a)->inspection;
        assert(!rows->chunks && !rows->rows && !rows->result.internal_data);
        assert(pond_result_conn(a) == conn);
        assert(pond_describe(a));
        finished(a);
        expect(a, 8, 0, 0, to);
        assert(pond_count(a, 8) == 1);
        sql = format("SELECT count(*), getvariable('keeper'), "
                     "(SELECT count(*) FROM duckdb_views() WHERE view_name='pond_inspection') FROM %s", to);
        submit(a, sql);
        free(sql);
        expect(a, 2, 0, 0, "36");
        expect(a, 2, 0, 1, "43");
        expect(a, 2, 0, 2, "0");
        assert(pond_describe(b));
        finished(b);
        expect(b, 8, 0, 0, to);
    }
    pond_close(a);
    pond_close(b);
    pond_close(owner);
}

static void *fetch_prepared(void *arg) {
    FetchGate *scan = arg;
    while (!atomic_load(&scan->closing)) {
        atomic_store(&scan->reading, true);
        duckdb_data_chunk chunk = duckdb_fetch_chunk(scan->stream);
        atomic_store(&scan->reading, false);
        if (!chunk) break;
        duckdb_destroy_data_chunk(&chunk);
    }
    assert(atomic_load(&scan->blocked));
    return NULL;
}

static void test_prepared(void) {
    uint64_t owner = pond_open(), id = pond_session(owner);
    assert(owner && id);
    submit(id, "SET VARIABLE keep = 317; SELECT getvariable('keep')");
    expect(id, 2, 0, 0, "317");
    duckdb_connection conn = pond_result_conn(id);
    FetchGate scan = {0};
    register_gate(conn, &scan);

    // Use PondPilot's real streaming bridge. The stable C execute_prepared
    // API materializes the whole result before the caller can consume it.
    const char *prepare = "PREPARE scan_values AS SELECT fetch_gate(i + $1::BIGINT) FROM range($2::BIGINT) t(i)";
    for (int run = 0; run < 2; ++run) {
        assert(!duckdb_query(conn, prepare, NULL));
        const char *sql = run ? "EXECUTE scan_values(30000000, 1000000)" : "EXECUTE scan_values(1000000, 20000000)";
        assert(pond_stream(conn, sql, &scan.stream));
        idx_t rows = 0;
        duckdb_data_chunk chunk;
        while ((chunk = duckdb_fetch_chunk(scan.stream))) {
            int64_t *data = duckdb_vector_get_data(duckdb_data_chunk_get_vector(chunk, 0));
            for (idx_t i = 0; i < duckdb_data_chunk_get_size(chunk); ++i)
                assert(data[i] == (run ? 30000000 : 1000000) + (int64_t)rows++);
            duckdb_destroy_data_chunk(&chunk);
            if (!run) break;
        }
        assert(!duckdb_result_error(&scan.stream));
        if (run) {
            assert(rows == 1000000);
        } else {
            assert(rows > 0 && rows < 20000000);
            pthread_t reader;
            assert(!pthread_create(&reader, NULL, fetch_prepared, &scan));
            for (int n = 0; !atomic_load(&scan.blocked) || !atomic_load(&scan.reading); ++n) {
                assert(n < 10000);
                usleep(1000);
            }
            // Request close now but never free a handle under its user.
            duckdb_interrupt(conn);
            atomic_store(&scan.closing, true);
            assert(!pthread_join(reader, NULL));
        }
        duckdb_destroy_result(&scan.stream);
        assert(!scan.stream.internal_data);
        assert(!duckdb_query(conn, "DEALLOCATE scan_values", NULL));
        submit(id, "SELECT getvariable('keep'), count(*) FROM duckdb_prepared_statements() WHERE name='scan_values'");
        expect(id, 2, 0, 0, "317");
        expect(id, 2, 0, 1, "0");
        assert(pond_result_conn(id) == conn);
    }
    pond_close(id);
    pond_close(owner);
}

static void test_script_statements(void) {
    uint64_t id = pond_open();
    assert(id);
    submit(id, "CREATE TABLE events(i INTEGER); COMMENT ON TABLE events IS 'fact'; "
               "ALTER TABLE events RENAME TO facts; INSERT INTO facts VALUES(1),(2),(3); "
               "UPDATE facts SET i=i+5 WHERE i=1; DELETE FROM facts WHERE i=2; "
               "WITH totals AS (FROM facts) SELECT sum(i) AS total FROM totals");
    expect(id, 2, 0, 0, "9");
    submit(id, "SHOW facts");
    expect(id, 2, 0, 0, "i");
    submit(id, "DESCRIBE facts");
    expect(id, 2, 0, 1, "INTEGER");
    submit(id, "SUMMARIZE facts");
    expect(id, 2, 0, 2, "3");
    expect(id, 2, 0, 3, "6");
    submit(id, "UNPIVOT (SELECT 1 x, 2 y) ON x,y INTO NAME key VALUE val");
    expect(id, 2, 1, 1, "2");
    submit(id, "EXPLAIN ANALYZE SELECT * FROM facts");
    expect(id, 2, 0, 0, "analyzed_plan");
    submit(id, "ANALYZE facts; VACUUM facts");
    expect(id, 2, 0, 0, "All statements executed successfully");
    submit(id, "COMMENT ON COLUMN facts.i IS 'count'; CHECKPOINT pondpilot");
    expect(id, 2, 0, 0, "All statements executed successfully");
    submit(id, "TRUNCATE facts; FROM facts");
    assert(!pond_count(id, 0));
    submit(id, "CREATE SEQUENCE counter; SELECT nextval('counter') FROM range(50000); SELECT currval('counter')");
    expect(id, 2, 0, 0, "50000");
    rejects(id, "INSERT INTO facts VALUES (42); SELECT CASE WHEN i=4096 THEN error('bad read') ELSE i END "
                "FROM range(50000) t(i); SELECT 1", "bad read");
    submit(id, "SELECT count(*) FROM facts");
    expect(id, 2, 0, 0, "0");
    submit(id, "ATTACH ':memory:' AS scratch; CREATE TABLE scratch.main.original AS SELECT 8 AS value");
    rejects(id, "DETACH scratch; ATTACH ':memory:' AS scratch; SELECT * FROM missing_table", "statement 3");
    submit(id, "SELECT * FROM scratch.main.original");
    expect(id, 2, 0, 0, "8");
    assert(pond_start(id, "", "DETACH scratch; SELECT md5(i::VARCHAR) FROM range(5000000) t(i)",
                      "", 0, false, 0, 12));
    for (int i = 0; i < 10000 && !pond_count(id, 14); i++) usleep(100);
    assert(pond_count(id, 14));
    pond_cancel(id);
    failed(id, "Query cancelled");
    submit(id, "SELECT * FROM scratch.main.original");
    expect(id, 2, 0, 0, "8");
    submit(id, "DETACH scratch; USE pondpilot; SELECT count(*) FROM duckdb_databases() "
               "WHERE database_name='scratch' OR starts_with(database_name,'__pondpilot_detach_')");
    expect(id, 2, 0, 0, "0");
    rejects(id, "\n\nINSERT INTO facts VALUES(9); SELECT 'a;🦆'; -- trailing ;\n"
                "/* another ; */\nSELECT i FROM ; SELECT 1", "Line 5, statement 3");
    assert(pond_count(id, 17) == strlen("\n\nINSERT INTO facts VALUES(9); SELECT 'a;🦆'; -- trailing ;\n/* another ; */\n"));
    assert(pond_count(id, 18) == pond_count(id, 17) + strlen("SELECT i FROM"));
    const char *prefix = "\n\nSELECT 'α;🦆';\n/* 漢字 */ ";
    rejects(id, "\n\nSELECT 'α;🦆';\n/* 漢字 */ SELECT * FROM missing_relation ;\nSELECT 3", "Line 4, statement 2");
    assert(pond_count(id, 17) == strlen(prefix));
    assert(pond_count(id, 18) == strlen(prefix) + strlen("SELECT * FROM missing_relation"));
    rejects(id, "SELECT 1 ;\n  BEGIN TRANSACTION; SELECT 2", "Line 2, statement 2");
    assert(pond_count(id, 17) == strlen("SELECT 1 ;\n  "));
    assert(pond_count(id, 18) == strlen("SELECT 1 ;\n  BEGIN TRANSACTION"));
    rejects(id, "SELECT 1; SELECT FROM ; SELECT 3", "Line 1, statement 2");
    rejects(id, "SELECT 1;\n  SELECT 'broken", "Line 2, statement 2");
    assert(pond_count(id, 18) == strlen("SELECT 1;\n  SELECT 'broken"));
    submit(id, "SELECT count(*) FROM facts");
    assert(!pond_count(id, 17) && !pond_count(id, 18));
    expect(id, 2, 0, 0, "0");
    assert(pond_start(id, "", "INSERT INTO facts VALUES(42); USE memory; "
        "SELECT md5(i::VARCHAR) FROM range(5000000) t(i)", "", 0, false, 0, 12));
    for (int i = 0; i < 10000 && !pond_count(id, 14); i++) usleep(100);
    assert(pond_count(id, 14));
    pond_cancel(id);
    failed(id, "Earlier changes were committed");
    expect(id, 7, 0, 0, "memory");
    submit(id, "SELECT * FROM pondpilot.main.facts");
    expect(id, 2, 0, 0, "42");
    pond_close(id);
}

static void write_text(const char *filename, const char *text) {
    FILE *f = fopen(filename, "wb");
    assert(f && fputs(text, f) >= 0 && !fclose(f));
}

static void write_column(FILE *f, size_t bytes) {
    char block[65536];
    memset(block, 'x', sizeof(block));
    while (bytes) {
        size_t n = bytes < sizeof(block) ? bytes : sizeof(block);
        assert(fwrite(block, 1, n, f) == n);
        bytes -= n;
    }
}

static void expect_same_file(const char *filename, const char *text) {
    FILE *f = fopen(filename, "rb");
    assert(f);
    for (const char *p = text; *p; ++p) assert(getc(f) == (unsigned char)*p);
    assert(getc(f) == EOF && !ferror(f) && !fclose(f));
}

static void test_desktop_files(const char *parent) {
    char *dir = format("%s/pondpilot", parent), *db = format("%s/pondpilot.db", dir);
    char *clip = format("%s/clipboard", dir), *stage = format("%s/clipboard_91.csv", clip);
    char *nested = format("%s/details.json", clip), *alias = format("%s/outside.json", parent);
    char *outside = format("%s/pondpilot-other.csv", parent);
    assert(!mkdir(dir, 0700) && !mkdir(clip, 0700));
    uint64_t id = pond_workspace(db);
    assert(id && pond_protected_path(id, dir) && pond_protected_path(id, nested));
    assert(!pond_protected_path(id, outside));
    const char *json = "[{\"private\":true}]";
    write_text(nested, json);
    assert(!link(nested, alias));
    assert(pond_protected_path(id, alias) && pond_register(id, alias, "outside", ""));
    failed(id, "open workspace");
    assert(!unlink(alias) && !symlink(clip, alias));
    char *through = format("%s/new.csv", alias);
    assert(pond_protected_path(id, through));
    assert(pond_register(id, nested, "clipboard_91", ""));
    failed(id, "open workspace");
    const char *malformed[] = {"clipboard_", "clipboard_01", "clipboard_9a", "clipboard_18446744073709551616"};
    for (size_t i = 0; i < sizeof(malformed) / sizeof(*malformed); ++i) {
        char *file = format("%s/%s.csv", clip, malformed[i]);
        write_text(file, "n\n22\n");
        assert(pond_register(id, file, malformed[i], ""));
        failed(id, "open workspace");
        free(file);
    }
    write_text(stage, "n\n17\n");
    assert(pond_protected_path(id, stage));  // never an export destination
    assert(pond_register(id, stage, "wrong", ""));
    failed(id, "open workspace");
    assert(pond_register(id, stage, "clipboard_91", "csv:header"));
    finished(id);
    submit(id, "SELECT n FROM clipboard_91");
    expect(id, 2, 0, 0, "17");
    assert(pond_remove(id, "clipboard_91"));
    finished(id);
    assert(pond_protected_path(id, stage));
    write_text(outside, "n\n21\n");
    assert(pond_register(id, outside, "outside", ""));
    finished(id);
    submit(id, "SELECT n FROM outside");
    expect(id, 2, 0, 0, "21");
    pond_close(id);
    expect_same_file(nested, json);
    free(through); free(outside); free(nested); free(alias); free(stage); free(clip); free(db); free(dir);
}

static void test_private_files(const char *base) {
    char *dir = format("%s.private", base), *db = format("%s/pondpilot.db", dir);
    assert(!mkdir(dir, 0700));
    uint64_t id = pond_workspace(db);
    assert(id);
    const char *files[] = {"pondpilot.db", "pondpilot.db.tmp", "pondpilot.db.wal", "pondpilot.db.wal.checkpoint",
                           "pondpilot.db.wal.recovery", "workspace.json", "workspace.before-v1.json",
                           "workspace.export", "workspace.open", "workspace.open.lock",
                           "workspace.lock", "workspace.owner", "workspace.takeover", "workspace.reset",
                           "workspace.json.reset", "workspace.before-v1.json.reset", "pondpilot.db.reset",
                           "pondpilot.db.wal.reset", "pondpilot.db.wal.checkpoint.reset", "pondpilot.db.wal.recovery.reset"};
    for (size_t i = 0; i < sizeof(files) / sizeof(*files); ++i) {
        char *path = format("%s/%s", dir, files[i]);
        assert(pond_protected_path(id, path));
        char *temporary = format("%s/.%s.blood-tmp-12-999", dir, files[i]);
        assert(pond_protected_path(id, temporary));
        free(temporary);
        free(path);
    }
    char *state = format("%s/workspace.json", dir), *alias = format("%s/alias.json", dir);
    char *clip = format("%s/clipboard", dir), *staged = format("%s/clipboard_1.csv", clip);
    char *relative = format("%s/../workspace.takeover", clip);
    assert(!mkdir(clip, 0700) && pond_protected_path(id, relative));
    write_text(staged, "id,word\n1,staged\n");
    assert(!pond_protected_path(id, staged) && pond_register(id, staged, "clip", "csv:header"));
    finished(id);
    submit(id, "SELECT word FROM clip");
    expect(id, 2, 0, 0, "staged");
    free(clip); free(staged); free(relative);
    const char *json = "[{\"id\":1}]";
    char *request = format("%s/.workspace.open.blood-tmp-12-999", dir);
    write_text(request, json);
    assert(!link(request, alias) && pond_protected_path(id, alias));
    assert(pond_register(id, alias, "alias", ""));
    failed(id, "open workspace");
    assert(!unlink(alias));
    free(request);
    write_text(state, json);
    assert(!link(state, alias) && pond_protected_path(id, alias));
    assert(pond_register(id, alias, "alias", ""));
    failed(id, "open workspace");
    assert(!unlink(alias));
    write_text(alias, json);
    assert(!pond_protected_path(id, alias));
    assert(pond_register(id, alias, "other", ""));
    finished(id);
    submit(id, "SELECT * FROM other");
    expect(id, 2, 0, 0, "1");
    pond_close(id);
    expect_same_file(state, json);
    test_desktop_files(dir);
    free(state); free(alias); free(dir); free(db);
}

static void test_source_changes(const char *base) {
    char *folder = format("%s.import", base), *previous = format("%s.previous", base);
    char *another = format("%s.another", base), *backup = format("%s.original.csv", base);
    char *file = format("%s/table.csv", folder), *other = format("%s/table.csv", another);
    char *extra = format("%s.extra.csv", base);
    assert(!mkdir(folder, 0700) && !mkdir(another, 0700));
    write_text(file, "n\n101\n");
    write_text(other, "n\n202\n");
    write_text(extra, "n\n303\n");
    char *read_other = format("SELECT * FROM read_csv('%s')", other);
    uint64_t root = pond_open(), tab = pond_session(root);

    // Folder discovery has queued a regular file. Neither the final entry
    // nor its parent may implicitly redirect that pending authorization.
    assert(pond_stage(root, file, "orders", ""));
    assert(!rename(file, backup) && !symlink(other, file));
    assert(pond_register_batch(root));
    failed(root, "Cannot open");
    assert(!unlink(file) && !rename(backup, file));
    assert(!rename(folder, previous) && !symlink(another, folder));
    assert(pond_register(root, file, "orders", ""));
    failed(root, "location changed");
    assert(!unlink(folder) && !rename(previous, folder));
    assert(!pond_count(root, 8));
    rejects(tab, read_other, "Permission");
    assert(pond_register(root, file, "orders", ""));
    finished(root);
    submit(tab, "SELECT n FROM orders");
    expect(tab, 2, 0, 0, "101");

    // Updating the grant list for another file must not adopt a substituted
    // target, including when the replacement is itself a regular file.
    assert(!rename(file, backup) && !symlink(other, file));
    assert(pond_protected_path(tab, backup));
    assert(pond_register(root, extra, "additional", ""));
    finished(root);
    submit(tab, "SELECT n FROM additional");
    expect(tab, 2, 0, 0, "303");
    rejects(tab, "SELECT n FROM orders", "Permission");
    rejects(tab, read_other, "Permission");
    assert(!unlink(file) && !link(other, file));
    assert(pond_remove(root, "additional"));
    finished(root);
    rejects(tab, "SELECT n FROM orders", "Permission");
    rejects(tab, read_other, "Permission");
    assert(pond_replace(root, "orders", file, "orders", ""));
    finished(root);
    assert(!pond_protected_path(tab, backup) && pond_protected_path(tab, other));
    submit(tab, "SELECT n FROM orders");
    expect(tab, 2, 0, 0, "202");
    rejects(tab, read_other, "Permission");
    expect_same_file(backup, "n\n101\n");
    expect_same_file(other, "n\n202\n");
    pond_close(tab);
    pond_close(root);
    free(folder); free(previous); free(another); free(backup); free(file); free(other); free(extra); free(read_other);
}

static void test_sources(const char *base, const char *parquet) {
    const char *text = "id,fruit\n1,apple\n2,orange\n";
    char *a = format("%s.orig.csv", base), *b = format("%s.info.json", base);
    char *bad = format("%s.bad.csv", base), *alt = format("%s.second.tsv", base);
    char *alias = format("%s.link.csv", base), *state = format("%s.managed", base);
    write_text(a, text);
    write_text(b, "[{\"id\":1,\"cost\":5},{\"id\":2,\"cost\":7}]");
    write_text(alt, "id\tprice\n3\t44\n");
    write_text(bad, "\xff\xff\xff\xff");
    assert(!link(a, alias));
    uint64_t root = pond_workspace(state), id = pond_session(root);
    assert(root && id);
    char *read = format("SELECT * FROM read_csv('%s')", a);
    rejects(id, read, "Permission");
    // Split a script at the validation/execution boundary so registration in
    // the other session is guaranteed to occur between the two operations.
    Query *tab = (Query *)(uintptr_t)id;
    duckdb_extracted_statements parsed = NULL;
    assert(duckdb_extract_statements(tab->conn, "DROP VIEW pondpilot.main.\"a.b\"", &parsed) == 1);
    PondStatement drop = pond_statement(parsed, 0);
    assert(check_statement(tab, &drop, tab->catalog.sources));
    assert(pond_register(root, a, "a.b", "csv:header"));
    finished(root);
    assert(!run_ddl(tab, &drop) && strstr(tab->error, "protected"));
    duckdb_destroy_extracted(&parsed);
    // An unrelated read must proceed while another job waits to mutate the
    // catalog, and cancellation must interrupt the wait as well as the SQL.
    assert(!pthread_mutex_lock(&tab->workspace->mutation));
    assert(pond_start(id, "", "CREATE TABLE pending AS SELECT 1 AS i", "", 0, false, 0, 12));
    submit(root, "SELECT count(*) FROM \"a.b\"");
    expect(root, 2, 0, 0, "2");
    pond_cancel(id);
    failed(id, "Query cancelled.");
    assert(!pthread_mutex_unlock(&tab->workspace->mutation));
    rejects(id, "SELECT * FROM pending", "does not exist");
    assert(pond_protected_path(id, a) && pond_protected_path(id, alias));
    assert(pond_register(root, b, "b\"c", ""));
    finished(root);
    assert(pond_register(root, base, "sampledb", ""));
    finished(root);
    assert(pond_register(root, parquet, "sales files", ""));
    finished(root);
    assert(pond_count(root, 8) == 4);
    expect(root, 8, 1, 3, "\"pondpilot\".\"main\".\"b\"\"c\"");
    expect(root, 8, 2, 3, "\"sampledb\".\"main\".\"sales\"");
    submit(id, "SELECT sum(cost) FROM pondpilot.main.\"a.b\" JOIN pondpilot.main.\"b\"\"c\" USING(id)");
    expect(id, 2, 0, 0, "12");
    submit(id, "SELECT count(*) FROM sampledb.main.sales JOIN \"sales files\" USING (order_month,region)");
    expect(id, 2, 0, 0, "36");
    rejects(id, "DELETE FROM sampledb.main.sales", "read-only");
    rejects(id, "DROP VIEW pondpilot.main.\"a.b\"", "protected");
    rejects(id, "CREATE OR REPLACE VIEW pondpilot.main.\"b\"\"c\" AS SELECT 42", "protected");
    rejects(id, "ALTER VIEW pondpilot.main.\"a.b\" RENAME TO other", "protected");
    assert(pond_start(id, "alias:a.b", "SELECT count(*) FROM data", "", 0, false, 0, 12));
    finished(id);
    expect(id, 2, 0, 0, "2");
    assert(pond_start(id, "alias:", "SELECT * FROM data", "", 0, false, 0, 12));
    failed(id, "does not exist");
    assert(!pond_count(id, 3));
    assert(pond_start(id, "alias:a.b", "", "", 0, false, 0, 12));
    finished(id);
    uint64_t preview = pond_session(root);
    assert(pond_start(preview, "alias:a.b", "", "", 0, false, 0, 12));
    finished(preview);
    assert(pond_replace(root, "a.b", bad, "broken", ""));
    failed(root, "");
    assert(pond_count(root, 8) == 4 && !pond_protected_path(id, bad));
    submit(id, "SELECT fruit FROM data WHERE id=1");
    expect(id, 2, 0, 0, "apple");
    assert(pond_replace(root, "a.b", a, "renamed", ""));
    finished(root);
    assert(!pond_result_sql(preview, 0, 0));
    assert(pond_start(preview, "", "", "", 0, false, 0, 12));
    failed(preview, "source has changed");
    assert(pond_inspect(preview, "SELECT count(*) FROM pond_visible"));
    failed(preview, "source has changed");
    pond_close(preview);
    rejects(id, "SELECT * FROM data", "does not exist");
    submit(id, "SELECT fruit FROM renamed WHERE id=2");
    expect(id, 2, 0, 0, "orange");

    // Live grant changes must leave internal storage writable without letting
    // a SQL file reader open the managed DB, its WAL or an unrelated source.
    submit(root, "CREATE TABLE saved AS SELECT * FROM renamed");
    submit(id, "INSERT INTO saved SELECT * FROM renamed");
    for (size_t i = 0; i < 2; ++i) {
        char *private_read = format("SELECT * FROM read_blob('%s%s')", state, i ? ".wal" : "");
        rejects(id, private_read, "Permission");
        free(private_read);
    }
    submit(root, "CHECKPOINT pondpilot");
    assert(pond_start(id, "alias:renamed", "SELECT * FROM data", "", 0, false, 0, 12));
    finished(id);
    assert(!pond_result_revoked(id));
    uint64_t independent = pond_session(root);
    submit(independent, "SELECT 42 AS answer");
    assert(pond_inspect(independent, read));
    finished(independent);
    assert(pond_remove(root, "renamed"));
    finished(root);
    assert(pond_result_revoked(id));
    assert(!pond_result_revoked(independent));
    pond_close(independent);
    assert(!pond_protected_path(id, alias));
    rejects(root, read, "Permission");
    assert(pond_register(root, alt, "renamed", ""));
    finished(root);
    assert(pond_inspect(id, "SELECT fruit FROM pond_visible WHERE id=2"));
    finished(id);
    expect(id, 12, 0, 0, "orange");
    assert(pond_inspect(id, "SELECT * FROM data"));
    failed(id, "does not exist");
    rejects(id, "SELECT * FROM data", "does not exist");
    assert(pond_start(id, "alias:renamed", "SELECT price FROM data", "", 0, false, 0, 12));
    finished(id);
    expect(id, 2, 0, 0, "44");
    submit(id, "USE sampledb");
    expect(id, 7, 0, 0, "sampledb");
    char *corrupt = format("%s.broken.duckdb", base);
    write_text(corrupt, "invalid db");
    assert(pond_replace(root, "sampledb", corrupt, "sampledb", ""));
    failed(root, "valid DuckDB database");
    assert(!pond_protected_path(root, corrupt));
    free(corrupt);
    submit(id, "SELECT count(*) FROM sales");
    expect(id, 2, 0, 0, "36");
    submit(id, "USE pondpilot");
    assert(pond_replace(root, "sampledb", base, "renamed catalog", ""));
    finished(root);
    submit(id, "USE \"renamed catalog\"; SELECT count(*) FROM sales");
    expect(id, 2, 0, 0, "36");
    assert(pond_remove(root, "renamed catalog"));
    finished(root);
    rejects(id, "INSERT INTO saved SELECT * FROM saved", "Switched to pondpilot.main");
    expect(id, 7, 0, 0, "pondpilot");
    expect(id, 7, 0, 2, "pondpilot.main,memory.main");
    rejects(id, "SELECT * FROM sampledb.main.sales", "does not exist");
    submit(id, "CREATE SCHEMA gone; USE pondpilot.gone");
    submit(root, "DROP SCHEMA pondpilot.gone");
    rejects(id, "INSERT INTO saved SELECT * FROM saved", "Switched to pondpilot.main");
    submit(id, "SELECT count(*) FROM saved");
    expect(id, 2, 0, 0, "4");
    pond_close(root);
    pond_close(id);
    root = pond_workspace(state);
    submit(root, "SELECT count(*) FROM saved");
    expect(root, 2, 0, 0, "4");
    pond_close(root);
    expect_same_file(a, text);
    expect_same_file(alt, "id\tprice\n3\t44\n");
    free(a); free(b); free(bad); free(alt); free(alias); free(state); free(read);
}

static void snapshot_file(const char *src, const char *dst) {
    FILE *in = fopen(src, "rb"), *out = fopen(dst, "wb");
    assert(in && out);
    char bytes[8192];
    size_t n;
    while ((n = fread(bytes, 1, sizeof(bytes), in))) assert(fwrite(bytes, 1, n, out) == n);
    assert(!ferror(in) && !fclose(in) && !fclose(out));
}

static void approve_database(uint64_t id, const char *sql) {
    assert(pond_review_attachments(id, sql) == 1 && pond_count(id, 16) == 1);
    assert(pond_approve_attachments(id));
}

static void test_attachments(const char *base) {
    char *db = format("%s.workspace.db", base), *next = format("%s.O'Brien.db", base);
    char *backup = format("%s.other.db", base), *wal = format("%s.wal", next);
    snapshot_file(base, next);
    char *file = literal(next), *first = literal(base), *workspace = literal(db);
    char *attach = format("ATTACH %s AS ext (READ_ONLY)", file);
    char *raw = format("SELECT * FROM read_blob(%s)", file);
    uint64_t root = pond_workspace(db), tab = pond_session(root);
    assert(root && tab);
    assert(!pond_review_attachments(tab, "SELECT 42"));
    assert(!pond_review_attachments(tab, "SELECT 'ATTACH' /* ATTACH 'file.db' AS ext (READ_ONLY) */"));
    submit(tab, "SELECT 'ATTACH' /* ATTACH 'file.db' AS ext (READ_ONLY) */");
    expect(tab, 2, 0, 0, "ATTACH");
    const char *invalid[] = {
        "ATTACH 'x.db' AS ext", "ATTACH 'x.db' AS ext (READ_ONLY FALSE)",
        "ATTACH 'x.db' AS ext (READ_WRITE)", "ATTACH 'x.db' (READ_ONLY)",
        "ATTACH 'x.db' AS ext (READ_ONLY, TYPE sqlite)", "ATTACH 'x.db' AS pondpilot (READ_ONLY)",
        "ATTACH OR REPLACE 'x.db' AS ext (READ_ONLY)", "ATTACH ':memory:' AS ext (TYPE postgres)",
        "ATTACH 'https://example.invalid/db.duckdb' AS ext (READ_ONLY)",
        "ATTACH 's3://bucket/file.db' AS ext (READ_ONLY)", "ATTACH 'local.csv' AS ext (READ_ONLY)",
    };
    for (size_t i = 0; i < sizeof(invalid) / sizeof(*invalid); ++i) {
        assert(!pond_review_attachments(tab, invalid[i]) && !pond_approve_attachments(tab));
        rejects(tab, invalid[i], "");
    }
    // Review lists even a nonexistent path without granting any access.
    assert(pond_review_attachments(tab, "ATTACH './unopened.duckdb' AS ext (READ_ONLY)") == 1);
    char *absolute = canonical_target("unopened.duckdb");
    expect(tab, 16, 0, 0, absolute);
    free(absolute);
    pond_clear_attachments(tab);
    assert(!pond_count(tab, 16) && !pond_approve_attachments(tab));
    char *managed = format("ATTACH %s AS duplicate (READ_ONLY)", workspace);
    assert(pond_review_attachments(tab, managed) == 1 && !pond_approve_attachments(tab));
    assert(!pond_count(tab, 16));
    free(managed);
    assert(pond_review_attachments(tab, attach) == 1);
    expect(tab, 16, 0, 0, next);
    expect(tab, 16, 0, 1, "ext");
    rejects(tab, attach, "Review");
    approve_database(tab, attach);
    rejects(root, attach, "Review");
    char *changed = format("%s; SELECT 42", attach);
    rejects(tab, changed, "Review");
    rejects(tab, attach, "Review");
    free(changed);
    approve_database(tab, attach);
    submit(tab, "SELECT 1");
    rejects(tab, attach, "Review");
    rejects(root, raw, "Permission");

    // The path and WAL are pinned at approval. A later rename, a new WAL
    // or a link substitution must not carry that approval to another file.
    approve_database(tab, attach);
    assert(!rename(next, backup));
    snapshot_file(base, next);
    rejects(tab, attach, "changed after approval");
    assert(!unlink(next) && !rename(backup, next));
    approve_database(tab, attach);
    write_text(wal, "unreviewed");
    rejects(tab, attach, "changed after approval");
    assert(!unlink(wal) && !rename(next, backup) && !symlink(base, next));
    assert(pond_review_attachments(tab, attach) == 1 && !pond_approve_attachments(tab));
    assert(!unlink(next) && !rename(backup, next));
    assert(!pond_protected_path(root, next));
    rejects(root, raw, "Permission");

    submit(root, "CREATE TABLE changes(n INT)");
    char *fail_sql = format("INSERT INTO changes VALUES(1); %s; SELECT * FROM missing_column", attach);
    approve_database(tab, fail_sql);
    rejects(tab, fail_sql, "statement 3");
    assert(!pond_protected_path(root, next));
    rejects(root, "FROM ext.main.sales", "does not exist");
    free(fail_sql);
    char *slow = format("%s; INSERT INTO changes VALUES(2); SELECT md5(i::VARCHAR) FROM range(5000000) t(i)", attach);
    approve_database(tab, slow);
    assert(pond_start(tab, "", slow, "", 0, false, 0, 12));
    assert(pond_review_attachments(tab, attach) < 0);
    for (int i = 0; i < 10000 && !pond_count(tab, 14); ++i) usleep(100);
    assert(pond_count(tab, 14) && pond_protected_path(root, next));
    pond_cancel(tab);
    failed(tab, "Query cancelled");
    assert(!pond_protected_path(root, next) && !pond_count(tab, 16));
    submit(root, "SELECT count(*) FROM changes");
    expect(root, 2, 0, 0, "0");
    free(slow);

    char *mixed = format("%s; ATTACH %s AS \"A\"\"B\" (READ_ONLY TRUE); "
                         "SELECT count(*) FROM ext.main.sales JOIN \"A\"\"B\".main.sales USING(order_month,region)",
                         attach, first);
    assert(pond_review_attachments(tab, mixed) == 2);
    expect(tab, 16, 1, 0, base);
    expect(tab, 16, 1, 1, "A\"B");
    assert(pond_approve_attachments(tab));
    submit(tab, mixed);
    expect(tab, 2, 0, 0, "36");
    assert(!pond_count(tab, 16) && !pond_count(tab, 8));
    assert(pond_protected_path(root, next) && pond_protected_path(root, wal));
    submit(root, "SELECT count(*) FROM ext.main.sales");
    expect(root, 2, 0, 0, "36");
    rejects(root, "DELETE FROM ext.main.sales", "read-only");
    rejects(root, raw, "Permission");
    rejects(tab, raw, "Permission");
    rejects(tab, "DETACH EXT; SELECT * FROM missing", "statement 2");
    assert(pond_protected_path(root, next));
    submit(root, "DETACH \"A\"\"B\"; SELECT count(*) FROM ext.main.sales");
    expect(root, 2, 0, 0, "36");
    assert(!pond_protected_path(tab, base));
    char *swap = format("DETACH ext; ATTACH %s AS ext (READ_ONLY); SELECT * FROM missing", first);
    approve_database(tab, swap);
    rejects(tab, swap, "statement 3");
    assert(pond_protected_path(root, next) && !pond_protected_path(root, base));
    submit(root, "SELECT count(*) FROM ext.main.sales");
    expect(root, 2, 0, 0, "36");
    free(swap);
    submit(root, "DETACH EXT");
    assert(!pond_protected_path(tab, next) && !pond_protected_path(tab, wal));
    rejects(tab, attach, "Review");
    free(mixed);

    char *temporary = format("%s; DETACH ext; SELECT 17", attach);
    approve_database(tab, temporary);
    submit(tab, temporary);
    expect(tab, 2, 0, 0, "17");
    assert(!pond_protected_path(root, next));
    rejects(root, "FROM ext.main.sales", "does not exist");
    free(temporary);

    // A prior explorer attachment cannot be detached or reused by SQL.
    assert(pond_register(root, base, "managed", ""));
    finished(root);
    rejects(tab, "DETACH managed", "protected");
    char *reuse = format("ATTACH %s AS shadow (READ_ONLY)", first);
    approve_database(tab, reuse);
    rejects(tab, reuse, "another open source");
    submit(tab, "SELECT count(*) FROM managed.main.sales");
    expect(tab, 2, 0, 0, "36");
    free(reuse);

    // USE commits the preceding attachment. It is available to other
    // sessions after this tab closes, and is never replayed on restart.
    char *use = format("%s; USE ext; SELECT * FROM missing", attach);
    approve_database(tab, use);
    rejects(tab, use, "statement 3");
    rejects(tab, "DETACH ext", "different default");
    pond_close(tab);
    submit(root, "SELECT count(*) FROM ext.main.sales");
    expect(root, 2, 0, 0, "36");
    pond_close(root);
    root = pond_workspace(db);
    assert(root && !pond_count(root, 16) && !pond_protected_path(root, next));
    rejects(root, "FROM ext.main.sales", "does not exist");
    rejects(root, attach, "Review");
    rejects(root, raw, "Permission");
    approve_database(root, attach);
    pond_close(root);
    free(db); free(next); free(backup); free(wal);
    free(file); free(first); free(workspace); free(attach); free(raw); free(use);
}

static void test_file_views(const char *base) {
    char *db = format("%s.views", base), *copy = format("%s.crash", base);
    char *wal = format("%s.wal", db), *copy_wal = format("%s.wal", copy);
    char *csv = format("%s.views.csv", base), *missing = format("%s.missing.csv", base);
    char *read = format("SELECT * FROM system.main.read_csv('%s')", csv);
    const char *text = "value\n42\n";
    write_text(csv, text);
    write_text(missing, "value\n100\n");
    uint64_t root = pond_workspace(db), tab = pond_session(root);
    assert(root && tab);
    submit(tab, "CREATE TABLE retained AS SELECT 17 AS n; CREATE VIEW original AS SELECT * FROM retained; "
                "COMMENT ON VIEW original IS '" POND_FILE_VIEW_TAG "'; CREATE SCHEMA other; "
                "CREATE VIEW other.copied AS SELECT 123 AS n");
    for (int i = 0; i < 2; ++i) {
        assert(pond_register(root, csv, i ? "Retained" : "original", ""));
        failed(root, "already exists");
        assert(!pond_protected_path(tab, csv));
        rejects(tab, read, "Permission");
    }
    // A user-defined macro in the search path must not supply the rows of
    // an explorer import. Regular scripts can keep using their own macro.
    submit(tab, "CREATE MACRO read_csv(path, max_line_size:=0, strict_mode:=true) AS TABLE SELECT 0 AS value");
    submit(tab, "SELECT * FROM read_csv('unused')");
    expect(tab, 2, 0, 0, "0");
    assert(pond_register(root, csv, "copied", ""));
    finished(root);
    submit(tab, "CREATE TABLE cached AS FROM pondpilot.main.copied; "
                "SELECT sum(value) FROM pondpilot.main.cached");
    expect(tab, 2, 0, 0, "42");
    rejects(tab, "COMMENT ON VIEW pondpilot.main.copied IS 'unrelated'", "protected");
    assert(pond_replace(root, "copied", missing, "original", ""));
    failed(root, "already exists");
    assert(pond_protected_path(tab, csv) && !pond_protected_path(tab, missing));
    submit(tab, "SELECT * FROM pondpilot.main.copied");
    expect(tab, 2, 0, 0, "42");
    submit(tab, "CHECKPOINT pondpilot");
    assert(pond_register(root, missing, "in \"WAL\"", ""));
    finished(root);
    submit(tab, "SELECT count(*) FROM system.main.duckdb_views() WHERE tags['" POND_FILE_VIEW_TAG "']=view_name");
    expect(tab, 2, 0, 0, "2");
    // Both handles are idle. Replay the same durable bytes a crash would
    // leave, with one tagged view in the checkpoint and another in the WAL.
    snapshot_file(db, copy);
    snapshot_file(wal, copy_wal);
    pond_close(root);
    submit(tab, "SELECT * FROM pondpilot.main.\"in \"\"WAL\"\"\"");
    expect(tab, 2, 0, 0, "100");
    pond_close(tab);
    assert(!unlink(missing));

    // Ordinary DuckDB must also see a clean catalog after graceful exit.
    duckdb_database raw_db = NULL;
    duckdb_connection raw = NULL;
    assert(!duckdb_open(db, &raw_db) && !duckdb_connect(raw_db, &raw));
    assert(!duckdb_query(raw, "SELECT CASE WHEN count(*)=0 THEN true ELSE error('stale view') END "
                              "FROM duckdb_views() WHERE schema_name='main' AND view_name IN ('copied','in \"WAL\"')", NULL));
    duckdb_disconnect(&raw);
    duckdb_close(&raw_db);

    root = pond_workspace(copy);
    assert(root && !pond_protected_path(root, csv));
    rejects(root, read, "Permission");
    rejects(root, "FROM pondpilot.main.copied", "does not exist");
    rejects(root, "FROM pondpilot.main.\"in \"\"WAL\"\"\"", "does not exist");
    submit(root, "SELECT a.n,b.n,c.value FROM pondpilot.main.original a, pondpilot.other.copied b, cached c");
    expect(root, 2, 0, 0, "17");
    expect(root, 2, 0, 1, "123");
    expect(root, 2, 0, 2, "42");
    assert(pond_register(root, csv, "copied", ""));
    finished(root);
    // Simulate an external catalog change through the internal connection.
    // A stale registration must never delete or replace a user-owned view.
    assert(!duckdb_query(pond_result_conn(root), "CREATE OR REPLACE VIEW copied AS SELECT 456 AS n", NULL));
    assert(pond_remove(root, "copied"));
    failed(root, "changed outside");
    pond_close(root);
    root = pond_workspace(copy);
    submit(root, "FROM pondpilot.main.copied");
    expect(root, 2, 0, 0, "456");
    rejects(root, read, "Permission");
    pond_close(root);
    expect_same_file(csv, text);
    free(read); free(missing); free(csv); free(copy_wal); free(wal); free(copy); free(db);
}

static void test_batch(const char *base, const char *parquet) {
    uint64_t root = pond_open(), reader = pond_session(root);
    assert(root && reader && !pond_register_batch(root));
    char *empty = format("%s.empty.duckdb", base), *view = format("%s.view.db", base);
    duckdb_database db = NULL;
    duckdb_connection conn = NULL;
    assert(!duckdb_open(empty, &db) && !duckdb_connect(db, &conn));
    assert(!duckdb_query(conn, "CREATE SCHEMA aux; CREATE SEQUENCE aux.seq", NULL));
    duckdb_disconnect(&conn);
    duckdb_close(&db);
    assert(!duckdb_open(view, &db) && !duckdb_connect(db, &conn));
    assert(!duckdb_query(conn, "CREATE SCHEMA aux; CREATE VIEW aux.only_view AS SELECT 42 AS n", NULL));
    duckdb_disconnect(&conn);
    duckdb_close(&db);
    // A database with just a schema and sequence is empty for the explorer.
    // A user view outside main counts, even if there are no base tables.
    const char *diagnostic = "This database has no user tables or views.";
    assert(pond_register(root, empty, "inventory", ""));
    failed(root, diagnostic);
    assert(!pond_count(root, 8) && !pond_protected_path(reader, empty));
    assert(pond_stage(root, parquet, "first", ""));
    assert(pond_stage(root, empty, "inventory", ""));
    assert(pond_register_batch(root));
    failed(root, diagnostic);
    assert(!pond_count(root, 8) && !pond_register_batch(root));
    assert(!pond_protected_path(reader, empty) && !pond_protected_path(reader, parquet));
    rejects(reader, "FROM first", "does not exist");
    submit(reader, "SELECT count(*) FROM duckdb_databases() WHERE database_name='inventory'");
    expect(reader, 2, 0, 0, "0");
    assert(pond_register(root, view, "inventory", ""));
    finished(root);
    expect(root, 8, 0, 3, "\"inventory\".\"aux\".\"only_view\"");
    assert(pond_start(reader, "alias:inventory", "USE inventory.aux; SELECT n FROM data", "", 0, false, 0, 12));
    finished(reader);
    assert(pond_replace(root, "inventory", empty, "inventory", ""));
    failed(root, diagnostic);
    assert(pond_count(root, 8) == 1 && pond_protected_path(reader, view) && !pond_protected_path(reader, empty));
    expect(root, 8, 0, 3, "\"inventory\".\"aux\".\"only_view\"");
    submit(reader, "SELECT a.n+b.n FROM data a, only_view b");
    expect(reader, 2, 0, 0, "84");
    submit(reader, "USE pondpilot");
    assert(pond_remove(root, "inventory"));
    finished(root);
    free(view); free(empty);

    char *bad = format("%s.invalid.csv", base);
    write_text(bad, "\xff\xff\xff");
    assert(pond_stage(root, bad, "discard", ""));
    pond_clear_batch(root);
    assert(!pond_register_batch(root));
    assert(pond_stage(root, parquet, "first", ""));
    assert(pond_stage(root, base, "catalogue", ""));
    assert(pond_stage(root, bad, "invalid", ""));
    assert(pond_register_batch(root));
    assert(!pond_stage(root, parquet, "other", ""));
    failed(root, "");
    assert(!pond_count(root, 8) && !pond_register_batch(root));
    assert(!pond_protected_path(reader, base) && !pond_protected_path(reader, parquet));
    rejects(reader, "SELECT * FROM first", "does not exist");
    rejects(reader, "SELECT * FROM catalogue.main.sales", "does not exist");
    assert(pond_stage(root, parquet, "first", ""));
    assert(pond_stage(root, base, "catalogue", ""));
    assert(pond_register_batch(root));
    finished(root);
    assert(pond_count(root, 8) == 2);
    submit(reader, "SELECT count(*) FROM first JOIN catalogue.main.sales USING(order_month,region)");
    expect(reader, 2, 0, 0, "36");

    // Reuse buffers for each call. The worker must own each staged entry
    // independently and publish every registered source beyond the old cap.
    for (int i = 0; i < 1025; ++i) {
        char *path = format("%s.%d.csv", base, i);
        char *name = format("source_%d", i);
        char *data = format("id\n%d\n", i);
        write_text(path, data);
        assert(pond_stage(root, path, name, "csv:header"));
        free(path); free(name); free(data);
        if ((i + 1) % 128 == 0) { // same groups as the folder importer
            assert(pond_register_batch(root));
            finished(root);
            assert(pond_count(root, 8) == (uint64_t)i + 3);
        }
    }
    assert(pond_stage(root, parquet, "first", "")); // restore is idempotent
    assert(pond_register_batch(root));
    finished(root);
    assert(pond_count(root, 8) == 1027 && pond_count(root, 4) == 1027);
    expect(root, 8, 1026, 0, "source_1024");
    submit(reader, "SELECT a.id+b.id FROM source_0 a, source_1024 b");
    expect(reader, 2, 0, 0, "1024");
    assert(pond_stage(root, bad, "abandoned", ""));
    pond_close(root);
    pond_close(reader);
    free(bad);
}

static void add_sheet(duckdb_connection conn, const char *path, const char *sheet, int value, bool append) {
    char *file = literal(path), *label = literal(sheet);
    char *sql = format("COPY (SELECT %d AS id) TO %s (FORMAT xlsx, HEADER TRUE, SHEET %s%s)",
                       value, file, label, append ? ", MODE 'append'" : "");
    assert(!duckdb_query(conn, sql, NULL));
    free(sql); free(file); free(label);
}

static void blank_sheet(duckdb_connection conn, const char *path) {
    char *file = literal(path);
    char *sql = format("COPY (SELECT 0 AS id WHERE false) TO %s (FORMAT XLSX, HEADER FALSE, SHEET 'No data')", file);
    assert(!duckdb_query(conn, sql, NULL));
    free(sql); free(file);
}

static void test_workbook(const char *base) {
    char *dir = format("%s.sheets", base);
    assert(!mkdir(dir, 0700));
    char *book = format("%s/original.xlsx", dir), *next = format("%s/fresh.xlsx", dir);
    char *broken = format("%s/broken.xlsx", dir), *single = format("%s/save.xlsx", dir);
    char *blank = format("%s/blank.xlsx", dir), *conflict = format("%s/conflict.xlsx", dir);
    char *other = format("%s/other.csv", dir);
    write_text(other, "id\n99\n");
    duckdb_database db = NULL;
    duckdb_connection conn = NULL;
    assert(!duckdb_open(NULL, &db) && pond_add_excel(db) && !duckdb_connect(db, &conn));
    add_sheet(conn, book, "Stable", 1, false);
    add_sheet(conn, book, "Gone", 2, true);
    blank_sheet(conn, blank);
    blank_sheet(conn, next);
    add_sheet(conn, next, "New", 10, true);
    add_sheet(conn, next, "Stable", 11, true);
    add_sheet(conn, next, "Extra", 12, true);
    add_sheet(conn, single, "Stable", 42, false);
    add_sheet(conn, conflict, "Stable", 12, false);
    add_sheet(conn, conflict, "Taken", 13, true);
    duckdb_disconnect(&conn);
    duckdb_close(&db);

    uint64_t root = pond_open(), tab = pond_session(root);
    assert(pond_register(root, book, "sales", ""));
    finished(root);
    assert(pond_replace(root, "sales_Stable", book, "fresh_New", "Stable"));
    finished(root);
    assert(pond_register(root, other, "fresh_Extra", ""));
    finished(root);
    assert(pond_start(tab, "alias:fresh_New", "", "", 0, false, 0, 12));
    finished(tab);
    expect(tab, 6, 0, 0, "DOUBLE");
    expect(tab, 2, 0, 0, "1.0");

    // Enough metadata to stage the new list, but no worksheet to bind.
    // The transaction must restore the original views and permission set.
    struct archive *archive = archive_write_new();
    assert(archive && archive_write_set_format_zip(archive) == ARCHIVE_OK);
    assert(archive_write_open_filename(archive, broken) == ARCHIVE_OK);
    struct archive_entry *entry = archive_entry_new();
    archive_entry_set_pathname(entry, "xl/workbook.xml");
    archive_entry_set_filetype(entry, AE_IFREG);
    const char *xml = "<workbook><sheets><sheet name='Stable'/></sheets></workbook>";
    archive_entry_set_size(entry, strlen(xml));
    assert(archive_write_header(archive, entry) == ARCHIVE_OK);
    assert(archive_write_data(archive, xml, strlen(xml)) == (la_ssize_t)strlen(xml));
    archive_entry_free(entry);
    assert(archive_write_free(archive) == ARCHIVE_OK);
    assert(pond_workbook(root, "sales_Gone", broken));
    failed(root, "");
    assert(pond_workbook(root, "sales_Gone", other));
    failed(root, "Excel workbook");
    assert(pond_workbook(root, "sales_Gone", blank));
    failed(root, "no data");
    assert(!pond_count(root, 15) && !pond_protected_path(root, blank));
    // Failing the second view after the first one was installed must roll
    // back the earlier DDL and leave an unrelated SQL table unchanged.
    submit(root, "CREATE TABLE pondpilot.main.conflict_Taken AS SELECT 123 AS n");
    assert(pond_workbook(root, "sales_Gone", conflict));
    failed(root, "already exists");
    submit(root, "FROM pondpilot.main.conflict_Taken");
    expect(root, 2, 0, 0, "123");
    assert(!pond_protected_path(tab, conflict));
    assert(!pond_protected_path(tab, broken) && pond_protected_path(tab, book));
    assert(pond_count(root, 8) == 3);
    submit(root, "SELECT a.id+b.id FROM fresh_New a, sales_Gone b");
    expect(root, 2, 0, 0, "3.0");
    assert(pond_start(tab, "", "", "", 0, false, 0, 12));
    finished(tab);

    // A generated name collides with a renamed unchanged sheet that comes
    // later in the new file. Another collides with an unrelated CSV.
    assert(pond_workbook(root, "sales_Gone", next));
    finished(root);
    assert(pond_count(root, 15) == 1);
    char *canonical_next = canonical(next);
    expect(root, 15, 0, 0, canonical_next);
    expect(root, 15, 0, 1, "No data");
    free(canonical_next);
    assert(pond_count(root, 8) == 4 && !pond_protected_path(tab, book) && pond_protected_path(tab, next));
    expect(root, 8, 1, 0, "fresh_New_1");
    expect(root, 8, 2, 0, "fresh_New");
    expect(root, 8, 2, 2, "Stable");
    expect(root, 8, 3, 0, "fresh_Extra_1");
    assert(pond_start(tab, "", "", "", 0, false, 0, 12));
    failed(tab, "source has changed");
    rejects(tab, "FROM sales_Gone", "does not exist");
    submit(tab, "SELECT a.id,b.id,c.id,d.id FROM fresh_New a,fresh_New_1 b,fresh_Extra_1 c,fresh_Extra d");
    expect(tab, 2, 0, 0, "11.0");
    expect(tab, 2, 0, 1, "10.0");
    expect(tab, 2, 0, 2, "12.0");
    expect(tab, 2, 0, 3, "99");

    // At startup the disk workbook can already differ from saved sheet
    // metadata. Reserve aliases even for sheets that are currently absent.
    uint64_t restored = pond_open();
    assert(restored && !pond_workbook(restored, "", ""));
    assert(pond_stage(restored, next, "fresh_New", "stable"));
    assert(pond_stage(restored, next, "fresh_New_1", "Gone"));
    assert(pond_stage(restored, next, "", "Extra"));
    assert(pond_workbook(restored, "", next));
    finished(restored);
    assert(!pond_register_batch(restored));
    assert(pond_count(restored, 8) == 2 && pond_count(restored, 15) == 1);
    expect(restored, 8, 0, 0, "fresh_New_2");
    expect(restored, 8, 0, 2, "New");
    expect(restored, 8, 1, 0, "fresh_New");
    expect(restored, 8, 1, 2, "Stable");
    submit(restored, "SELECT a.id, b.id FROM fresh_New a, fresh_New_2 b");
    expect(restored, 2, 0, 0, "11.0");
    expect(restored, 2, 0, 1, "10.0");
    assert(pond_stage(restored, next, "fresh_New", "New"));
    assert(pond_workbook(restored, "fresh_New_2", ""));
    failed(restored, "name is in use");
    assert(!pond_register_batch(restored) && pond_count(restored, 8) == 2);
    assert(pond_stage(restored, next, "", "New"));
    assert(pond_stage(restored, next, "", "No data"));
    assert(pond_stage(restored, next, "renamed", "Extra"));
    assert(pond_workbook(restored, "fresh_New", ""));
    finished(restored);
    assert(pond_count(restored, 8) == 2 && !pond_count(restored, 15));
    submit(restored, "SELECT a.id, b.id FROM fresh_New a, renamed b");
    expect(restored, 2, 0, 0, "11.0");
    expect(restored, 2, 0, 1, "12.0");
    assert(pond_stage(restored, single, "", "Stable"));
    assert(pond_workbook(restored, "fresh_New", single));
    failed(restored, "No Excel sheets");
    assert(!pond_register_batch(restored) && !pond_protected_path(restored, single));
    assert(pond_stage(restored, next, "moved", "Stable"));
    assert(pond_workbook(restored, "fresh_New", single));
    finished(restored);
    submit(restored, "SELECT id FROM moved");
    expect(restored, 2, 0, 0, "42.0");
    assert(pond_count(restored, 8) == 1 && !pond_protected_path(restored, next));

    // A newly discovered sheet must not take saved aliases belonging to a
    // different workbook still waiting to reconnect, even across case changes.
    assert(pond_stage(restored, next, "", ""));
    assert(pond_workbook(restored, "", next));
    failed(restored, "reserve a source name");
    assert(!pond_register_batch(restored) && !pond_protected_path(restored, next));
    assert(pond_stage(restored, next, "FRESH_new", ""));
    assert(pond_stage(restored, next, "fresh_New_1", ""));
    assert(pond_workbook(restored, "", next));
    finished(restored);
    assert(pond_count(restored, 8) == 4 && !pond_register_batch(restored));
    expect(restored, 8, 1, 0, "fresh_New_2");
    assert(pond_stage(restored, book, "fresh_New", "Stable"));
    assert(pond_stage(restored, book, "fresh_New_1", "Gone"));
    assert(pond_workbook(restored, "", book));
    finished(restored);
    submit(restored, "SELECT a.id, b.id, c.id FROM fresh_New a, fresh_New_1 b, fresh_New_2 c");
    expect(restored, 2, 0, 0, "1.0");
    expect(restored, 2, 0, 1, "2.0");
    expect(restored, 2, 0, 2, "10.0");

    // Removing a missing workbook by any sheet must remove all its aliases
    // and revoke the path without touching the other two workbooks.
    assert(!pond_remove_workbook(restored, "") && !pond_remove_workbook(restored, NULL));
    assert(pond_remove_workbook(root, "fresh_Extra"));
    failed(root, "Excel workbook");
    assert(pond_protected_path(root, other));
    uint64_t preview = pond_session(restored);
    assert(pond_start(preview, "alias:fresh_New", "", "", 0, false, 0, 12));
    finished(preview);
    char *away = format("%s/away.xlsx", dir);
    assert(!rename(book, away));
    assert(pond_remove_workbook(restored, "FRESH_NEW_1"));
    assert(!pond_remove_workbook(restored, "fresh_New"));
    finished(restored);
    assert(!rename(away, book));
    free(away);
    assert(pond_count(restored, 8) == 4 && !pond_protected_path(preview, book));
    assert(pond_protected_path(preview, single) && pond_protected_path(preview, next));
    assert(pond_start(preview, "", "", "", 0, false, 0, 12));
    failed(preview, "source has changed");
    assert(pond_remove_workbook(restored, "fresh_New"));
    failed(restored, "no longer registered");
    rejects(preview, "FROM fresh_New", "does not exist");
    rejects(preview, "FROM fresh_New_1", "does not exist");
    submit(preview, "SELECT a.id+b.id FROM moved a, fresh_New_2 b");
    expect(preview, 2, 0, 0, "52.0");

    // Simulate a view replaced outside the explorer. Its ownership check
    // fails after two earlier drops. Both must roll back with the grant
    // and the live preview, and the externally owned view must survive.
    assert(pond_start(preview, "alias:fresh_New_2", "", "", 0, false, 0, 12));
    finished(preview);
    assert(!duckdb_query(pond_result_conn(restored), "CREATE OR REPLACE VIEW fresh_Extra AS SELECT 456 AS id", NULL));
    assert(pond_remove_workbook(restored, "fresh_Stable"));
    failed(restored, "changed outside");
    assert(pond_count(restored, 8) == 4 && pond_protected_path(preview, next));
    assert(pond_start(preview, "", "", "", 0, false, 0, 12));
    finished(preview);
    expect(preview, 2, 0, 0, "10.0");
    submit(preview, "SELECT a.id+b.id,c.id FROM fresh_New_2 a, fresh_Stable b, fresh_Extra c");
    expect(preview, 2, 0, 0, "21.0");
    expect(preview, 2, 0, 1, "456");
    pond_close(preview);
    pond_close(restored);

    // A user prefix qualifies even a singleton. Explicit labels win,
    // and a reserved name stays unavailable on repeated re-discovery.
    assert(pond_named_workbook(root, "", single, "custom"));
    finished(root);
    submit(tab, "SELECT id FROM custom_Stable");
    expect(tab, 2, 0, 0, "42.0");
    for (int i = 0; i < 2; ++i) {
        assert(pond_stage(root, book, "CUSTOM_Stable", ""));
        assert(pond_stage(root, book, "Special", "Gone"));
        assert(pond_named_workbook(root, i ? "Special" : "custom_Stable", book, "custom"));
        finished(root);
        assert(!pond_register_batch(root));
        submit(tab, "SELECT a.id+b.id FROM custom_Stable_1 a, Special b");
        expect(tab, 2, 0, 0, "3.0");
    }
    assert(pond_named_workbook(root, "Special", "", "next"));
    finished(root);
    submit(tab, "SELECT a.id+b.id FROM next_Stable a, next_Gone b");
    expect(tab, 2, 0, 0, "3.0");
    assert(pond_remove_workbook(root, "next_Gone"));
    finished(root);

    assert(!rename(single, next));
    assert(pond_workbook(root, "fresh_New", ""));
    finished(root);
    assert(pond_count(root, 8) == 2 && !pond_count(root, 15));
    submit(root, "SELECT id FROM fresh_New");
    expect(root, 2, 0, 0, "42.0");
    pond_close(tab);
    pond_close(root);
    free(book); free(next); free(broken); free(single); free(other); free(dir); free(blank); free(conflict);
}

static ssize_t write_stats(const void *bytes, size_t length, void *ctx) {
    return fwrite(bytes, 1, length, ctx) == length ? (ssize_t)length : -1;
}

static void test_readstat_chunks(const char *base) {
    // Existing format fixtures all fit in one vector. Generate a real Stata
    // file to exercise pausing, resuming, early LIMIT and a partial last chunk.
    char *path = format("%s.chunks.dta", base);
    FILE *out = fopen(path, "wb");
    readstat_writer_t *writer = readstat_writer_init();
    assert(out && writer && !readstat_set_data_writer(writer, write_stats));
    assert(!readstat_writer_set_file_format_version(writer, 118));
    readstat_variable_t *number = readstat_add_variable(writer, "id", READSTAT_TYPE_INT32, 0);
    readstat_variable_t *label = readstat_add_variable(writer, "label", READSTAT_TYPE_STRING, 16);
    assert(number && label);
    int32_t total = (int32_t)duckdb_vector_size() * 3 + 17;
    assert(!readstat_begin_writing_dta(writer, out, total));
    for (int32_t i = 0; i < total; ++i) {
        assert(!readstat_begin_row(writer));
        if (!i) assert(!readstat_insert_missing_value(writer, number));
        else assert(!readstat_insert_int32_value(writer, number, i));
        assert(!readstat_insert_string_value(writer, label, i == total - 1 ? "last" : "row"));
        assert(!readstat_end_row(writer));
    }
    assert(!readstat_end_writing(writer) && !fclose(out));
    readstat_writer_free(writer);
    uint64_t id = run(path, "SELECT id FROM data LIMIT 1");
    expect(id, 0, 0, 0, "");
    assert(pond_read(id, 2, 0, 0, NULL, 0) == -1);
    submit(id, "SELECT count(*), count(id), max(id), arg_max(label, id) FROM data");
    char *rows = format("%d", total), *last = format("%d", total - 1);
    expect(id, 2, 0, 0, rows);
    expect(id, 2, 0, 1, last);
    expect(id, 2, 0, 2, last);
    expect(id, 2, 0, 3, "last");
    submit(id, "SELECT count(*) FROM data a JOIN data b USING (id)");
    expect(id, 2, 0, 0, last);
    pond_close(id);
    free(rows); free(last); free(path);
}

static void test_formats(const char *base) {
    const char *formats[] = {"dta", "sas7bdat", "sav", "zsav", "por", "xpt"};
    uint64_t id = pond_open();
    for (int i = 0; i < 6; ++i) {
        char *path = format("../tests/fixtures/readstat/sample.%s", formats[i]);
        char *resolved = canonical(path);
        char *file = literal(resolved);
        char *sql = format("SELECT count(*) FROM %s", file);
        rejects(id, sql, "could not open");
        assert(pond_start(id, path, "SELECT * FROM data", "", 0, false, 0, 12));
        free(path);
        finished(id);
        if (i < 2) {
            assert(pond_count(id, 0) == 5 && pond_count(id, 1) == 7);
            expect(id, 2, 0, 2, "2018-05-06");
            expect(id, 2, 1, 3, "1880-05-06 10:10:10");
            expect(id, 2, 3, 6, "16:10:10");
            assert(pond_read(id, 2, 4, 2, NULL, 0) == -1);
        } else {
            assert(pond_count(id, 0) == 3 && pond_count(id, 1) == 3);
            expect(id, 2, 0, 0, "Alice");
            expect(id, 2, 1, 2, "87.3");
        }
        submit(id, sql);
        expect(id, 2, 0, 0, i < 2 ? "5" : "3");
        free(resolved); free(file); free(sql);
    }
    char *large = format("%s.long.csv", base);
    FILE *f = fopen(large, "wb");
    assert(f && fputs("id,data\n1,'", f) >= 0);
    write_column(f, 3200000);
    assert(fputs("'\n2,'small data'\n3,'", f) >= 0);
    write_column(f, 17 * 1024 * 1024);
    // This line begins in one 32 MiB read buffer and ends in the next.
    assert(fputs("'\n4,'", f) >= 0);
    write_column(f, 13 * 1024 * 1024);
    assert(fputs("'\n5,last\n", f) >= 0 && !fclose(f));
    assert(pond_start(id, large, "", "", 0, false, 0, 12));
    finished(id);
    assert(pond_read(id, 5, 0, 1, NULL, 0) == 3200000);
    expect(id, 2, 1, 1, "small data");
    assert(pond_read(id, 5, 2, 1, NULL, 0) == 17 * 1024 * 1024);
    assert(pond_read(id, 5, 3, 1, NULL, 0) == 13 * 1024 * 1024);
    expect(id, 2, 4, 1, "last");
    free(large);

    char *over = format("%s.over.csv", base);
    f = fopen(over, "wb");
    assert(f && fputs("id,data\n1,", f) >= 0);
    write_column(f, 21 * 1024 * 1024);
    assert(fputs("\n2,ok\n", f) >= 0 && !fclose(f));
    assert(pond_register(id, over, "oversized", ""));
    failed(id, "20 MiB limit");
    assert(!pond_protected_path(id, over));
    free(over);

    char *quoted = format("%s.quoted.csv", base);
    write_text(quoted, "id,name\n1,\"a\"b\"c\"\n2,\"xx\"\n3,\"yy\"\n4,\"zz\"\n");
    assert(pond_start(id, quoted, "", "", 0, false, 0, 12));
    finished(id);
    expect(id, 2, 0, 1, "a\"b\"c");
    expect(id, 2, 1, 1, "xx");
    free(quoted);

    char *book = format("%s.book.xlsx", base);
    char *file = literal(book);
    char *copy = format("COPY (SELECT 1 AS id, 'apple' AS fruit) TO %s (FORMAT xlsx, HEADER TRUE, SHEET 'First'); "
                        "COPY (SELECT 2 AS id, 'lime' AS fruit) TO %s (FORMAT xlsx, HEADER TRUE, SHEET 'Second & last', MODE 'append')",
                        file, file);
    duckdb_database db = NULL;
    duckdb_connection conn = NULL;
    assert(!duckdb_open(NULL, &db) && pond_add_excel(db) && !duckdb_connect(db, &conn));
    duckdb_result copied = {0};
    if (duckdb_query(conn, copy, &copied)) { fprintf(stderr,"Fixture: %s\n", duckdb_result_error(&copied)); abort(); }
    duckdb_destroy_result(&copied);
    assert(pond_register(id, book, "fruits", ""));
    finished(id);
    submit(id, "SELECT x.fruit, y.fruit FROM pondpilot.main.fruits_First x, pondpilot.main.\"fruits_Second & last\" y");
    expect(id, 2, 0, 0, "apple");
    expect(id, 2, 0, 1, "lime");
    free(file);
    free(copy);
    free(book);
    char *malformed = format("%s.fail.xlsx", base);
    write_text(malformed, "broken archive");
    char *read = format("SELECT * FROM read_xlsx('%s')", malformed);
    for (int i = 0; i < 3; ++i) assert(duckdb_query(conn, read, NULL) == DuckDBError);
    free(read);
    free(malformed);
    duckdb_disconnect(&conn);
    duckdb_close(&db);
    pond_close(id);
}

static void page(uint64_t id, const char *filter, const char *order, uint64_t offset, uint64_t total, const char *first) {
    assert(pond_order(id, order) && pond_start(id, "", "", filter, 0, false, offset, 12));
    finished(id);
    if (pond_count(id, 0) != total) fprintf(stderr, "Expected %" PRIu64 " rows, got %" PRIu64 "\n", total, pond_count(id, 0));
    assert(pond_count(id, 0) == total);
    if (first) expect(id, 2, 0, 0, first);
}

static void open_result(uint64_t id, const char *sql) {
    assert(pond_order(id, "")); // the grid sends its own order with each run
    submit(id, sql);
}

// Reading a large table must not copy it. Everything that a snapshot
// guarantees within one result still has to hold for its pages.
static void test_live(void) {
    uint64_t a = pond_open(), b = pond_session(a);
    Query *q = (Query *)(uintptr_t)a;
    assert(a && b);
    // The app asks for 128 rows a page. Below that, a sort reads every column
    // of the whole table for each one.
    open_result(a, "SELECT current_setting('late_materialization_max_rows') >= 128 AND "
                   "current_setting('dynamic_or_filter_threshold') >= 128 AND current_setting('parquet_metadata_cache')");
    expect(a, 2, 0, 0, "true");
    open_result(a, "CREATE TABLE facts AS SELECT i AS id, (i % 3)::INTEGER AS grp, 'row ' || i AS label FROM range(1200000) t(i)");
    open_result(a, "SELECT * FROM facts");
    assert(q->live && q->keyed && pond_count(a, 0) == 1200000 && pond_count(a, 1) == 3);
    expect(a, 1, 0, 2, "label");
    expect(a, 6, 0, 1, "INTEGER");
    page(a, "", "", 1199995, 1200000, "1199995");
    assert(pond_count(a, 2) == 5);
    // Rows that tie keep the order of the table on every page.
    page(a, "", "-2", 0, 1200000, "2");
    page(a, "", "-2", 12, 1200000, "38");
    page(a, "", "2,-1", 0, 1200000, "1199997");
    page(a, "ROW 119999", "", 0, 11, "119999");
    page(a, "row 119999", "-1", 0, 11, "1199999");
    assert(pond_inspect(a, "SELECT count(*), sum(id) FROM temp.main.pond_visible"));
    finished(a);
    expect(a, 12, 0, 0, "11");
    // Late pages come from an index, which must agree with the early ones.
    page(a, "", "-2", 9996, 1200000, "29990");
    assert(!q->indexed);
    page(a, "", "-2", 400000, 1200000, "1");
    assert(q->indexed && pond_count(a, 21));
    // Totals and copies find rows by their place, in the order of the grid.
    // The rows of one range, and of all of them, don't need that order.
    static const struct { const char *sql, *want; } reads[] = {
        {"SELECT count(*) || ' ' || sum(id) FROM temp.main.pond_set", "1200000 719999400000"},
        {"SELECT string_agg(id, ' ' ORDER BY pond_number) FROM temp.main.pond_numbered WHERE pond_number BETWEEN 400000 AND 400002", "1 4 7"},
        {"SELECT string_agg(id, ' ' ORDER BY pond_number) FROM temp.main.pond_numbered WHERE pond_number IN (0, 1199999)", "2 1199997"},
        {"SELECT string_agg(id, ' ') FROM (SELECT * FROM temp.main.pond_visible LIMIT 2 OFFSET 400000)", "1 4"},
    };
    for (size_t i = 0; i < sizeof(reads) / sizeof(*reads); i++) {
        assert(pond_inspect(a, reads[i].sql));
        finished(a);
        expect(a, 12, 0, 0, reads[i].want);
    }
    for (int all = 0; all < 2; all++) {
        char *sql = pond_result_sql(a, all ? 0 : 400000, all ? 0 : 3);
        char *list = format("SELECT string_agg(id, ' ') FROM (SELECT * FROM (%s) LIMIT 3)", sql);
        assert(sql && pond_inspect(a, list));
        finished(a);
        expect(a, 12, 0, 0, all ? "2 5 8" : "1 4 7");
        free(list);
        free(sql);
    }
    page(a, "", "-2", 400012, 1200000, "37");
    page(a, "", "-2", 12, 1200000, "38");
    assert(q->indexed);
    page(a, "", "-2,-1", 400000, 1200000, "1199998");
    page(a, "row 11", "", 0, 111111, "11");
    // A search without a space looks at each column on its own.
    page(a, "119999", "", 0, 12, "119999");
    page(a, "119999", "2", 4, 12, "1199992");
    page(a, "ROW", "", 1199999, 1200000, "1199999");
    page(a, "2 row 1", "", 0, 103702, "11");
    page(a, "nowhere", "", 0, 0, NULL);
    page(a, "row 11", "", 111099, 111111, "1199988");
    // After a write in another tab the index is old. Totals search again.
    submit(b, "UPDATE facts SET label = 'gone' WHERE id = 11");
    assert(!pond_count(a, 21) && pond_inspect(a, "SELECT count(*) || ' ' || min(id) FROM temp.main.pond_set"));
    finished(a);
    expect(a, 12, 0, 0, "111110 110");
    submit(b, "UPDATE facts SET label = 'row 11' WHERE id = 11");
    page(a, "row 11", "-1", 111110, 111111, "11");
    page(a, "", "", 600000, 1200000, "600000");

    open_result(a, "SELECT id, grp FROM facts WHERE grp = 1 ORDER BY grp");
    assert(q->live && pond_count(a, 0) == 400000);
    open_result(a, "SELECT id, grp AS id FROM facts ORDER BY grp");
    assert(q->live && q->keyed && pond_count(a, 0) == 1200000);
    expect(a, 1, 0, 1, "id");
    expect(a, 2, 0, 0, "0");
    page(a, "", "", 12, 1200000, "36");
    page(a, "", "", 1199988, 1200000, "1199966");
    // A result column can have the name of the row number.
    const char *names[] = {"rowid", "pond_rowid", "ROWID"};
    for (size_t i = 0; i < sizeof(names) / sizeof(*names); i++) {
        char *sql = format("SELECT grp AS %s, id FROM facts ORDER BY grp DESC", names[i]);
        open_result(a, sql);
        free(sql);
        assert(q->live && !q->keyed && pond_count(a, 1) == 2);
        expect(a, 1, 0, 0, names[i]);
        expect(a, 2, 0, 1, "2");
        page(a, "", "", 12, 1200000, "2");
        expect(a, 2, 0, 1, "38");
        page(a, "", "-2", 400000, 1200000, "1");
        expect(a, 2, 0, 1, "799999");
    }
    // A query can start with a search or a sort. Its first rows are complete
    // as soon as they can be read.
    static const struct { const char *filter, *order, *first; uint64_t total; } starts[] = {
        {"119999", "", "119999", 12}, {"row 11", "", "11", 111111}, {"", "-2", "2", 1200000}, {"119999", "-1", "1199999", 12},
    };
    for (size_t i = 0; i < sizeof(starts) / sizeof(*starts); i++) {
        assert(pond_order(a, starts[i].order) &&
               pond_start(a, "", "SELECT * FROM facts", starts[i].filter, 0, false, 0, 12));
        while (!pond_ready(a)) if (pond_count(a, 2)) expect(a, 2, 0, 0, starts[i].first);
        finished(a);
        assert(pond_count(a, 1) == 3 && pond_count(a, 0) == starts[i].total);
        expect(a, 2, 0, 0, starts[i].first);
    }
    open_result(a, "SELECT * FROM facts WHERE grp <> 0");
    page(a, "", "", 799988, 800000, "1199983");
    open_result(a, "CREATE VIEW recent AS SELECT * FROM facts");
    open_result(a, "SELECT * FROM recent ORDER BY grp DESC");
    assert(q->live && !q->keyed);
    page(a, "", "", 12, 1200000, "38");
    page(a, "", "2", 12, 1200000, "36");
    open_result(a, "CREATE TABLE named AS SELECT 7 AS rowid, id FROM facts");
    open_result(a, "SELECT * FROM named");
    assert(q->live && !q->keyed && pond_count(a, 0) == 1200000);

    // These would differ between pages, or repeat expensive work for each.
    const char *fixed[] = {
        "SELECT id, random() FROM facts", "SELECT id, now() FROM facts", "SELECT f.id FROM facts f JOIN named n USING (id)",
        "SELECT DISTINCT id FROM facts", "SELECT id, row_number() OVER () FROM facts", "SELECT * FROM (SELECT * FROM facts ORDER BY label)",
        "SELECT id FROM facts WHERE id > (SELECT min(id) FROM named)", "SELECT id FROM facts UNION ALL SELECT id FROM named",
        "SELECT * FROM range(1200000)", "SELECT * FROM facts LIMIT 5000",
    };
    for (size_t i = 0; i < sizeof(fixed) / sizeof(*fixed); i++) { open_result(a, fixed[i]); assert(!q->live); }

    // A snapshot ignores later writes. A live result counts its rows again.
    submit(b, "SELECT * FROM facts LIMIT 100");
    open_result(a, "SELECT * FROM facts");
    submit(b, "DELETE FROM facts WHERE id >= 1100000");
    page(a, "", "", 1099999, 1100000, "1099999");
    page(a, "", "-1", 1099000, 1100000, "999");
    submit(b, "DELETE FROM facts WHERE id = 999");
    page(a, "", "-1", 1099000, 1099999, "998");
    // The numbers of a late page are gone once nothing uses them.
    const char *kept = "SELECT count(*) FROM duckdb_tables() WHERE table_name = 'pond_rows'";
    assert(q->indexed && pond_inspect(a, kept));
    finished(a);
    expect(a, 12, 0, 0, "1");
    page(a, "", "", 0, 1099999, "0");
    assert(!q->indexed && pond_inspect(a, kept));
    finished(a);
    expect(a, 12, 0, 0, "0");
    // A new or changed file can also be behind a live result.
    uint64_t writes = atomic_load(&q->workspace->writes);
    assert(pond_register(b, "../docs/sample-data/regional_sales_metrics_2024.csv", "regions", ""));
    finished(b);
    assert(atomic_load(&q->workspace->writes) > writes);
    submit(b, "DROP VIEW recent; DROP TABLE facts");
    assert(pond_start(a, "", "", "", 0, false, 0, 12));
    failed(a, "facts");
    open_result(a, "SELECT 1");
    assert(!q->live);
    pond_close(b);
    pond_close(a);
}

static void write_file(const char *path, const char *text) {
    FILE *file = fopen(path, "w");
    assert(file && fputs(text, file) >= 0 && !fclose(file));
}

// A checkpoint can merge what a DELETE left and number the rows again.
static void test_checkpoint_elsewhere(const char *base) {
    char *file = format("%s.checkpoint.duckdb", base);
    uint64_t db = pond_workspace(file), a = pond_session(db), b = pond_session(db);
    assert(db && a && b);
    submit(b, "CREATE TABLE facts AS SELECT i AS id, (i % 1000) AS k FROM range(3000000) t(i)");
    open_result(a, "SELECT * FROM facts");
    page(a, "", "2", 500000, 3000000, "2000166");
    submit(b, "DELETE FROM facts WHERE id % 4 <> 0");
    for (int i = 0; i < 3; i++) {
        page(a, "", "2", 500000, 750000, "2000664");
        expect(a, 2, 0, 1, "664");
        assert(pond_count(a, 2) == 12 && pond_count(a, 21));
        assert(pond_inspect(a, "SELECT count(*) || ' ' || min(k) FROM temp.main.pond_numbered WHERE pond_number BETWEEN 500000 AND 500099"));
        finished(a);
        expect(a, 12, 0, 0, "100 664");
        uint64_t writes = pond_count(a, 23);
        submit(db, i ? "VACUUM" : "CHECKPOINT pondpilot");
        // The app checkpoints after writes. This isn't one, or it never stops.
        assert(!pond_count(a, 21) && pond_count(a, 23) == writes);
    }
    // While one runs, a table can have either set of row numbers. Pages must
    // neither read an index nor make one.
    Workspace *w = ((Query *)(uintptr_t)a)->workspace;
    page(a, "", "2", 500000, 750000, "2000664");
    assert(pond_count(a, 21));
    note_checkpoint(w, true);
    assert(!pond_count(a, 21));
    for (int i = 0; i < 2; i++) {
        page(a, "", "2", 500000, 750000, "2000664");
        assert(!pond_count(a, 21));
        page(a, "664", "", 12, 5397, NULL);
        assert(!pond_count(a, 21));
    }
    note_checkpoint(w, false);
    page(a, "", "2", 500000, 750000, "2000664");
    assert(pond_count(a, 21));
    // Read pages while real ones run. Each has the rows of one state.
    submit(b, "INSERT INTO facts SELECT i * 4 + 3, 2000 FROM range(300000) t(i)");
    submit(b, "DELETE FROM facts WHERE k = 2000");
    assert(pond_start(db, "", "CHECKPOINT pondpilot", "", 0, false, 0, 12));
    do page(a, "", "2", 500000, 750000, "2000664"); while (!pond_ready(db));
    finished(db);
    // DuckDB must not start its own, and a function must not hide one.
    submit(b, "SELECT current_setting('checkpoint_threshold')");
    expect(b, 2, 0, 0, "931.3 GiB");
    assert(pond_start(b, "", "SELECT * FROM checkpoint ( 'pondpilot')", "", 0, false, 0, 12));
    failed(b, "not permitted");
    submit(b, "SELECT 5 AS checkpoint, \"checkpoint\" + 1 FROM (SELECT 7 AS checkpoint)");
    expect(b, 2, 0, 1, "8");
    pond_close(b);
    pond_close(a);
    pond_close(db);
    unlink(file);
    free(file);
}

// Files leave together or not at all.
static void test_remove_batch(const char *base) {
    uint64_t a = pond_open();
    Query *q = (Query *)(uintptr_t)a;
    char *files[4], name[8];
    assert(a);
    for (int i = 0; i < 4; i++) {
        files[i] = format("%s.batch%d.csv", base, i);
        FILE *f = fopen(files[i], "w");
        assert(f && fprintf(f, "id\n%d\n", i) > 0 && !fclose(f));
        snprintf(name, sizeof(name), "f%d", i);
        assert(pond_register(a, files[i], name, ""));
        finished(a);
    }
    assert(!pond_remove_batch(a) && pond_count(a, 8) == 4);
    assert(!duckdb_query(q->conn, "DROP VIEW pondpilot.main.f2", NULL));
    for (int i = 1; i < 4; i++) {
        snprintf(name, sizeof(name), "F%d", i);
        assert(pond_stage(a, files[i], name, ""));
    }
    assert(pond_remove_batch(a));
    failed(a, "changed outside the explorer");
    for (int i = 0; i < 4; i++) assert(pond_protected_path(a, files[i]) && pond_known_path(a, files[i]));
    submit(a, "SELECT id FROM f3");
    expect(a, 2, 0, 0, "3");
    assert(pond_stage(a, files[1], "f1", "") && pond_stage(a, files[3], "f3", "") && pond_remove_batch(a));
    finished(a);
    assert(pond_count(a, 8) == 2 && !pond_protected_path(a, files[1]) && !pond_known_path(a, files[3]));
    assert(pond_protected_path(a, files[0]) && pond_start(a, "", "SELECT * FROM f1", "", 0, false, 0, 12));
    failed(a, "f1");
    submit(a, "SELECT id FROM f0");
    expect(a, 2, 0, 0, "0");
    for (int i = 0; i < 4; i++) { unlink(files[i]); free(files[i]); }
    pond_close(a);
}

// An import holds the catalog until it is done. The window and the pages of
// other tabs must not wait for it.
static void test_import_elsewhere(const char *csv) {
    uint64_t a = pond_open(), b = pond_session(a);
    Workspace *w = ((Query *)(uintptr_t)a)->workspace;
    assert(a && b && pond_register(a, csv, "regions", ""));
    finished(a);
    open_result(b, "SELECT i AS id FROM range(5000) t(i)");
    page(b, "", "", 12, 5000, "12");
    assert(!pthread_mutex_lock(&w->mutation) && !pthread_rwlock_wrlock(&w->catalog));
    assert(pond_known_path(b, csv) && !pond_known_path(b, "elsewhere.csv"));
    page(b, "", "", 24, 5000, "24");
    page(b, "", "-1", 0, 5000, "4999");
    assert(!pthread_rwlock_unlock(&w->catalog) && !pthread_mutex_unlock(&w->mutation));
    // With another revision there is something to check, so the page waits.
    w->revision++;
    assert(!pthread_rwlock_wrlock(&w->catalog) && pond_order(b, "") && pond_start(b, "", "", "", 0, false, 36, 12));
    usleep(50000);
    assert(!pond_ready(b) && !pthread_rwlock_unlock(&w->catalog));
    finished(b);
    expect(b, 2, 0, 0, "36");
    pond_close(b);
    pond_close(a);
}

// A join or an aggregate is stored. Its pages, sorts and searches must agree
// with DuckDB's own answer, wherever the rows are in the store.
static void test_stored(void) {
    uint64_t a = pond_open();
    Query *q = (Query *)(uintptr_t)a;
    assert(a);
    for (int small = 0; small < 2; small++) {
        const uint64_t rows = small ? 5000 : 150000;
        char *sql = format("SELECT i AS id, (i %% 3)::INTEGER AS grp, CASE WHEN i %% 7 = 0 THEN NULL ELSE 'row ' || i END AS label, "
                           "{'a': i, 'b': ['x' || i, NULL]} AS deep, i AS id FROM range(%llu) t(i) ORDER BY i", (unsigned long long)rows);
        open_result(a, sql);
        assert(!q->live && q->numbered && q->keyed == !small && pond_count(a, 0) == rows && pond_count(a, 1) == 5);
        expect(a, 1, 0, 4, "id");
        // 2048 rows are stored together. Cross that edge, and the end.
        const uint64_t at[] = {0, 2040, 2047, 2048, 4090, rows - 5};
        for (size_t i = 0; i < sizeof(at) / sizeof(*at); i++) {
            char first[32], deep[96];
            snprintf(first, sizeof(first), "%llu", (unsigned long long)at[i]);
            page(a, "", "", at[i], rows, first);
            assert(pond_count(a, 2) == (at[i] == rows - 5 ? 5 : 12));
            snprintf(deep, sizeof(deep), "{'a': %llu, 'b': [x%llu, NULL]}", (unsigned long long)at[i] + 4, (unsigned long long)at[i] + 4);
            expect(a, 5, 4, 3, deep);
            uint64_t empty = (7 - at[i] % 7) % 7;
            if (empty < 5) assert(pond_read(a, 2, empty, 2, NULL, 0) == -1);
        }
        page(a, "", "", rows + 10, rows, NULL);
        assert(!pond_count(a, 2));
        page(a, "", "-2", 0, rows, "2");
        page(a, "", "-2", 12, rows, "38");
        page(a, "", "2,-1", 0, rows, small ? "4998" : "149997");
        page(a, "row 4999", "", 0, small ? 1 : 10, "4999");
        page(a, "4998", "-1", 0, small ? 1 : 35, small ? "4998" : "149989");
        page(a, "nowhere", "", 0, 0, NULL);
        if (!small) {
            page(a, "", "-2", 100000, rows, "0");
            assert(q->indexed);
            page(a, "", "-2", 100012, rows, "36");
            page(a, "", "-2", 12, rows, "38");
            page(a, "row 1", "", 40000, 52381, "135556");
        }
        assert(pond_inspect(a, "SELECT count(*), sum(id) FROM temp.main.pond_visible"));
        finished(a);
        expect(a, 12, 0, 0, small ? "0" : "52381");
        free(sql);
    }
    const char *names[] = {"rowid", "pond_rowid"};
    for (size_t i = 0; i < 2; i++) {
        char *sql = format("SELECT i %% 3 AS %s, i AS id FROM range(150000) t(i) ORDER BY i", names[i]);
        open_result(a, sql);
        free(sql);
        assert(!q->numbered && !q->keyed);
        page(a, "", "", 2050, 150000, "1");
        page(a, "", "-1", 100000, 150000, "0");
        expect(a, 2, 0, 1, "0");
    }
    pond_close(a);
}

// A download only becomes an extension when every byte is the pinned one.
static void test_plugins(const char *base) {
    char *home = format("%s.home", base), *part, *file;
    char path[4097] = {0}, url[513] = {0};
    char *old_home = getenv("HOME") ? strdup(getenv("HOME")) : NULL;
    char *old_data = getenv("XDG_DATA_HOME") ? strdup(getenv("XDG_DATA_HOME")) : NULL;
    char *old_bundle = getenv("POND_DUCKDB_EXTENSIONS") ? strdup(getenv("POND_DUCKDB_EXTENSIONS")) : NULL;
    assert(old_bundle && !setenv("HOME", home, 1) && !setenv("XDG_DATA_HOME", home, 1));
    assert(!setenv("POND_DUCKDB_EXTENSIONS", "/nonexistent", 1) && !mkdir(home, 0700));
    assert(pond_plugin_bytes("quack") > 1000000 && !pond_plugin_installed("quack"));
    assert(!pond_plugin_bytes("excel") && pond_plugin_location("../quack", 1, path, 4096) < 0);
    assert(pond_plugin_location("quack", 0, url, 512) > 0 && strstr(url, "https://extensions.duckdb.org/v2.0.1/") == url);
    assert(pond_plugin_location("quack", 1, path, 4096) > 0 && !strncmp(path, home, strlen(home)));
    part = strdup(path);
    file = strndup(path, strlen(path) - 5);
    write_file(part, "not an extension");
    assert(!pond_plugin_install("quack") && access(part, F_OK) && access(file, F_OK) && !pond_plugin_installed("quack"));

    // An unsigned file can't be loaded either, wherever it came from.
    uint64_t id = pond_open();
    write_file(file, "not an extension");
    assert(pond_plugin_installed("quack") && !pond_remote_load(id, "quack"));
    assert(pond_plugin_remove("quack") && !pond_plugin_installed("quack") && !pond_plugin_remove("quack"));

    char *lite = format("%s.lite.db", base);
    FILE *out = fopen(lite, "wb");
    assert(out && fwrite("SQLite format 3", 1, 16, out) == 16 && !fclose(out) && pond_sqlite_file(lite));
    assert(pond_register(id, lite, "", ""));
    failed(id, "SQLite support isn't installed");
    submit(id, "SELECT 1");
    pond_close(id);
    assert(!remove(lite));
    if (old_home) setenv("HOME", old_home, 1);
    if (old_data) setenv("XDG_DATA_HOME", old_data, 1); else unsetenv("XDG_DATA_HOME");
    setenv("POND_DUCKDB_EXTENSIONS", old_bundle, 1);
    free(lite); free(old_home); free(old_data); free(old_bundle); free(part); free(file); free(home);
}

// One view that no longer works must not take the rest of the file, or any
// other source, out of the explorer.
static void test_sqlite(const char *base) {
    char *path = format("%s.broken'views.sqlite", base), *file = literal(path);
    char *dir = literal(getenv("POND_DUCKDB_EXTENSIONS"));
    duckdb_database db = NULL;
    duckdb_connection conn = NULL;
    assert(file && dir && !duckdb_open(NULL, &db) && !duckdb_connect(db, &conn));
    char *setup = format("SET extension_directory=%s; LOAD sqlite_scanner; ATTACH %s AS made (TYPE sqlite); "
        "CREATE TABLE made.orders AS SELECT 7 AS id; CREATE TABLE made.gone AS SELECT 1 AS id; "
        "CREATE VIEW made.healthy AS SELECT id FROM made.orders; CREATE VIEW made.stale AS SELECT id FROM made.gone; "
        "DROP TABLE made.gone; DETACH made", dir, file);
    duckdb_result result = {0};
    if (duckdb_query(conn, setup, &result)) { fprintf(stderr, "SQLite fixture: %s\n", duckdb_result_error(&result)); abort(); }
    duckdb_destroy_result(&result);
    duckdb_disconnect(&conn);
    duckdb_close(&db);

    uint64_t root = pond_open(), reader = pond_session(root);
    submit(root, "CREATE TABLE pondpilot.main.mine AS SELECT 1 AS n");
    assert(root && reader && pond_register(root, path, "l'ite", ""));
    finished(root);
    expect(root, 8, 0, 3, "\"l'ite\".\"main\".\"orders\"");
    assert(pond_describe(root));
    finished(root);
    const char *tables[] = {"\"l'ite\".\"main\".\"healthy\"", "\"l'ite\".\"main\".\"orders\"", "\"l'ite\".\"main\".\"stale\"",
                            "\"pondpilot\".\"main\".\"mine\""};
    const char *types[] = {"VIEW", "BASE TABLE", "VIEW", "BASE TABLE"};
    assert(pond_count(root, 4) == 4);
    for (uint64_t i = 0; i < 4; i++) {
        expect(root, 4, i, 0, tables[i]);
        expect(root, 4, i, 4, types[i]);
    }
    submit(reader, "SELECT a.id + b.id FROM \"l'ite\".main.orders a, \"l'ite\".main.healthy b");
    expect(reader, 2, 0, 0, "14");
    rejects(reader, "SELECT * FROM \"l'ite\".main.stale", "no such table");
    // A change that fails keeps the source.
    char *bad = format("%s.bad.duckdb", base);
    write_text(bad, "not a database");
    assert(pond_replace(root, "l'ite", bad, "l'ite", ""));
    failed(root, "");
    assert(pond_count(root, 8) == 1);
    submit(reader, "SELECT id FROM \"l'ite\".main.orders");
    expect(reader, 2, 0, 0, "7");
    assert(pond_remove(root, "l'ite"));
    finished(root);
    assert(pond_count(root, 8) == 0 && pond_count(root, 4) == 1 && !pond_protected_path(reader, path));

    // Nobody can remove a file that is gone if this has to read it once more.
    assert(pond_register(root, path, "l'ite", ""));
    finished(root);
    assert(!rename(path, bad) && pond_remove(root, "l'ite"));
    finished(root);
    assert(!rename(bad, path));
    free(bad);
    assert(pond_count(root, 8) == 0 && pond_count(root, 4) == 1 && !pond_protected_path(reader, path));
    pond_close(reader);
    pond_close(root);
    assert(!remove(path));
    free(setup); free(dir); free(file); free(path);
}

// The Mac app has these two without the description and signature that DuckDB
// puts behind the library, because its own signature covers them.
static void test_own_extensions(const char *base) {
    const char *names[] = {"httpfs", "avro"}, *proof[] = {
        "SELECT CASE WHEN count(*) = 0 THEN error('missing') END FROM duckdb_secret_types() WHERE type='s3'",
        "SELECT CASE WHEN count(*) = 0 THEN error('missing') END FROM duckdb_functions() WHERE function_name='read_avro'"};
    duckdb_database db = NULL;
    duckdb_connection conn = NULL;
    assert(!duckdb_open(NULL, &db) && !duckdb_connect(db, &conn));
    for (int i = 0; i < 2; i++) {
        char *from = format("%s/v2.0.1/" POND_PLATFORM "/%s.duckdb_extension", getenv("POND_DUCKDB_EXTENSIONS"), names[i]);
        char *to = format("%s.%s.duckdb_extension", base, names[i]), error[512] = {0};
        assert(duckdb_query(conn, proof[i], NULL) != DuckDBSuccess);
        FILE *in = fopen(from, "rb"), *out = fopen(to, "wb");
        assert(in && out && !fseek(in, 0, SEEK_END));
        long left = ftell(in) - 534;
        assert(left > 100000 && !fseek(in, 0, SEEK_SET));
        char block[65536];
        while (left > 0) {
            size_t n = fread(block, 1, left < (long)sizeof(block) ? (size_t)left : sizeof(block), in);
            assert(n && fwrite(block, 1, n, out) == n);
            left -= (long)n;
        }
        assert(!fclose(in) && !fclose(out));
        // From anywhere else, the signature of DuckDB is still required.
        assert(!pond_plugin_load(conn, names[i], to, false, error, sizeof(error)) && *error);
        *error = 0;
        if (!pond_plugin_load_ours(conn, names[i], to, error, sizeof(error))) { fprintf(stderr, "%s: %s\n", names[i], error); abort(); }
        assert(duckdb_query(conn, proof[i], NULL) == DuckDBSuccess);
        assert(!remove(to));
        free(from); free(to);
    }
    duckdb_disconnect(&conn);
    duckdb_close(&db);
}

static void test_policy(void) {
    uint64_t id = pond_open();
    assert(id);
    submit(id, "SELECT current_setting('temp_directory')");
    char *scratch = cell_string(&((Query *)(uintptr_t)id)->page, 0, 0);
    struct stat st;
    assert(scratch && !stat(scratch, &st) && S_ISDIR(st.st_mode) && !(st.st_mode & 077));
    uint64_t other = pond_open(), session = pond_session(id);
    assert(other && session && strcmp(scratch, ((Query *)(uintptr_t)other)->workspace->scratch));
    pond_close(other);
    char *secret = format("%s/private.csv", scratch);
    write_text(secret, "id\n1\n");
    char *file = literal(secret);
    char *read = format("SELECT * FROM read_csv(%s)", file);
    rejects(id, read, "Permission");
    free(read); free(file);
    assert(!unlink(secret));
    free(secret);
    const char *denied[] = {
        "BEGIN", "COMMIT", "ROLLBACK", "ABORT", "FORCE CHECKPOINT", "INSTALL excel", "LOAD excel",
        "COPY (SELECT 1) TO 'out.csv'", "IMPORT DATABASE 'tmp'", "EXPORT DATABASE 'tmp'",
        "SELECT * FROM duckdb_secrets()", "SELECT * FROM quack_serve()", "CALL quack_stop()",
        "SELECT * FROM iceberg_load_table_response()", "SELECT * FROM get_md_token()",
        "PRAGMA print_md_token", "SELECT * FROM MD_ACCESS_TOKENS()", "SET GLOBAL threads=1", "CREATE SECRET (TYPE S3)",
        "SET enable_external_access=true", "SET enable_server_cert_verification=false",
        "SET lock_configuration=false", "DETACH pondpilot", "ATTACH 'other.db' AS other"
    };
    for (size_t i = 0; i < sizeof(denied) / sizeof(*denied); i++) rejects(id, denied[i], "");
    submit(id, "SELECT 'CALL quack_stop()' AS msg");
    expect(id, 2, 0, 0, "CALL quack_stop()");
    pond_close(id);
    assert(!access(scratch, F_OK));
    pond_close(session);
    assert(access(scratch, F_OK) && errno == ENOENT);
    free(scratch);
}

// Keep hangs attributable to one phase as the I/O fixtures grow. Sanitizer
// runs have their own process deadline. Query polling remains bounded in both.
static void phase(const char *name) {
    fprintf(stderr, "DuckDB checks: %s\n", name);
#ifdef POND_PHASE_TIMEOUT
    alarm(POND_PHASE_TIMEOUT);
#endif
}

int main(int argc, char **argv) {
    assert(argc == 3);
    phase("query, session and catalog");
    assert(!getenv("http_proxy") && !getenv("HTTP_PROXY") && !getenv("https_proxy") &&
           !getenv("HTTPS_PROXY") && !getenv("all_proxy") && !getenv("ALL_PROXY"));
    const char *csv = "../docs/sample-data/regional_sales_metrics_2024.csv";
    duckdb_database db;
    duckdb_connection conn;
    assert(!duckdb_open(argv[1], &db));
    assert(!duckdb_connect(db, &conn));
    assert(!duckdb_query(conn, "CREATE TABLE sales AS SELECT * FROM '../docs/sample-data/regional_sales_metrics_2024.csv'", NULL));
    char *file = literal(argv[2]);
    char *copy;
    assert(asprintf(&copy, "COPY sales TO %s (FORMAT parquet)", file) >= 0);
    duckdb_result copied = {0};
    if (duckdb_query(conn, copy, &copied)) { fprintf(stderr,"Fixture: %s\n", duckdb_result_error(&copied)); abort(); }
    duckdb_destroy_result(&copied);
    free(copy);
    free(file);
    duckdb_disconnect(&conn);
    duckdb_close(&db);

    const char *paths[] = {csv, argv[1], argv[2]};
    for (int i = 0; i < 3; ++i) {
        uint64_t id = run(paths[i], "SELECT * FROM data;");
        expect(id, 0, 0, 0, "");
        assert(pond_count(id, 0) == 36 && pond_count(id, 2) == 12);
        expect(id, 1, 0, 1, "region");
        expect(id, 2, 0, 2, "54774");
        expect(id, 3, 1, 0, "region");
        assert(pond_start(id, "", "", "nOrTh", 1, true, 1, 5));
        wait_for_query(id);
        expect(id, 0, 0, 0, "");
        assert(pond_count(id, 0) == 12 && pond_count(id, 2) == 5);
        expect(id, 2, 0, 0, "2024-11");
        assert(pond_start(id, "", "", "doesn't exist", 0, false, 0, 12));
        wait_for_query(id);
        expect(id, 0, 0, 0, "");
        assert(!pond_count(id, 0) && pond_count(id, 1) == 8);
        pond_close(id);
    }
    uint64_t id = run(csv, "SELECT sum(total_revenue), NULL, '🦆' FROM data");
    expect(id, 2, 0, 0, "2182980");
    char buf[64];
    assert(pond_read(id, 2, 0, 1, buf, 64) < 0);
    assert(pond_read(id, 2, 0, 2, buf, 3) == 0);
    pond_close(id);

    // Clipboard length probes must include the full string, even for wide cells.
    id = run(csv, "SELECT repeat('é', 4096) AS long_text, [1,2] AS items, 1.50::DECIMAL(4,2) AS price");
    expect(id, 0, 0, 0, "");
    assert(pond_read(id, 5, 0, 0, buf, 64) == 8192);
    expect(id, 2, 0, 1, "[1, 2]");
    expect(id, 2, 0, 2, "1.50");
    pond_close(id);

    id = run(csv, "SELECT i FROM (VALUES (10), (2), (1)) nums(i)");
    assert(pond_start(id, "", "", "", 1, false, 0, 12));
    wait_for_query(id);
    expect(id, 2, 1, 0, "2");
    pond_close(id);

    id = pond_open();
    assert(pond_start(id, csv, "SELECT i FROM range(5000) t(i)", "", 0, false, 0, 5000));
    assert(!pond_start(id, "", "", "", 0, false, 0, 12));
    wait_for_query(id);
    expect(id, 2, 4999, 0, "4999");
    pond_close(id);

    const char *bad[] = {"DROP VIEW data", "COPY data TO 'outside'", "SELECT ???", "SELECT * FROM read_csv('/etc/hosts')"};
    for (int i = 0; i < 4; ++i) {
        id = run(csv, bad[i]);
        assert(pond_read(id, 0, 0, 0, buf, 64) > 0);
        pond_close(id);
    }
    id = pond_open();
    assert(pond_start(id, csv, "SELECT sum(i*j) FROM range(1000000) a(i), range(1000000) b(j)", "", 0, false, 0, 12));
    usleep(50000);
    pond_cancel(id);
    wait_for_query(id);
    expect(id, 0, 0, 0, "Query cancelled.");
    pond_close(id);
    id = pond_open();
    assert(pond_start(id, csv, "SELECT count(*) FROM data", "", 0, false, 0, 12));
    pond_close(id);
    test_workspace(argv[1]);
    test_rows();
    test_catalog_readers(csv);
    test_eager_read(csv);
    test_prepared();
    test_script_statements();
    test_live();
    test_stored();
    test_import_elsewhere(csv);
    test_remove_batch(argv[1]);
    test_checkpoint_elsewhere(argv[1]);
    phase("sources, attachments and batches");
    test_private_files(argv[1]);
    test_source_changes(argv[1]);
    test_sources(argv[1], argv[2]);
    test_attachments(argv[1]);
    test_file_views(argv[1]);
    test_batch(argv[1], argv[2]);
    phase("workbooks, large fields and policy");
    test_workbook(argv[1]);
    test_readstat_chunks(argv[1]);
    test_formats(argv[1]);
    test_policy();
    test_sqlite(argv[1]);
    test_own_extensions(argv[1]);
    test_plugins(argv[1]);
    puts("DuckDB integration checks passed");
}
