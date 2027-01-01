// Run through tests/databases.sh, against servers that hold tests/databases/*.sql.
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

#define PASSWORD "pa'ss w\\ord;\"1"

typedef struct {
    const char *kind, *port, *database, *user, *password, *ssl, *ca;
    bool test;
} Login;

static uint64_t db, a, b;
static const char *certificate;

static uint32_t settle(uint64_t h) {
    assert(h);
    uint32_t code;
    while ((code = pond_remote_poll(h)) == REMOTE_BUSY || code == REMOTE_UNLOCKING) usleep(1000);
    return code;
}

// The same statements as remote_plan in remote_config.blood.
static uint64_t login(Login l) {
    const bool pg = !strcmp(l.kind, "postgres"), verify = strstr(l.ssl, "verify") != NULL;
    char secret[800], attach[400], target[200];
    snprintf(target, sizeof(target), "%s://localhost:%s/%s", l.kind, l.port, l.database);
    if (!strcmp(l.kind, "mssql")) {
        // The port can be the name of an instance, whose port the client finds.
        const bool named = *l.port == '\\';
        if (named) snprintf(target, sizeof(target), "mssql://localhost:0/%s", l.database);
        snprintf(secret, sizeof(secret), "CREATE TEMPORARY SECRET pond_remote_probe IN pondpilot (TYPE mssql, HOST 'localhost%s%s, "
                 "DATABASE '%s', USER '%s', PASSWORD $1, USE_ENCRYPT %s, TRUST_SERVER_CERTIFICATE %s)", named ? l.port : "', PORT ", named ? "'" : l.port, l.database, l.user,
                 strcmp(l.ssl, "off") ? "true" : "false", strcmp(l.ssl, "require") ? "false" : "true");
        snprintf(attach, sizeof(attach), "ATTACH '' AS probe (TYPE mssql, SECRET 'pond_remote_probe', READ_ONLY, HIDDEN true)");
        return pond_remote_begin(db, l.test, l.kind, "probe", target, "", "", secret, attach, l.password, "", "", "", 0);
    }
    snprintf(secret, sizeof(secret), "CREATE TEMPORARY SECRET pond_remote_probe IN %s (TYPE %s, HOST 'localhost', PORT '%s', "
             "USER '%s', PASSWORD $1, DATABASE '%s', %s '%s'%s%s)", pg ? "pondpilot" : "memory", l.kind, l.port, l.user, l.database, pg ? "SSLMODE" : "SSL_MODE", l.ssl,
             verify ? pg ? ", SSLROOTCERT $2" : ", SSL_CA $2" : "", pg ? ", CONNECT_TIMEOUT '8'" : "");
    snprintf(attach, sizeof(attach), "ATTACH '%s' AS probe (TYPE %s, SECRET 'pond_remote_probe', READ_ONLY, HIDDEN true%s)",
             pg ? "" : "connect_timeout=8", l.kind, pg ? "" : ", SCHEMA 'sales'");
    return pond_remote_begin(db, l.test, l.kind, "probe", target, l.ca, "", secret, attach, l.password, "", "", "", 0);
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

static void raw(const char *sql) {
    duckdb_result result = {0};
    if (pond_attach_server(pond_result_conn(db), sql, &result) != DuckDBSuccess) {
        fprintf(stderr, "%s\n%s\n", sql, duckdb_result_error(&result));
        abort();
    }
    duckdb_destroy_result(&result);
}

// Scripts can't list secrets, so ask the engine.
static void secrets(const char *condition, int64_t count) {
    char sql[200];
    snprintf(sql, sizeof(sql), "SELECT count(*) FROM duckdb_secrets() WHERE %s", condition);
    duckdb_result result;
    assert(duckdb_query(pond_result_conn(db), sql, &result) == DuckDBSuccess);
    duckdb_data_chunk chunk = duckdb_fetch_chunk(result);
    assert(*(int64_t *)duckdb_vector_get_data(duckdb_data_chunk_get_vector(chunk, 0)) == count);
    duckdb_destroy_data_chunk(&chunk);
    duckdb_destroy_result(&result);
}

static void locked(void) {
    expect(a, "SELECT current_setting('enable_external_access') OR NOT current_setting('lock_configuration')", "false", NULL);
    expect(a, "SELECT count(*) FROM read_csv('/etc/passwd')", NULL, "file system operations are disabled");
    duckdb_result result = {0};
    assert(duckdb_query(pond_result_conn(db), "ATTACH '' AS other (TYPE postgres)", &result) == DuckDBError);
    duckdb_destroy_result(&result);
}

static void failures(const char *kind, const char *port, const char *other) {
    const bool pg = !strcmp(kind, "postgres");
    const char *ssl = pg ? "require" : "preferred", *verify = pg ? "verify-full" : "verify_identity";
    const char *data = pg ? "postgres" : "sales";
    const struct { Login login; uint32_t code; } cases[] = {
        {{kind, port, data, "reader", "wrong", ssl, "", true}, REMOTE_AUTH},
        {{kind, port, data, "nobody", "wrong", ssl, "", true}, REMOTE_AUTH},
        {{kind, port, "missing", "reader", PASSWORD, ssl, "", true}, pg ? REMOTE_DATABASE : REMOTE_AUTH},
        {{kind, "1", data, "reader", PASSWORD, ssl, "", true}, REMOTE_NETWORK},
        {{kind, port, data, "reader", PASSWORD, verify, "", true}, REMOTE_CERTIFICATE},
        {{kind, port, data, "reader", PASSWORD, verify, "/missing.pem", true}, REMOTE_CERTIFICATE},
        {{kind, port, data, "reader", PASSWORD, verify, certificate, true}, REMOTE_OK},
        {{kind, other, data, "reader", PASSWORD, ssl, "", true}, REMOTE_PROTOCOL},
    };
    for (size_t i = 0; i < sizeof(cases) / sizeof(*cases); i++) {
        // MySQL speaks first and Postgres doesn't, so its client would wait.
        if (!pg && cases[i].code == REMOTE_PROTOCOL) continue;
        uint64_t h = login(cases[i].login);
        uint32_t code = settle(h);
        if (code != cases[i].code) { fprintf(stderr, "%s case %zu returned %u\n", kind, i, code); abort(); }
        assert(!pond_remote_live(h));
        pond_remote_close(h);
    }
}

// Stands in for the SQL Server Browser, which tells the port of an instance.
static void *browser(void *arg) {
    const int fd = socket(AF_INET6, SOCK_DGRAM, 0), both = 0;
    // localhost can be either address.
    setsockopt(fd, IPPROTO_IPV6, IPV6_V6ONLY, &both, sizeof(both));
    struct sockaddr_in6 at = { .sin6_family = AF_INET6, .sin6_port = htons(1434) }, from;
    socklen_t size = sizeof(from);
    char question[64], answer[200];
    if (bind(fd, (struct sockaddr *)&at, sizeof(at))) { perror("UDP port 1434"); abort(); }
    atomic_store((atomic_bool *)((const char **)arg)[1], true);
    const ssize_t n = recvfrom(fd, question, sizeof(question) - 1, 0, (struct sockaddr *)&from, &size);
    assert(n > 1 && question[0] == 4 && !memcmp(question + 1, "SHOP", 4));
    const int length = snprintf(answer + 3, sizeof(answer) - 3, "ServerName;localhost;InstanceName;SHOP;IsClustered;No;Version;16.0.1000.6;tcp;%s;;", ((const char **)arg)[0]);
    answer[0] = 5;
    answer[1] = (char)length;
    answer[2] = 0;
    assert(sendto(fd, answer, (size_t)length + 3, 0, (struct sockaddr *)&from, size) == length + 3);
    close(fd);
    return NULL;
}

static void instance(const char *port) {
    const Login shop = {"mssql", "\\SHOP", "sales", "reader", PASSWORD, "require", "", false};
    uint64_t h = login(shop);
    uint32_t code = settle(h);
    if (code != REMOTE_INSTANCE) { fprintf(stderr, "An unknown instance returned %u\n", code); abort(); }
    pond_remote_close(h);
    atomic_bool ready = false;
    const void *data[] = {port, &ready};
    pthread_t thread;
    assert(!pthread_create(&thread, NULL, browser, data));
    while (!atomic_load(&ready)) usleep(1000);
    h = login(shop);
    code = settle(h);
    if (code != REMOTE_OK) { fprintf(stderr, "An instance returned %u\n", code); abort(); }
    pthread_join(thread, NULL);
    expect(a, "SELECT count(*) FROM probe.sales.customers", "100", NULL);
    assert(pond_start(a, "", "SELECT count(*) FROM probe.sales.orders x, probe.sales.orders y, probe.sales.orders z WHERE x.amount * y.amount > z.amount", "", 0, false, 0, 32));
    usleep(300000);
    pond_cancel(a);
    for (int i = 0; i < 3500 && !pond_ready(a); i++) usleep(1000);
    assert(pond_ready(a));
    expect(a, "SELECT count(*) FROM probe.sales.customers", "100", NULL);
    assert(pond_remote_again(h, true) && settle(h) == REMOTE_OK);
    pond_remote_close(h);
}

// The system does not know the authority of the test, so this server can only
// pass the check in the app of a user who installed it.
static void failures_mssql(const char *port, const char *other) {
    const struct { Login login; uint32_t code; } cases[] = {
        {{"mssql", port, "sales", "reader", "wrong", "require", "", true}, REMOTE_AUTH},
        {{"mssql", port, "sales", "nobody", "wrong", "require", "", true}, REMOTE_AUTH},
        {{"mssql", port, "missing", "reader", PASSWORD, "require", "", true}, REMOTE_DATABASE},
        {{"mssql", "1", "sales", "reader", PASSWORD, "require", "", true}, REMOTE_NETWORK},
        {{"mssql", port, "sales", "reader", PASSWORD, "verify", "", true}, REMOTE_CERTIFICATE},
        {{"mssql", port, "sales", "reader", PASSWORD, "off", "", true}, REMOTE_OK},
        {{"mssql", port, "sales", "reader", PASSWORD, "require", "", true}, REMOTE_OK},
        {{"mssql", other, "sales", "reader", PASSWORD, "require", "", true}, REMOTE_PROTOCOL},
    };
    for (size_t i = 0; i < sizeof(cases) / sizeof(*cases); i++) {
        uint64_t h = login(cases[i].login);
        uint32_t code = settle(h);
        if (code != cases[i].code) { fprintf(stderr, "mssql case %zu returned %u\n", i, code); abort(); }
        assert(!pond_remote_live(h));
        pond_remote_close(h);
    }
}

// T-SQL needs no semicolon between statements, and quoting can hide the end of
// one. Every call here would write, if it got through.
static void refuses_tsql(void) {
    static const char *const calls[] = {
        "INSERT INTO sales.untouched OUTPUT inserted.i VALUES (1)",
        "SELECT 1 a INSERT INTO sales.untouched VALUES (1)",
        "SELECT 1 a; INSERT INTO sales.untouched VALUES (1)",
        "SELECT 1INSERT INTO sales.untouched VALUES (1)",
        "SELECT 1e0INSERT INTO sales.untouched VALUES (1)",
        "SELECT 0x1INSERT INTO sales.untouched VALUES (1)",
        "SELECT ''a''''''INSERT INTO sales.untouched VALUES (1)",
        "SELECT 1 [a]]] INSERT INTO sales.untouched VALUES (1)",
        "SELECT 1 \"a\"\"\" INSERT INTO sales.untouched VALUES (1)",
        "SELECT 1 a --''\nINSERT INTO sales.untouched VALUES (1)--''",
        "SELECT 1 a /*''*/ INSERT INTO sales.untouched VALUES (1)/*''*/",
        "WITH x AS (SELECT 1 i) INSERT INTO sales.untouched SELECT i FROM x",
        "(SELECT 1 a) DELETE FROM sales.customers",
        "SELECT 1 i INTO sales.made",
        "SELECT 1 a EXEC(''INSERT INTO sales.untouched VALUES (1)'')",
        "SELECT 1 a EXECUTE sp_executesql N''INSERT INTO sales.untouched VALUES (1)''",
        "SELECT 1 a IF 1 = 1 TRUNCATE TABLE sales.untouched",
        "sp_rename ''sales.untouched'', ''touched''",
        "SELECT NEXT VALUE FOR sales.numbers a",
        "SELECT * FROM OPENROWSET(BULK ''/etc/passwd'', SINGLE_CLOB) a",
    };
    char sql[400];
    for (size_t i = 0; i < sizeof(calls) / sizeof(*calls); i++) {
        snprintf(sql, sizeof(sql), "FROM mssql_scan('probe', '%s')", calls[i]);
        expect(a, sql, NULL, "only reads from SQL Server");
        snprintf(sql, sizeof(sql), "FROM mssql_scan_unsafe('probe', '%s', columns := {'a': 'INTEGER'})", calls[i]);
        expect(a, sql, NULL, "only reads from SQL Server");
    }
    expect(a, "FROM mssql_scan_params('probe', 'INSERT INTO sales.untouched OUTPUT inserted.i VALUES (@a)', {'a': 1})", NULL, "only reads");
    expect(a, "FROM mssql_scan_params_unsafe('probe', 'INSERT INTO sales.untouched OUTPUT inserted.i VALUES (@a)', {'a': 1}, columns := {'i': 'INTEGER'})", NULL, "only reads");
    expect(a, "FROM mssql_scan_params('probe', 'SELECT @a AS a', {'a': 1}, '@a int'', N''INSERT INTO sales.untouched VALUES (1)')", NULL, "");
    expect(a, "FROM mssql_dml('probe', 'INSERT INTO sales.untouched VALUES (1)', kind := 'INSERT', target_schema := 'sales', target_table := 'untouched')", NULL, "only reads");
    expect(a, "FROM query('FROM mssql_scan(''probe'', ''DELETE FROM sales.customers'')')", NULL, "only reads");
    // What is quoted is no statement.
    expect(a, "SELECT a FROM mssql_scan('probe', 'SELECT ''INSERT; it''''s'' AS a')", "INSERT; it's", NULL);
    expect(a, "SELECT \"DROP\" FROM mssql_scan('probe', 'WITH [SET] AS (SELECT 7 AS [DROP]) SELECT [DROP] FROM [SET] ORDER BY 1 OFFSET 0 ROWS FETCH NEXT 1 ROWS ONLY')", "7", NULL);
    expect(a, "SELECT b FROM mssql_scan_params('probe', 'SELECT @a + 1 AS b', {'a': 1})", "2", NULL);
    expect(a, "SELECT mssql_exec('probe', 'INSERT INTO sales.untouched VALUES (1)')", NULL, "read-only");
    expect(a, "SELECT mssql_exec_params('probe', 'INSERT INTO sales.untouched VALUES (@a)', {'a': 1})", NULL, "read-only");
    expect(a, "COPY (SELECT 1 AS i) TO 'probe.sales.untouched' (FORMAT bcp)", NULL, "");
    expect(a, "DELETE FROM probe.sales.untouched", NULL, "read-only");
    expect(a, "UPDATE probe.sales.customers SET name = 'x'", NULL, "read-only");
}

static void works(const char *kind, const char *port) {
    const bool pg = !strcmp(kind, "postgres"), ms = !strcmp(kind, "mssql");
    uint64_t h = login((Login){kind, port, pg ? "postgres" : "sales", "reader", PASSWORD, pg ? "verify-full" : ms ? "require" : "verify_identity", certificate, false});
    assert(settle(h) == REMOTE_OK && pond_remote_live(h) && pond_remote_catalogs(h) == 1);
    locked();

    describe(b);
    const uint64_t tables = listed(b, 4, "\"probe\".");
    if (tables != (pg ? 6 : ms ? 7 : 5)) { fprintf(stderr, "%s lists %lu tables\n", kind, (unsigned long)tables); abort(); }
    column(b, "\"probe\".\"sales\".\"customers\"", "id", "INTEGER", "ttf");
    column(b, "\"probe\".\"sales\".\"customers\"", "email", "VARCHAR", "fft");
    column(b, "\"probe\".\"sales\".\"customers\"", "name", "VARCHAR", "ftf");
    column(b, "\"probe\".\"sales\".\"orders\"", "amount", "DECIMAL(12,2)", "fff");

    const char *link[] = {"\"probe\".\"sales\".\"orders\"", "customer", "\"probe\".\"sales\".\"customers\"", "id"};
    assert(pond_count(b, 10) == 1);
    for (uint64_t i = 0; i < 4; i++) {
        char cell[200] = {0};
        pond_read(b, 10, 0, i, cell, sizeof(cell) - 1);
        if (strcmp(cell, link[i])) { fprintf(stderr, "Foreign key has '%s' instead of '%s'\n", cell, link[i]); abort(); }
    }

    expect(a, "SELECT count(*) FROM probe.sales.orders", "20000", NULL);
    expect(a, "SELECT sum(amount)::INT FROM probe.sales.orders", "90000", NULL);
    expect(a, "SELECT min(amount)::INT FROM probe.sales.large", "9", NULL);
    expect(a, "CREATE OR REPLACE TABLE pondpilot.main.names AS SELECT 7 AS id, 'seven' AS label; "
              "SELECT label || ' ' || name FROM names JOIN probe.sales.customers USING (id)", "seven customer 7", NULL);
    expect(a, "USE probe.sales; SELECT count(*) FROM customers", "100", NULL);
    expect(a, "SELECT count(*) + 1 FROM customers", "101", NULL);
    expect(a, "USE pondpilot.main; SELECT 1", "1", NULL);
    if (pg) {
        expect(a, "SELECT j::VARCHAR || a::VARCHAR || m::VARCHAR || b::VARCHAR FROM probe.public.kinds", "{\"a\": [1, 2]}[1, 2, 3]sad\\xDE\\xAD\\xBE\\xEF", NULL);
        expect(a, "SELECT \"ünï\" FROM probe.\"Odd Schema\".\"Mixed \"\"Case\"\" Tbl\"", "ä", NULL);
        expect(a, "SELECT ssl::VARCHAR FROM postgres_query('probe', 'SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()')", "true", NULL);
    }

    if (ms) {
        expect(a, "SELECT concat_ws('|', u, x, b, t, m, v, n) FROM probe.dbo.kinds", "6f9619ff-8b86-d011-b42d-00c04fc964ff|<a>1</a>|\\xDE\\xAD\\xBE\\xEF|true|12.5000|42|ünï 🦆", NULL);
        expect(a, "SELECT \"ünï\" FROM probe.\"Odd Schema\".\"Mixed \"\"Case\"\" ]Tbl\"", "ä", NULL);
        // The server adds these up.
        expect(a, "SELECT count(*) FROM (SELECT customer, sum(amount) FROM probe.sales.orders GROUP BY customer)", "100", NULL);
        refuses_tsql();
    }

    expect(a, "INSERT INTO probe.sales.untouched VALUES (1)", NULL, "read-only");
    expect(a, "CREATE TABLE probe.sales.made(i INT)", NULL, "read-only");
    char execute[200];
    snprintf(execute, sizeof(execute), "CALL %s_execute('probe', 'INSERT INTO sales.untouched VALUES (1)')", kind);
    if (!ms) expect(a, execute, NULL, pg ? "read-only transaction" : "READ ONLY");
    expect(a, "SELECT count(*) FROM probe.sales.untouched", "0", NULL);
    secrets("true", 1);
    secrets("secret_string LIKE '%ss w%'", 0);

    // A change on the server shows after a refresh, and tabs keep working.
    char owner[300];
    snprintf(owner, sizeof(owner), "CREATE TEMPORARY SECRET owner IN %s (TYPE %s, HOST '127.0.0.1', PORT '%s', USER '%s', "
             "PASSWORD 'throwaway', DATABASE '%s')", pg ? "pondpilot" : "memory", kind, port, pg ? "postgres" : "root", pg ? "postgres" : "sales");
    if (ms) snprintf(owner, sizeof(owner), "CREATE TEMPORARY SECRET owner IN pondpilot (TYPE mssql, HOST 'localhost', PORT %s, USER 'reader', "
                     "PASSWORD 'pa''ss w\\ord;\"1', DATABASE 'sales', TRUST_SERVER_CERTIFICATE true)", port);
    raw(owner);
    raw(ms ? "ATTACH '' AS owner (TYPE mssql, SECRET owner, HIDDEN true)" : pg ? "ATTACH '' AS owner (TYPE postgres, SECRET owner, HIDDEN true)" : "ATTACH '' AS owner (TYPE mysql, SECRET owner, HIDDEN true)");
    raw("DROP TABLE IF EXISTS owner.sales.later");
    assert(pond_remote_again(h, false) && settle(h) == REMOTE_OK);
    raw("CREATE TABLE owner.sales.later(i INT)");
    assert(pond_remote_again(h, false) && settle(h) == REMOTE_OK);
    describe(b);
    assert(listed(b, 4, "\"probe\".") == tables + 1 && listed(b, 4, "\"probe\".\"sales\".\"later\"") == 1);
    raw("DROP TABLE owner.sales.later");
    raw("DETACH owner");
    raw("DROP TEMPORARY SECRET owner");

    assert(pond_remote_again(h, true) && settle(h) == REMOTE_OK && !pond_remote_live(h));
    pond_remote_close(h);
    describe(b);
    assert(!listed(b, 4, "\"probe\".") && !listed(b, 9, "\"probe\"."));
    secrets("true", 0);
    expect(a, "SELECT 1 FROM probe.sales.customers", NULL, "probe");
    locked();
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

static void frozen(const char *kind, const char *port) {
    const bool pg = !strcmp(kind, "postgres");
    Relay r = { .listener = socket(AF_INET, SOCK_STREAM, 0), .target = atoi(port) };
    struct sockaddr_in at = { .sin_family = AF_INET, .sin_addr.s_addr = htonl(INADDR_LOOPBACK) };
    socklen_t size = sizeof(at);
    assert(!bind(r.listener, (struct sockaddr *)&at, sizeof(at)) && !listen(r.listener, 16));
    assert(!getsockname(r.listener, (struct sockaddr *)&at, &size));
    assert(!pthread_create(&r.thread, NULL, relay, &r));
    char local[8];
    snprintf(local, sizeof(local), "%d", ntohs(at.sin_port));
    uint64_t h = login((Login){kind, local, pg ? "postgres" : "sales", "reader", PASSWORD, pg || !strcmp(kind, "mssql") ? "require" : "preferred", "", false});
    assert(settle(h) == REMOTE_OK);
    expect(a, "SELECT count(*) FROM probe.sales.orders", "20000", NULL);
    atomic_store(&r.frozen, true);

    double since = seconds();
    assert(pond_start(a, "", "SELECT sum(amount) FROM probe.sales.orders", "", 0, false, 0, 32));
    expect(b, "CREATE OR REPLACE TABLE pondpilot.main.mine AS SELECT 5 AS i; SELECT i FROM mine", "5", NULL);
    quick("Local work", since);
    since = seconds();
    describe(b);
    assert(listed(b, 4, "\"probe\"."));
    quick("List of tables", since);
    since = seconds();
    expect(b, "SELECT * FROM mispelled", NULL, "does not exist");
    quick("Unknown table", since);
    usleep(200000);
    since = seconds();
    pond_cancel(a);
    for (int i = 0; i < 3000 && !pond_ready(a); i++) usleep(1000);
    const double spent = seconds() - since;
    printf("  Cancel: %.0f ms\n", spent * 1000);
    assert(pond_ready(a) && spent < 2.9);
    char failure[200] = {0};
    pond_read(a, 0, 0, 0, failure, sizeof(failure) - 1);
    if (strcmp(failure, "Query cancelled.")) { fprintf(stderr, "Cancelling reports %s\n", failure); abort(); }

    // The next query opens a new connection as soon as the server is back.
    atomic_store(&r.frozen, false);
    expect(a, "SELECT count(*) FROM probe.sales.orders", "20000", NULL);
    atomic_store(&r.frozen, true);
    assert(pond_start(a, "", "SELECT sum(amount) FROM probe.sales.orders", "", 0, false, 0, 32));
    usleep(50000);
    since = seconds();
    pond_close(a);
    quick("Close a waiting tab", since);
    a = pond_session(db);
    assert(pond_remote_again(h, false));
    usleep(50000);
    since = seconds();
    pond_remote_cancel(h);
    assert(settle(h) == REMOTE_CANCELLED);
    quick("Cancel a refresh", since);
    since = seconds();
    assert(pond_remote_again(h, true) && settle(h) == REMOTE_OK);
    pond_remote_close(h);
    quick("Disconnect", since);
    h = login((Login){kind, local, pg ? "postgres" : "sales", "reader", PASSWORD, pg || !strcmp(kind, "mssql") ? "require" : "preferred", "", false});
    usleep(50000);
    since = seconds();
    pond_remote_close(h);
    quick("Quit while connecting", since);
    atomic_store(&r.stop, true);
    atomic_store(&r.frozen, false);
    pthread_join(r.thread, NULL);
    expect(b, "SELECT i FROM mine", "5", NULL);
}

int main(int argc, char **argv) {
    assert(argc == 5);
    setbuf(stdout, NULL);
    certificate = argv[4];
    db = pond_workspace("workspace.duckdb");
    assert(db);
    a = pond_session(db);
    b = pond_session(db);
    assert(a && b);
    const char *kinds[] = {"postgres", "mysql", "mssql"}, *only = getenv("POND_TEST_ONLY");
    for (int i = 0; i < 3; i++) {
        if (only && strcmp(only, kinds[i])) continue;
        printf("%s: refused, misconfigured and verified connections\n", kinds[i]);
        if (i == 2) { failures_mssql(argv[3], argv[1]); instance(argv[3]); }
        else failures(kinds[i], argv[1 + i], argv[2 - i]);
        printf("%s: tables, reads, joins, refused writes, refresh and disconnect\n", kinds[i]);
        works(kinds[i], argv[1 + i]);
        printf("%s: a server that stops answering\n", kinds[i]);
        frozen(kinds[i], argv[1 + i]);
    }
    if (!only) {
        puts("A server that is still connected, closed with the workspace");
        uint64_t h = login((Login){"postgres", argv[1], "postgres", "reader", PASSWORD, "require", "", false});
        assert(settle(h) == REMOTE_OK);
        pond_remote_close(h);
    }
    pond_close(a);
    pond_close(b);
    pond_close(db);
}
