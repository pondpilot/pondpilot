// Run with bash tests/duck-benchmark.sh. Exercise the actual application
// workers and restrict the buffer pool before DuckDB locks its configuration.
#define _GNU_SOURCE
#include "../app/duck.h"
#include <assert.h>
#include <dirent.h>
#include <sys/resource.h>

static duckdb_state open_limited(const char *path, duckdb_database *db, duckdb_config config, char **error) {
    assert(!duckdb_set_config(config, "memory_limit", "64MB"));
    assert(!duckdb_set_config(config, "threads", "2"));
    return duckdb_open_ext(path, db, config, error);
}

#define duckdb_open_ext open_limited
#include "../app/duck.c"
#undef duckdb_open_ext

static double milliseconds(void) {
    struct timespec now;
    assert(!clock_gettime(CLOCK_MONOTONIC, &now));
    return (double)now.tv_sec * 1000 + (double)now.tv_nsec / 1000000;
}

static void expect(uint64_t tab, int kind, int row, int col, const char *expected) {
    char buffer[4097] = {0};
    if (pond_read(tab, kind, row, col, buffer, sizeof(buffer) - 1) < 0 || strcmp(buffer, expected)) {
        fprintf(stderr, "Expected '%s', got '%s'\n", expected, buffer);
        abort();
    }
}

static void run(uint64_t tab, const char *sql, const char *first) {
    assert(pond_start(tab, "", sql, "", 0, false, 0, 128));
    pond_wait(tab);
    expect(tab, 0, 0, 0, "");
    if (first) expect(tab, 2, 0, 0, first);
}

static void first_page(uint64_t tab, const char *sql) {
    assert(pond_start(tab, "", sql, "", 0, false, 0, 128));
    while (!pond_count(tab, 14)) {
        if (pond_ready(tab)) {
            expect(tab, 0, 0, 0, "");
            fputs("Missing streaming preview\n", stderr);
            abort();
        }
        usleep(100);
    }
    assert(pond_count(tab, 2) == 128);
}

static uint64_t disk_bytes(const char *scratch) {
    DIR *dir = opendir(scratch);
    assert(dir);
    struct dirent *entry;
    uint64_t bytes = 0;
    while ((entry = readdir(dir))) {
        struct stat st;
        assert(!fstatat(dirfd(dir), entry->d_name, &st, 0));
        if (S_ISREG(st.st_mode)) bytes += (uint64_t)st.st_blocks * 512;
    }
    closedir(dir);
    return bytes;
}

static int compare_times(const void *left, const void *right) {
    double a = *(const double *)left, b = *(const double *)right;
    return (a > b) - (a < b);
}

static double page(uint64_t tab, const char *filter, const char *order, uint64_t offset, uint64_t total, const char *first) {
    double start = milliseconds();
    assert(pond_order(tab, order) && pond_start(tab, "", "", filter, 0, false, offset, 128));
    pond_wait(tab);
    double time = milliseconds() - start;
    expect(tab, 0, 0, 0, "");
    assert(pond_count(tab, 0) == total);
    expect(tab, 2, 0, 0, first);
    return time;
}

static double total(uint64_t tab, const char *sql, const char *expected) {
    double start = milliseconds();
    assert(pond_inspect(tab, sql));
    pond_wait(tab);
    double time = milliseconds() - start;
    expect(tab, 0, 0, 0, "");
    expect(tab, 12, 0, 0, expected);
    return time;
}

// A table is read page by page, not copied, and a sort or a search is only done
// once. The limits in performance.sh catch a copy, a scan for every page and a
// second search. tests/duck.c checks that a sort doesn't read every column.
static void browse(uint64_t root, uint64_t tab) {
    char *file = format("%s/browse.duckdb", getenv("TMPDIR"));
    duckdb_database db;
    duckdb_connection conn;
    assert(!duckdb_open(file, &db) && !duckdb_connect(db, &conn));
    assert(!duckdb_query(conn, "CREATE TABLE items AS SELECT i AS id, hash(i) % 1000003 AS code, i * 1.5 AS price, 'item ' || i AS name, "
                               "md5(i::VARCHAR) AS a, md5((i + 1)::VARCHAR) AS b, md5((i + 2)::VARCHAR) AS c, md5((i + 3)::VARCHAR) AS d "
                               "FROM range(2000000) t(i)", NULL));
    duckdb_disconnect(&conn);
    duckdb_close(&db);
    assert(pond_register(root, file, "shop", ""));
    pond_wait(root);
    expect(root, 0, 0, 0, "");
    double start = milliseconds();
    run(tab, "SELECT * FROM shop.main.items", "0");
    double first = milliseconds() - start;
    assert(pond_count(tab, 0) == 2000000);
    double late = page(tab, "", "", 1999900, 2000000, "1999900");
    double sorted = page(tab, "", "-3", 0, 2000000, "1999999");
    double next = page(tab, "", "-3", 5000, 2000000, "1994999");
    double deep = page(tab, "", "-3", 1500000, 2000000, "499999");
    double column = total(tab, "SELECT sum(id) FROM temp.main.pond_set", "1999999000000");
    double search = page(tab, "item 77777", "", 0, 11, "77777");
    double found = total(tab, "SELECT count(*) FROM temp.main.pond_set", "11");
    printf("browse_rows=2000000 browse_first_ms=%.2f browse_late_ms=%.2f browse_sort_ms=%.2f browse_next_ms=%.2f "
           "browse_deep_ms=%.2f browse_total_ms=%.2f browse_search_ms=%.2f browse_found_ms=%.2f\n",
           first, late, sorted, next, deep, column, search, found);
    unlink(file);
    free(file);
}

int main(void) {
    double start = milliseconds();
    uint64_t a = pond_open(), b = pond_session(a);
    assert(a && b);
    double opened = milliseconds();
    char *scratch = strdup(((Query *)(uintptr_t)a)->workspace->scratch);
    assert(scratch);

    first_page(a, "SELECT i, 'sample data ' || i AS label FROM range(5000000) t(i)");
    double preview = milliseconds();
    assert(pond_count(a, 14) < 5000000);
    expect(a, 2, 127, 1, "sample data 127");
    pond_wait(a);
    double completed = milliseconds();
    expect(a, 0, 0, 0, "");
    assert(pond_count(a, 0) == 5000000);
    uint64_t disk = disk_bytes(scratch);
    assert(disk);
    double seek = milliseconds();
    assert(pond_start(a, "", "", "", 0, false, 4999995, 128));
    pond_wait(a);
    double last_page = milliseconds() - seek;
    expect(a, 0, 0, 0, "");
    expect(a, 2, 4, 1, "sample data 4999999");
    printf("rows=5000000 threads=2 memory_limit=64MB open_ms=%.2f first_page_ms=%.2f "
           "result_ms=%.2f last_page_ms=%.2f allocated_spill_mib=%.2f\n",
           opened - start, preview - opened, completed - opened, last_page, disk / 1048576.0);

    browse(a, b);

    // Aggressive polling used to re-interrupt ROLLBACK. Verify the catalog
    // and committed rows in both the cancelled tab and an independent reader.
    run(a, "CREATE TABLE facts(i INTEGER); USE pondpilot; ATTACH ':memory:' AS scratch; "
           "CREATE TABLE scratch.main.items AS SELECT 9 v", NULL);
    enum { attempts = 80 };
    double times[attempts];
    for (int i = 0; i < attempts; i++) {
        first_page(a, i % 2 ? "DETACH scratch; SELECT md5(i::VARCHAR) FROM range(2000000) t(i)"
                            : "INSERT INTO facts VALUES(1); SELECT md5(i::VARCHAR) FROM range(2000000) t(i)");
        double cancel = milliseconds();
        pond_cancel(a);
        while (!pond_ready(a)) usleep(20);
        times[i] = milliseconds() - cancel;
        expect(a, 0, 0, 0, "Query cancelled.");
        const char *check = "SELECT v+(SELECT count(*) FROM facts) FROM scratch.main.items";
        run(a, check, "9");
        run(b, check, "9");
    }
    pond_close(b);
    pond_close(a);
    assert(access(scratch, F_OK) && errno == ENOENT);
    free(scratch);

    struct rusage usage;
    assert(!getrusage(RUSAGE_SELF, &usage));
    double rss = (double)usage.ru_maxrss / 1024;
#if defined(__APPLE__)
    rss /= 1024; // bytes on Darwin, KiB on Linux
#endif
    qsort(times, attempts, sizeof(*times), compare_times);
    printf("cancellations=%d p50_ms=%.2f p95_ms=%.2f max_ms=%.2f peak_rss_mib=%.2f\n",
           attempts, times[attempts / 2 - 1], times[attempts * 95 / 100 - 1], times[attempts - 1], rss);
}
