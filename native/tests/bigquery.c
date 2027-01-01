// Run through tests/bigquery.sh, against an emulator and a stand-in for
// Google's sign-in. Shares its helpers with the other warehouses.
#define main warehouses
#include "warehouses.c"
#undef main
#include <sys/stat.h>

static const char *rest, *grpc, *tokens;

static void put(const char *path, const char *text) {
    FILE *file = fopen(path, "w");
    assert(file && fputs(text, file) >= 0 && !fclose(file));
}

// The same statements as warehouse_plan, with other addresses. The path of a
// key file is empty for the login of Google's command line.
static uint64_t sign_in(const char *port, const char *dataset, const char *key, bool test) {
    char secret[500], attach[500], target[100];
    if (*key) snprintf(secret, sizeof(secret), "CREATE TEMPORARY SECRET pond_remote_probe IN pondpilot (TYPE bigquery, SERVICE_ACCOUNT_JSON $1)");
    else snprintf(secret, sizeof(secret), "CREATE TEMPORARY SECRET pond_remote_probe IN pondpilot (TYPE bigquery, REFRESH_TOKEN $1, CLIENT_ID $2, "
                  "CLIENT_SECRET $3, TOKEN_URI 'http://localhost:%s/token')", tokens);
    snprintf(attach, sizeof(attach), "ATTACH 'project=test%s%s api_endpoint=http://localhost:%s grpc_endpoint=localhost:%s' AS probe "
             "(TYPE bigquery, SECRET 'pond_remote_probe', READ_ONLY, HIDDEN true)", *dataset ? " dataset=" : "", dataset, port, grpc);
    snprintf(target, sizeof(target), "bigquery://localhost:%s/test", port);
    return pond_remote_begin(db, test, "bigquery", "probe", target, key, "", secret, attach, "", "", "", "", 0);
}

static void login_file(const char *token) {
    char text[300];
    snprintf(text, sizeof(text), "{\"type\": \"authorized_user\", \"client_id\": \"id\", \"client_secret\": \"it's\", \"refresh_token\": \"%s\"}", token);
    put(".config/gcloud/application_default_credentials.json", text);
}

static void returns(uint64_t h, uint32_t expected, const char *what) {
    const uint32_t code = settle(h);
    if (code != expected) { fprintf(stderr, "%s returned %u\n", what, code); abort(); }
    pond_remote_close(h);
}

int main(int argc, char **argv) {
    assert(argc == 5);
    setbuf(stdout, NULL);
    rest = argv[1];
    grpc = argv[2];
    tokens = argv[3];
    const char *key = argv[4];
    db = pond_workspace("workspace.duckdb");
    assert(db);
    a = pond_session(db);
    b = pond_session(db);

    puts("Sign-ins that cannot work");
    returns(sign_in(rest, "", "", true), REMOTE_LOGIN, "No login");
    assert(!mkdir(".config", 0700) && !mkdir(".config/gcloud", 0700));
    put(".config/gcloud/application_default_credentials.json", "{\"type\": ");
    returns(sign_in(rest, "", "", true), REMOTE_LOGIN, "A damaged login");
    put(".config/gcloud/application_default_credentials.json", "{\"type\": \"external_account\"}");
    returns(sign_in(rest, "", "", true), REMOTE_LOGIN, "Another kind of login");
    login_file("expired");
    returns(sign_in(rest, "", "", true), REMOTE_AUTH, "An expired login");
    login_file("pa'ss");
    returns(sign_in(rest, "", "/missing.json", true), REMOTE_KEY, "A missing key file");
    returns(sign_in(rest, "", ".config/gcloud/application_default_credentials.json", true), REMOTE_KEY, "A login as the key file");
    returns(sign_in("1", "", "", true), REMOTE_NETWORK, "An address where nothing answers");
    returns(sign_in(rest, "", key, true), REMOTE_OK, "A key file");

    puts("Tables, reads, joins, refused writes and refresh");
    duckdb_result result = {0};
    char sql[700];
    snprintf(sql, sizeof(sql), "CREATE TEMPORARY SECRET owner IN pondpilot (TYPE bigquery, ACCESS_TOKEN 'owner')");
    assert(pond_remote_load(db, "bigquery") && duckdb_query(pond_result_conn(db), sql, NULL) == DuckDBSuccess);
    snprintf(sql, sizeof(sql), "ATTACH 'project=test api_endpoint=http://localhost:%s grpc_endpoint=localhost:%s' AS owner (TYPE bigquery, SECRET owner, HIDDEN true)", rest, grpc);
    assert(pond_attach_server(pond_result_conn(db), sql, NULL) == DuckDBSuccess);
    const char *const fixture[] = {
        "CREATE TABLE owner.shop.customers(id BIGINT NOT NULL, name VARCHAR)",
        "CREATE TABLE owner.shop.orders(id BIGINT NOT NULL, customer BIGINT, amount DECIMAL(12,2), placed TIMESTAMP)",
        "CREATE TABLE owner.other.notes(id BIGINT)",
        "CALL bigquery_execute('owner', 'INSERT INTO shop.customers SELECT x, CONCAT(\"customer \", CAST(x AS STRING)) FROM UNNEST(GENERATE_ARRAY(1, 100)) x')",
        "CALL bigquery_execute('owner', 'INSERT INTO shop.orders SELECT x, 1 + MOD(x, 100), CAST(MOD(x, 10) AS NUMERIC), TIMESTAMP \"2026-01-01\" FROM UNNEST(GENERATE_ARRAY(1, 2000)) x')",
    };
    for (size_t i = 0; i < sizeof(fixture) / sizeof(*fixture); i++) {
        if (duckdb_query(pond_result_conn(db), fixture[i], &result) != DuckDBSuccess) { fprintf(stderr, "%s\n%s\n", fixture[i], duckdb_result_error(&result)); abort(); }
        duckdb_destroy_result(&result);
    }
    uint64_t h = sign_in(rest, "", "", false);
    assert(settle(h) == REMOTE_OK && pond_remote_live(h));
    expect(a, "SELECT current_setting('enable_external_access')", "false", NULL);
    describe(b);
    assert(listed(b, 4, "\"probe\".") == 3 && listed(b, 4, "\"probe\".\"shop\".\"orders\"") == 1);
    column(b, "\"probe\".\"shop\".\"orders\"", "customer", "BIGINT", "fff");
    expect(a, "SELECT count(*) FROM probe.shop.orders", "2000", NULL);
    expect(a, "SELECT sum(amount)::INT FROM probe.shop.orders", "9000", NULL);
    expect(a, "CREATE OR REPLACE TABLE pondpilot.main.names AS SELECT 7 AS id, 'seven' AS label; "
              "SELECT label || ' ' || name FROM names JOIN probe.shop.customers USING (id)", "seven customer 7", NULL);
    static const char *const writes[] = {
        "INSERT INTO probe.shop.customers VALUES (1, 'x')", "DELETE FROM probe.shop.customers", "DROP TABLE probe.shop.customers",
        "CREATE TABLE probe.shop.made(i INT)", "CALL bigquery_execute('probe', 'DELETE FROM shop.customers WHERE true')",
        "FROM bigquery_query('probe', 'DELETE FROM shop.customers WHERE true')",
        "FROM bigquery_query('probe', 'SELECT 1 a; DELETE FROM shop.customers WHERE true')",
        "FROM bigquery_load('probe', 'shop.customers', file := 'workspace.duckdb')",
        "FROM bigquery_extract('probe', source_table := 'shop.customers', destination_uris := 'gs://a/b')",
    };
    for (size_t i = 0; i < sizeof(writes) / sizeof(*writes); i++) expect(a, writes[i], NULL, "");
    // The name of a project leads out of the connection, with other logins.
    static const char *const around[] = {
        "CALL bigquery_execute('test', 'DELETE FROM shop.customers WHERE true', api_endpoint := 'http://localhost:%s')",
        "FROM bigquery_query('test', 'SELECT 1 a', api_endpoint := 'http://localhost:%s')",
        "FROM bigquery_scan('test.shop.customers', api_endpoint := 'http://localhost:%s')",
        "FROM bigquery_jobs('test', api_endpoint := 'http://localhost:%s')",
    };
    for (size_t i = 0; i < sizeof(around) / sizeof(*around); i++) {
        snprintf(sql, sizeof(sql), around[i], rest);
        expect(a, sql, NULL, "external access is disabled");
    }
    expect(a, "SELECT count(*) FROM probe.shop.customers", "100", NULL);
    assert(duckdb_query(pond_result_conn(db), "SELECT count(*) FROM duckdb_secrets() WHERE secret_string LIKE '%ss%' AND name = 'pond_remote_probe' AND secret_string LIKE '%pa''ss%'", &result) == DuckDBSuccess);
    duckdb_data_chunk chunk = duckdb_fetch_chunk(result);
    assert(!*(int64_t *)duckdb_vector_get_data(duckdb_data_chunk_get_vector(chunk, 0)));
    duckdb_destroy_data_chunk(&chunk);
    duckdb_destroy_result(&result);

    assert(duckdb_query(pond_result_conn(db), "CREATE TABLE owner.shop.later(i BIGINT)", NULL) == DuckDBSuccess);
    assert(pond_remote_again(h, false) && settle(h) == REMOTE_OK);
    describe(b);
    assert(listed(b, 4, "\"probe\".\"shop\".\"later\"") == 1);
    assert(pond_remote_again(h, true) && settle(h) == REMOTE_OK && !pond_remote_live(h));
    pond_remote_close(h);
    describe(b);
    assert(!listed(b, 4, "\"probe\"."));
    h = sign_in(rest, "other", key, false);
    assert(settle(h) == REMOTE_OK);
    describe(b);
    assert(listed(b, 4, "\"probe\".") == 1);
    pond_remote_close(h);

    puts("A server that stops answering");
    Relay *r = calloc(1, sizeof(*r));
    assert(r);
    r->listener = socket(AF_INET, SOCK_STREAM, 0);
    r->target = atoi(grpc);
    struct sockaddr_in at = { .sin_family = AF_INET, .sin_addr.s_addr = htonl(INADDR_LOOPBACK) };
    socklen_t size = sizeof(at);
    assert(!bind(r->listener, (struct sockaddr *)&at, sizeof(at)) && !listen(r->listener, 16));
    assert(!getsockname(r->listener, (struct sockaddr *)&at, &size) && !pthread_create(&r->thread, NULL, relay, r));
    char local[8];
    snprintf(local, sizeof(local), "%d", ntohs(at.sin_port));
    grpc = local;
    h = sign_in(rest, "", "", false);
    assert(settle(h) == REMOTE_OK);
    expect(a, "SELECT count(*) FROM probe.shop.orders", "2000", NULL);
    atomic_store(&r->frozen, true);
    assert(pond_start(a, "", "SELECT sum(amount) FROM probe.shop.orders", "", 0, false, 0, 32));
    usleep(300000);
    double since = seconds();
    expect(b, "SELECT 5", "5", NULL);
    quick("Local work", since);
    since = seconds();
    pond_cancel(a);
    while (!pond_ready(a) && !pond_stuck(a) && seconds() - since < 20) usleep(1000);
    printf("  Cancel: %.0f ms, %s\n", (seconds() - since) * 1000, pond_stuck(a) ? "left to itself" : "ended");
    assert(seconds() - since < 6);
    since = seconds();
    pond_close(a);
    quick("Give up that tab", since);
    since = seconds();
    pond_remote_close(h);
    printf("  Close the connection: %.0f ms\n", (seconds() - since) * 1000);
    assert(seconds() - since < 5);
    pond_close(b);
    pond_close(db);
    puts("Left with work that never ended");
    pond_leave(0);
}
