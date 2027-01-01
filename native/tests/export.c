#define _GNU_SOURCE
#include "../app/export.h"
#include "../app/duck.h"
#include <assert.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <unistd.h>

static char *source;
static duckdb_database db;
static duckdb_connection verifier;

static void check_sql(const char *sql) {
    duckdb_result result = {0};
    if (duckdb_query(verifier, sql, &result) != DuckDBSuccess) {
        fprintf(stderr, "%s\n%s\n", sql, duckdb_result_error(&result));
        abort();
    }
    duckdb_destroy_result(&result);
}

static uint64_t result_from(const char *path, const char *sql, const char *filter, uint64_t sort) {
    uint64_t tab = pond_open();
    assert(tab && pond_start(tab, path, sql, filter, sort, true, 0, 4));
    pond_wait(tab);
    char error[4096] = {0};
    if (pond_read(tab, 0, 0, 0, error, sizeof(error) - 1) != 0) {
        fprintf(stderr, "%s\n%s\n", sql, error);
        abort();
    }
    return tab;
}

static uint64_t result_for(const char *sql, const char *filter, uint64_t sort) {
    return result_from(source, sql, filter, sort);
}

static void expect_value(uint64_t tab, uint32_t kind, uint64_t col, const char *value) {
    char buf[256] = {0};
    int64_t n = pond_read(tab, kind, 0, col, buf, sizeof(buf) - 1);
    assert(value ? n >= 0 && !strcmp(buf, value) : n < 0);
}

static void await_job(uint64_t job, uint32_t expected) {
    assert(job);
    pond_export_wait(job);
    if (pond_export_status(job) != expected) {
        uint8_t error[2049] = {0};
        pond_export_text(job, false, error, sizeof(error) - 1);
        fprintf(stderr, "Expected status %u, got %u after %" PRIu64 " rows. %s\n",
            expected, pond_export_status(job), pond_export_rows(job), error);
        abort();
    }
}

static void output(uint64_t tab, const char *format, const char *path, const char *option,
                   const char *second, bool header, bool first, bool types, bool replace, bool success) {
    uint64_t job = pond_export_start(tab, format, path, option, second, header, first, types,
                                     replace, NULL, 0, NULL, 0);
    await_job(job, success ? 1 : 2);
    if (success) {
        assert(pond_export_rows(job) == pond_count(tab, 0));
        struct stat st;
        assert(stat(path, &st) == 0 && (st.st_mode & 0777) == 0600);
    } else {
        assert(pond_export_text(job, false, NULL, 0) > 0);
    }
    pond_export_finish(job);
}

static char *read_text(const char *path) {
    FILE *f = fopen(path, "rb");
    assert(f && fseek(f, 0, SEEK_END) == 0);
    long n = ftell(f);
    assert(n >= 0);
    rewind(f);
    char *buf = calloc(n + 1, 1);
    assert(buf && fread(buf, 1, n, f) == (size_t)n);
    assert(fclose(f) == 0);
    return buf;
}

static void compare(const char *path, const char *expected) {
    char *s = read_text(path);
    if (strcmp(s, expected)) {
        fprintf(stderr, "%s\nExpected:\n%s\nActual:\n%s\n", path, expected, s);
        abort();
    }
    free(s);
}

static void text_formats(void) {
    uint64_t tab = result_for("SELECT 'normal val' AS normal_col, 'comma,val' AS \"comma,col\", "
        "'comma quote, \"val\"' AS \"comma quote,\"\"col\"\"\"", "", 0);
    output(tab, "csv", "test.csv", ",", "", true, false, false, false, true);
    compare("test.csv", "normal_col,\"comma,col\",\"comma quote,\"\"col\"\"\"\n"
            "normal val,\"comma,val\",\"comma quote, \"\"val\"\"\"");
    output(tab, "csv", "test.csv", ";", "", false, false, false, false, false);
    output(tab, "csv", "test.csv", ";", "", false, false, false, true, true);
    compare("test.csv", "normal val;\"comma,val\";\"comma quote, \"\"val\"\"\"");
    output(tab, "csv", source, ";", "", true, false, false, true, false);
    output(tab, "csv", "invalid.csv", "||", "", true, false, false, false, false);
    output(tab, "tsv", "missing/result.tsv", "", "", true, false, false, false, false);
    assert(!symlink("test.csv", "link.csv"));
    output(tab, "csv", "link.csv", ",", "", true, false, false, true, false);
    compare("test.csv", "normal val;\"comma,val\";\"comma quote, \"\"val\"\"\"");
    pond_close(tab);

    tab = result_for("SELECT 'normal val' AS normal_col, 'a\tb' AS tab, 'c\"d' AS q, "
                     "NULL AS nil, '' AS blank, -20 AS n, '=bad()' AS formula", "", 0);
    output(tab, "tsv", "test.tsv", "", "", true, false, false, false, true);
    compare("test.tsv", "normal_col\ttab\tq\tnil\tblank\tn\tformula\nnormal val\t\"a\tb\"\t\"c\"\"d\"\t\t\"\"\t-20\t'=bad()");
    pond_close(tab);

    tab = result_for("SELECT 'normal val' AS normal_col, 'comma,val' AS comma_col, 'md | pipe' AS md_pipe_col", "", 0);
    output(tab, "md", "test.md", "", "", true, true, false, false, true);
    compare("test.md", "| normal_col | comma_col | md_pipe_col |\n"
                       "| ---------- | --------- | ----------- |\n"
                       "| normal val | comma,val | md \\| pipe  |\n");
    output(tab, "md", "standard.md", "", "", false, false, true, false, true);
    compare("standard.md", "| normal val | comma,val | md &#124; pipe |\n");
    pond_close(tab);

    tab = result_for("SELECT '<ab> & \"''c\"' AS \"1 bad\", '' AS \"xmlThing\", NULL AS absent", "", 0);
    output(tab, "xml", "test.xml", "info", "record", true, false, false, false, true);
    compare("test.xml", "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<info>\n  <record>\n"
            "    <_1_bad>&lt;ab&gt; &amp; &quot;&apos;c&quot;</_1_bad>\n    <_xmlThing></_xmlThing>\n"
            "    <absent/>\n  </record>\n</info>");
    output(tab, "xml", "invalid.xml", "xmlBad", "record", true, false, false, false, false);
    pond_close(tab);

    // The same files as the web app: Base64 for binary data at any depth, null
    // for numbers that are not finite, and nothing changed inside a string.
    tab = result_for("SELECT 7 AS id, 1.50::DECIMAL(5,2) AS \"a \"\"b\"\"\", 'NaN \"x\"' || chr(10) || chr(0) AS txt, NULL AS nil, "
        "'nan'::DOUBLE AS bad, [1.5e300, '-inf'::DOUBLE, NULL] AS list, '\\x00\\xFF'::BLOB AS raw, "
        "{'k': '\\x01'::BLOB, 'n': [{'b': '\\x02'::BLOB}], 'ok': true} AS nested, row('\\x03'::BLOB, 4) AS pair, "
        "MAP {'m': '\\x04'::BLOB} AS map, NULL::STRUCT(b BLOB) AS none, DATE '2024-02-29' AS dt, "
        "'{\"z\": [NaN, \"NaN\", -1e5]}'::JSON AS doc, 8 AS id, 170141183460469231731687303715884105727 AS big", "", 0);
    const char *json = "{\"id\":7,\"a \\\"b\\\"\":1.5,\"txt\":\"NaN \\\"x\\\"\\n\\u0000\",\"nil\":null,\"bad\":null,"
        "\"list\":[1.5e300,null,null],\"raw\":\"AP8=\",\"nested\":{\"k\":\"AQ==\",\"n\":[{\"b\":\"Ag==\"}],\"ok\":true},"
        "\"pair\":[\"Aw==\",4],\"map\":{\"m\":\"BA==\"},\"none\":null,\"dt\":\"2024-02-29\","
        "\"doc\":{\"z\":[null,\"NaN\",-100000.0]},\"id_1\":8,\"big\":170141183460469231731687303715884105727}";
    char expected[1024];
    output(tab, "ndjson", "test.ndjson", "", "", true, false, false, false, true);
    snprintf(expected, sizeof(expected), "%s\n", json);
    compare("test.ndjson", expected);
    output(tab, "json", "test.json", "", "", true, false, false, false, true);
    snprintf(expected, sizeof(expected), "[\n\t%s\n]\n", json);
    compare("test.json", expected);
    pond_close(tab);

    // A result may be filtered and paged. Exports must see the entire view,
    // preserve the sort order and never re-execute the script's side effects.
    tab = result_for("CREATE TABLE ran_once AS SELECT 1; SELECT i, "
                     "IF(i%2=0, 'East', 'West') AS place FROM range(12) t(i)", "eAsT", 1);
    assert(pond_count(tab, 2) == 4 && pond_count(tab, 0) == 6);
    output(tab, "csv", "filtered.csv", "·", "", true, false, false, false, true);
    compare("filtered.csv", "i·place\n10·East\n8·East\n6·East\n4·East\n2·East\n0·East");
    expect_value(tab, 2, 0, "10");
    assert(pond_start(tab, "", "", "no matches", 1, false, 0, 4));
    pond_wait(tab);
    assert(pond_count(tab, 0) == 0 && pond_count(tab, 1) == 2);
    output(tab, "csv", "empty.csv", ",", "", true, false, false, false, true);
    compare("empty.csv", "i,place");
    output(tab, "json", "empty.json", "", "", true, false, false, false, true);
    compare("empty.json", "[]\n");
    output(tab, "ndjson", "empty.ndjson", "", "", true, false, false, false, true);
    compare("empty.ndjson", "");
    output(tab, "md", "empty.md", "", "", false, true, true, false, true);
    compare("empty.md", "");
    output(tab, "parquet", "empty.parquet", "zstd", "", true, false, false, false, true);
    check_sql("SELECT IF(count(*)=0,1,error('unexpected rows')) FROM read_parquet('empty.parquet')");
    pond_close(tab);
}

static void typed_formats(void) {
    const char *sql = "SELECT i, (-i / 10)::DECIMAL(16,3) AS amount, i%2=0 AS flag, "
        "CASE WHEN i=10 THEN NULL ELSE 'O''Brien 🦆' END AS value_col, "
        "['a,b','c', NULL] AS items, '\\x01A\\x80'::BLOB AS raw, DATE '2024-02-29' AS dt "
        "FROM range(18000) t(i)";
    uint64_t tab = result_for(sql, "", 1);
    check_sql("CREATE TABLE expected AS SELECT i, (-i / 10)::DECIMAL(16,3) AS amount, i%2=0 AS flag, "
        "CASE WHEN i=10 THEN NULL ELSE 'O''Brien 🦆' END AS value_col, "
        "['a,b','c', NULL] AS items, '\\x01A\\x80'::BLOB AS raw, DATE '2024-02-29' AS dt "
        "FROM range(18000) t(i) ORDER BY i DESC");
    const char *codecs[] = {"snappy", "gzip", "zstd", "uncompressed"};
    for (size_t i = 0; i < 4; ++i) {
        output(tab, "parquet", "sales' results.parquet", codecs[i], "", true, false, false, i > 0, true);
        check_sql("CREATE OR REPLACE TABLE observed AS FROM read_parquet('sales'' results.parquet')");
        check_sql("SELECT CASE WHEN (SELECT count(*) FROM observed)=18000 "
                  "AND NOT EXISTS (FROM observed EXCEPT ALL FROM expected) "
                  "AND (SELECT i FROM observed LIMIT 1)=17999 "
                  "AND (SELECT typeof(amount) FROM observed LIMIT 1)='DECIMAL(16,3)' "
                  "THEN 1 ELSE error('Parquet roundtrip failed') END");
        char check[512];
        snprintf(check, sizeof(check), "SELECT CASE WHEN bool_and(lower(compression)='%s') THEN 1 "
                 "ELSE error('wrong codec') END FROM parquet_metadata('sales'' results.parquet')", codecs[i]);
        check_sql(check);
    }
    output(tab, "parquet", "no.parquet", "bad", "", true, false, false, false, false);
    output(tab, "json", "roundtrip.json", "", "", true, false, false, false, true);
    check_sql("SELECT IF(count(*)=18000 AND sum(i)=161991000 AND count(value_col)=17999 AND any_value(items)=['a,b','c',NULL] "
              "AND any_value(raw)='AUGA' AND any_value(dt)='2024-02-29' AND first(i)=17999, 1, error('JSON roundtrip failed')) "
              "FROM read_json('roundtrip.json')");
    output(tab, "sql", "roundtrip.sql", "observed", "", true, true, true, false, true);
    char *script = read_text("roundtrip.sql");
    check_sql(script);
    free(script);
    check_sql("SELECT CASE WHEN (SELECT count(*) FROM observed)=18000 "
              "AND NOT EXISTS (FROM observed EXCEPT ALL FROM expected) THEN 1 ELSE error('SQL roundtrip failed') END");
    output(tab, "sql", "invalid.sql", "bad name", "", true, true, true, false, false);
    pond_close(tab);

    // Parquet has no 128-bit integer primitive. DuckDB would silently write
    // DOUBLE for these columns. Check the decimal strings with a fresh reader,
    // including nested vectors and validity changes across chunk boundaries.
    tab = result_for("WITH source AS (SELECT i, CASE i%3 WHEN 0 THEN "
        "'-170141183460469231731687303715884105728'::HUGEINT WHEN 1 THEN "
        "'170141183460469231731687303715884105727'::HUGEINT END AS n FROM range(4101)t(i)) "
        "SELECT i, n AS same, '340282366920938463463374607431768211455'::UHUGEINT AS same, "
        "'-12345678901234567890123456789012345678901234567890'::BIGNUM AS big, "
        "'9223372036854775809'::DECIMAL(38,0) AS exact, "
        "struct_pack(\"wide\"\"value\" := n, amount := 12.30::DECIMAL(5,2)) AS nested, "
        "[n, NULL] AS items, [n, n]::HUGEINT[2] AS fixed, MAP([42::HUGEINT], [n]) AS mapping, "
        "IF(i%2=0,union_value(num := n)::UNION(num HUGEINT, label VARCHAR),"
        "union_value(label := 'ok')::UNION(num HUGEINT, label VARCHAR)) AS choice FROM source", "", 0);
    output(tab, "parquet", "wide.parquet", "snappy", "", true, false, false, false, true);
    check_sql("WITH readback AS (SELECT *, CASE i%3 WHEN 0 THEN '-170141183460469231731687303715884105728' "
              "WHEN 1 THEN '170141183460469231731687303715884105727' END AS expected FROM 'wide.parquet') "
              "SELECT IF(count(*)=4101 AND count(*) FILTER (WHERE typeof(i)='BIGINT' AND "
              "typeof(same)='VARCHAR' AND same IS NOT DISTINCT FROM expected AND "
              "typeof(same_1)='VARCHAR' AND same_1='340282366920938463463374607431768211455' AND "
              "typeof(big)='VARCHAR' AND big='-12345678901234567890123456789012345678901234567890' AND "
              "typeof(exact)='DECIMAL(38,0)' AND exact=9223372036854775809 AND "
              "typeof(nested.amount)='DECIMAL(5,2)' AND nested.amount=12.30 AND "
              "typeof(nested.\"wide\"\"value\")='VARCHAR' AND nested.\"wide\"\"value\" IS NOT DISTINCT FROM expected AND "
              "typeof(items)='VARCHAR[]' AND items=[expected, NULL] AND fixed=[expected, expected] AND "
              "typeof(mapping)='MAP(VARCHAR, VARCHAR)' AND mapping['42'] IS NOT DISTINCT FROM expected AND "
              "choice.element1=i%2 AND choice.num IS NOT DISTINCT FROM IF(i%2=0,expected,NULL) AND "
              "choice.label IS NOT DISTINCT FROM IF(i%2=1,'ok',NULL))=4101, "
              "1,error('Parquet wide integers lost precision or adjacent types')) FROM readback");
    pond_close(tab);

    tab = result_for("SELECT 1 AS n, 'it''s' AS \"quoted\"\"name\", '2026-01-01'::DATE AS dt", "", 0);
    output(tab, "sql", "text.sql", "simple", "", true, true, false, false, true);
    script = read_text("text.sql");
    check_sql(script);
    free(script);
    check_sql("SELECT IF(n='1' AND typeof(n)='VARCHAR' AND dt='2026-01-01', 1, error('text mode')) FROM simple");
    output(tab, "sql", "append.sql", "simple", "", false, false, false, false, true);
    compare("append.sql", "INSERT INTO \"simple\" (\"n\", \"quoted\"\"name\", \"dt\") VALUES\n(1, 'it''s', '2026-01-01');\n\n");
    pond_close(tab);
}

static void workbook(void) {
    uint64_t tab = result_for("SELECT 'a\tb' AS tab, '=1+2' AS text, NULL AS nil, false AS flag, 1.5 AS n, "
                              "9223372036854775807::BIGINT AS id, '<&> 🦆' AS special", "", 0);
    output(tab, "xlsx", "test.xlsx", "Data & sales", "", true, false, false, false, true);
    output(tab, "xlsx", "no-header.xlsx", "Sheet1", "", false, false, false, false, true);
    output(tab, "xlsx", "bad.xlsx", "bad/name", "", true, false, false, false, false);
    pond_close(tab);
    tab = result_from("test.xlsx", "SELECT * FROM data", "", 0);
    assert(pond_count(tab, 0) == 1 && pond_count(tab, 1) == 7);
    expect_value(tab, 8, 2, "Data & sales");
    expect_value(tab, 1, 0, "tab");
    expect_value(tab, 2, 0, "a\tb");
    expect_value(tab, 2, 1, "=1+2");
    expect_value(tab, 2, 2, NULL);
    expect_value(tab, 2, 3, "false");
    expect_value(tab, 2, 4, "1.5");
    expect_value(tab, 2, 5, "9223372036854775807");
    expect_value(tab, 2, 6, "<&> 🦆");
    pond_close(tab);
    tab = result_for("SELECT repeat('é',32768) AS oversized", "", 0);
    output(tab, "xlsx", "oversized.xlsx", "Sheet1", "", true, false, false, false, false);
    assert(access("oversized.xlsx", F_OK) != 0);
    pond_close(tab);
}

// Stand in for a filesystem without hard links, such as FAT or exFAT.
static bool no_links;
int link(const char *from, const char *to) {
    if (no_links) {
        errno = EPERM;
        return -1;
    }
    return linkat(AT_FDCWD, from, AT_FDCWD, to, 0);
}

static void without_links(void) {
#ifdef __linux__
    uint64_t tab = result_for("SELECT 321 AS value", "", 0);
    no_links = true;
    output(tab, "csv", "portable.csv", ",", "", true, false, false, false, true);
    compare("portable.csv", "value\n321");
    uint64_t job = pond_export_prepare(tab, "csv", "taken.csv", ",", "", true, false, false, false, NULL, 0, NULL, 0);
    assert(job && !pond_export_status(job));
    FILE *f = fopen("taken.csv", "wx");
    assert(f && fputs("late arrival", f) >= 0 && fclose(f) == 0);
    pond_export_launch(job, false);
    await_job(job, 2);
    pond_export_finish(job);
    compare("taken.csv", "late arrival");
    no_links = false;
    pond_close(tab);
#endif
}

static void changed_destination(void) {
    uint64_t tab = result_for("SELECT 123 AS value", "", 0);
    FILE *f = fopen("changed.csv", "wx");
    assert(f && fputs("original", f) >= 0 && fclose(f) == 0);
    uint64_t job = pond_export_prepare(tab, "csv", "changed.csv", ",", "", true, false, false, true,
                                       NULL, 0, NULL, 0);
    assert(job && !pond_export_status(job));
    uint8_t path[4096] = {0};
    size_t n = pond_export_staging(job, path, sizeof(path) - 1);
    assert(n && n < sizeof(path) && access((const char *)path, F_OK) == 0);
    struct stat original;
    assert(!stat("changed.csv", &original));
    f = fopen("changed.csv", "r+");
    assert(f && fputs("modified", f) >= 0 && fclose(f) == 0);
    // Same inode, size and second as the approved file.
#ifdef __APPLE__
    struct timespec before = original.st_mtimespec;
#else
    struct timespec before = original.st_mtim;
#endif
    struct timespec times[] = {{.tv_nsec = UTIME_OMIT}, before};
    times[1].tv_nsec = (before.tv_nsec + 1000000) % 1000000000;
    assert(!utimensat(AT_FDCWD, "changed.csv", times, 0));
    pond_export_launch(job, false);
    await_job(job, 2);
    uint8_t error[256] = {0};
    assert(pond_export_text(job, false, error, sizeof(error) - 1));
    assert(strstr((const char *)error, "Destination changed"));
    pond_export_finish(job);
    assert(access((const char *)path, F_OK) && errno == ENOENT);
    compare("changed.csv", "modified");
    job = pond_export_prepare(tab, "csv", "new.csv", ",", "", true, false, false, false, NULL, 0, NULL, 0);
    assert(job && !pond_export_status(job));
    f = fopen("new.csv", "wx");
    assert(f && fputs("late arrival", f) >= 0 && fclose(f) == 0);
    pond_export_launch(job, false);
    await_job(job, 2);
    pond_export_finish(job);
    compare("new.csv", "late arrival");
    job = pond_export_prepare(tab, "parquet", "new.parquet", "gzip", "", true, false, false, false,
                              NULL, 0, NULL, 0);
    assert(job && !pond_export_status(job));
    pond_export_finish(job);
    assert(access("new.parquet", F_OK) && errno == ENOENT);
    pond_close(tab);
}

static void copy_and_cancel(void) {
    uint64_t tab = result_for("SELECT i, 'row' || i AS name, NULL AS other FROM range(20000) t(i)", "", 1);
    uint64_t rows[] = {19999, 0, 0, 4};
    uint64_t columns[] = {1, 0};
    uint64_t job = pond_export_start(tab, "clipboard", "", "", "", true, false, false, false, rows, 4, columns, 2);
    await_job(job, 1);
    assert(pond_export_rows(job) == 3);
    uint8_t out[256] = {0};
    assert(pond_export_text(job, true, out, sizeof(out)) == strlen((const char *)out));
    assert(!strcmp((const char *)out, "i\tname\n19999\trow19999\n19995\trow19995\n0\trow0"));
    pond_export_finish(job);
    job = pond_export_start(tab, "clipboard", "", "", "", true, false, false, false, NULL, 0, columns, 1);
    await_job(job, 1);
    assert(pond_export_rows(job) == 20000);
    size_t n = pond_export_text(job, true, NULL, 0);
    assert(n > 140000);
    uint8_t *clip = calloc(n + 1, 1);
    assert(pond_export_text(job, true, clip, n) == n && !strncmp((char *)clip, "name\nrow19999", 13));
    assert(!strcmp((char *)clip + n - 5, "\nrow0"));
    free(clip);
    pond_export_finish(job);
    pond_close(tab);

    tab = result_for("SELECT 'a\tb' AS x, NULL AS y", "", 0);
    const char *expected[] = {"a\tb", "NULL"};
    for (uint64_t col = 0; col < 2; ++col) {
        job = pond_export_start(tab, "clipboard", "", "", "", false, false, false, false, rows + 1, 1, &col, 1);
        await_job(job, 1);
        memset(out, 0, sizeof(out));
        assert(pond_export_text(job, true, out, sizeof(out)) == strlen(expected[col]));
        assert(!strcmp((char *)out, expected[col]));
        pond_export_finish(job);
    }
    job = pond_export_start(tab, "clipboard", "", "", "", false, false, false, false, rows, 1, NULL, 0);
    await_job(job, 2);
    pond_export_finish(job);
    pond_close(tab);

    tab = result_for("SELECT [1,NULL] AS v, 'two' AS v, {'a': 'b'} AS v", "", 0);
    const char *nested[] = {"v\tv\tv\n\"[1,null]\"\ttwo\t\"{\"\"a\"\":\"\"b\"\"}\"",
                            "v\tv\n\"[1,null]\"\t\"{\"\"a\"\":\"\"b\"\"}\""};
    uint64_t sparse[] = {0, 2};
    for (int i = 0; i < 2; i++) {
        job = pond_export_start(tab, "clipboard", "", "", "", true, false, false, false,
                                NULL, 0, i ? sparse : NULL, i ? 2 : 0);
        await_job(job, 1);
        memset(out, 0, sizeof(out));
        assert(pond_export_text(job, true, out, sizeof(out)) == strlen(nested[i]));
        assert(!strcmp((char *)out, nested[i]));
        pond_export_finish(job);
    }
    output(tab, "csv", "raw-nested.csv", ",", "", true, false, false, false, true);
    compare("raw-nested.csv", "v,v,v\n\"[1, NULL]\",two,{'a': b}");
    pond_close(tab);

    tab = result_for("SELECT i, repeat('x',400) AS payload FROM range(180000) t(i)", "", 0);
    job = pond_export_start(tab, "md", "abort.md", "", "", true, true, false, false, NULL, 0, NULL, 0);
    pond_export_cancel(job);
    await_job(job, 3);
    pond_export_finish(job);
    assert(access("abort.md", F_OK) != 0);
#ifdef __linux__
    job = pond_export_start(tab, "clipboard", "", "", "", true, false, false, false, NULL, 0, NULL, 0);
    await_job(job, 2);
    memset(out, 0, sizeof(out));
    assert(pond_export_text(job, false, out, sizeof(out)) && strstr((const char *)out, "64 MiB"));
    pond_export_finish(job);
#endif
    job = pond_export_start(tab, "csv", "test.csv", ",", "", true, false, false, true, NULL, 0, NULL, 0);
    assert(job);
    while (!pond_export_rows(job) && !pond_export_status(job)) usleep(100);
    pond_export_cancel(job);
    await_job(job, 3);
    pond_export_finish(job);
    compare("test.csv", "normal val;\"comma,val\";\"comma quote, \"\"val\"\"\"");
    struct rlimit old;
    assert(!getrlimit(RLIMIT_FSIZE, &old));
    struct rlimit small = {.rlim_cur = 1024, .rlim_max = old.rlim_max};
    signal(SIGXFSZ, SIG_IGN);
    assert(!setrlimit(RLIMIT_FSIZE, &small));
    output(tab, "csv", "test.csv", ",", "", true, false, false, true, false);
    assert(!setrlimit(RLIMIT_FSIZE, &old));
    compare("test.csv", "normal val;\"comma,val\";\"comma quote, \"\"val\"\"\"");
    pond_close(tab);
}

int main(int argc, char **argv) {
    assert(argc == 2 && chdir(argv[1]) == 0);
    assert(asprintf(&source, "%s/source.csv", argv[1]) > 0);
    FILE *f = fopen(source, "wx");
    assert(f && fputs("i\n1\n", f) >= 0 && fclose(f) == 0);
    assert(duckdb_open(NULL, &db) == DuckDBSuccess && duckdb_connect(db, &verifier) == DuckDBSuccess);
    text_formats();
    typed_formats();
    workbook();
    changed_destination();
    without_links();
    copy_and_cancel();
    compare(source, "i\n1\n");
    DIR *dir = opendir(".");
    assert(dir);
    struct dirent *entry;
    while ((entry = readdir(dir))) assert(!strstr(entry->d_name, ".pondpilot-export-"));
    closedir(dir);
    free(source);
    duckdb_disconnect(&verifier);
    duckdb_close(&db);
    puts("Native export and clipboard checks passed");
}
