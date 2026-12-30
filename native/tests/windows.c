// Windows integration checks. Run only inside a disposable working directory
// containing the real sample files and a PNG rendered by the packaged resvg.
#include "duck.h"
#include "export.h"
#include "pond_windows_files.h"
#include "pond_windows_desktop.h"
#include "ui_win.h"
#include "../ui_clips.h"
#include <shlobj.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define CHECK(expr) do { if (!(expr)) { \
    fprintf(stderr, "%s:%d: %s (Win32 %lu)\n", __FILE__, __LINE__, #expr, GetLastError()); \
    exit(1); \
} } while (0)

static void query(uint64_t tab, const char *file, const char *sql) {
    CHECK(pond_start(tab, file, sql, "", 0, false, 0, 8));
    pond_wait(tab);
    char error[4096] = {0};
    if (pond_read(tab, 0, 0, 0, error, sizeof(error) - 1)) {
        fprintf(stderr, "%s %s\n%s\n", file, sql, error);
        exit(1);
    }
}

static void cell(uint64_t tab, uint64_t row, uint64_t column, const char *want) {
    char got[256] = {0};
    CHECK(pond_read(tab, 2, row, column, got, sizeof(got) - 1) >= 0);
    if (strcmp(got, want)) {
        fprintf(stderr, "expected '%s', got '%s'\n", want, got);
        exit(1);
    }
}

static void result(uint64_t job, uint32_t expect) {
    CHECK(job);
    pond_export_wait(job);
    if (pond_export_status(job) != expect) {
        uint8_t message[2049] = {0};
        pond_export_text(job, false, message, sizeof(message) - 1);
        fprintf(stderr, "expected status %u, got %u: %s\n", expect, pond_export_status(job), message);
        exit(1);
    }
    pond_export_finish(job);
}

static void output(uint64_t tab, const char *format, const char *file, const char *option,
                   bool overwrite, bool success) {
    uint64_t job = pond_export_start(tab, format, file, option, "", true, !strcmp(format, "md"),
                                     false, overwrite, NULL, 0, NULL, 0);
    result(job, success ? 1 : 2);
    if (success) {
        BY_HANDLE_FILE_INFORMATION info;
        CHECK(pond_win_identity(file, &info) && !(info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY));
    }
}

static void contents(const wchar_t *path, const char *expected) {
    FILE *file = _wfopen(path, L"rb");
    char data[1024] = {0};
    CHECK(file && fread(data, 1, sizeof(data), file) == strlen(expected));
    CHECK(!memcmp(data, expected, strlen(expected)) && !fclose(file));
}

static void readstat(uint64_t tab) {
    const char *files[] = {"sample.dta", "sample.sas7bdat", "sample.sav", "sample.zsav", "sample.por", "sample.xpt"};
    for (size_t i = 0; i < ARRAYSIZE(files); ++i) {
        query(tab, files[i], "SELECT * FROM data");
        CHECK(pond_count(tab, 0) == (i < 2 ? 5 : 3));
        CHECK(pond_count(tab, 1) == (i < 2 ? 7 : 3));
        cell(tab, 0, i < 2 ? 2 : 0, i < 2 ? "2018-05-06" : "Alice");
    }
    puts("ReadStat verified all six input formats");
}

static void export_races(uint64_t tab) {
    query(tab, "", "SELECT i, repeat('a', 80) AS payload FROM range(100000) t(i)");
    for (int action = 0; action < 3; ++action) {
        FILE *file;
        if (action != 2) {
            file = _wfopen(L"change.csv", L"wb");
            CHECK(file && fputs("initial", file) >= 0 && !fclose(file));
        }
        uint64_t job = pond_export_start(tab, "csv", "change.csv", ",", "", true, false, false,
                                         action != 2, NULL, 0, NULL, 0);
        CHECK(job);
        while (!pond_export_rows(job) && !pond_export_status(job)) Sleep(1);
        CHECK(!pond_export_status(job));
        if (action == 0) {
            pond_export_cancel(job);
        } else {
            file = _wfopen(L"change.csv", L"wb");
            CHECK(file && fputs("external changes", file) >= 0 && !fclose(file));
        }
        result(job, action == 0 ? 3 : 2);
        contents(L"change.csv", action == 0 ? "initial" : "external changes");
        CHECK(DeleteFileW(L"change.csv"));
    }
    WIN32_FIND_DATAW info;
    HANDLE tracked = FindFirstFileW(L".pondpilot-*", &info);
    CHECK(tracked == INVALID_HANDLE_VALUE && GetLastError() == ERROR_FILE_NOT_FOUND);
    puts("No partial exports after cancellation, concurrent edit or late file creation");
}

// The runner caps this process's file size at 4 MiB. Fail well into the
// write, then prove that a smaller export still works in the same session.
static void quota(void) {
    uint64_t tab = pond_workspace("");
    CHECK(tab);
    query(tab, "", "SELECT i, repeat('x', 80) AS payload FROM range(100000) t(i)");
    FILE *file = _wfopen(L"quota.csv", L"wb");
    CHECK(file && fputs("original", file) >= 0 && !fclose(file));
    uint64_t job = pond_export_start(tab, "csv", "quota.csv", ",", "", true, false, false,
                                     true, NULL, 0, NULL, 0);
    CHECK(job);
    pond_export_wait(job);
    CHECK(pond_export_status(job) == 2 && pond_export_rows(job) > 40000);
    pond_export_finish(job);
    contents(L"quota.csv", "original");
    WIN32_FIND_DATAW info;
    CHECK(FindFirstFileW(L".pondpilot-*", &info) == INVALID_HANDLE_VALUE && GetLastError() == ERROR_FILE_NOT_FOUND);
    query(tab, "", "SELECT 17 AS retry");
    output(tab, "csv", "quota.csv", ",", true, true);
    contents(L"quota.csv", "retry\n17");
    pond_close(tab);
    puts("File size limit interrupted export without replacing the destination or blocking retry");
}

static void source_identity(uint64_t tab, uint64_t other) {
    const wchar_t *files[] = {L"approved.csv", L"replacement.csv"};
    for (size_t i = 0; i < ARRAYSIZE(files); ++i) {
        FILE *file = _wfopen(files[i], L"wb");
        CHECK(file && fputs(i ? "n\n202\n" : "n\n101\n", file) >= 0 && !fclose(file));
    }
    CHECK(pond_register(tab, "approved.csv", "orders", ""));
    pond_wait(tab);
    query(other, "", "SELECT n FROM orders");
    cell(other, 0, 0, "101");
    CHECK(MoveFileW(files[0], L"original.csv"));
    CHECK(CreateHardLinkW(files[0], files[1], NULL));
    CHECK(pond_protected_path(other, "original.csv"));
    output(other, "csv", "original.csv", ",", true, false);
    contents(L"original.csv", "n\n101\n");
    CHECK(pond_start(other, "", "SELECT n FROM orders", "", 0, false, 0, 8));
    pond_wait(other);
    char error[2048] = {0};
    CHECK(pond_read(other, 0, 0, 0, error, sizeof(error) - 1) > 0 && strstr(error, "Permission"));
    CHECK(pond_replace(tab, "orders", "approved.csv", "orders", ""));
    pond_wait(tab);
    query(other, "", "SELECT n FROM orders");
    cell(other, 0, 0, "202");
    contents(L"original.csv", "n\n101\n");
    contents(files[1], "n\n202\n");
    puts("Replacing a source requires explicit approval before the new file identity is read");
}

static void engine(void) {
    CHECK(!pond_win_wide("\x80"));
    const char *invalid[] = {"data.csv:stream", "missing/bad.csv", "sales.csv.", "sales.csv ",
        "subfolder\\", "directory/", "con.csv", "NuL.txt", "COM1.json", "lpt².csv", "newline\n.csv"};
    for (size_t i = 0; i < ARRAYSIZE(invalid); ++i) CHECK(!pond_win_target(invalid[i]));
    CHECK(CopyFileW(L"sales.csv", L"Québec 🦆.csv", TRUE));
    CHECK(CreateHardLinkW(L"sales-link.csv", L"Québec 🦆.csv", NULL));
    uint64_t tab = pond_workspace("pondpilot.db");
    if (!tab) {
        char error[2048] = {0};
        pond_read(0, 0, 0, 0, error, sizeof(error) - 1);
        fprintf(stderr, "open failed: %s\n", error);
        exit(1);
    }
    CHECK(pond_remote_load(tab, "avro") && pond_remote_load(tab, "iceberg") &&
          pond_remote_load(tab, "excel") && pond_remote_load(tab, "httpfs") &&
          pond_remote_load(tab, "ducklake") && pond_remote_load(tab, "quack"));
    CHECK(!pond_remote_load(tab, "motherduck"));
    query(tab, "Québec 🦆.csv", "SELECT count(*), sum(total_revenue) FROM data");
    cell(tab, 0, 0, "36");
    CHECK(pond_protected_path(tab, "sales-link.csv"));
    output(tab, "csv", "sales-link.csv", ",", true, false);
    output(tab, "csv", "WORKSPACE.JSON", ",", true, false);
    output(tab, "csv", "workspace.open", ",", true, false);
    output(tab, "csv", "WORKSPACE.OPEN.LOCK", ",", true, false);
    output(tab, "csv", "workspace.export", ",", true, false);
    output(tab, "csv", "pondpilot.db.wal", ",", true, false);
    puts("Real signed extensions loaded, UTF-8 input and workspace protections verified");

    uint64_t other = pond_session(tab);
    CHECK(other);
    query(tab, "", "CREATE TEMP TABLE temp1 AS SELECT 7 AS n; SELECT * FROM temp1");
    query(other, "", "CREATE TEMP TABLE temp1 AS SELECT 9 AS n; SELECT * FROM temp1");
    cell(tab, 0, 0, "7");
    cell(other, 0, 0, "9");
    query(tab, "", "CREATE TABLE saved AS SELECT 23 AS n; SELECT 42 AS id, 'été' AS city");
    output(tab, "csv", "résultats 🦆.csv", ",", false, true);
    output(tab, "csv", "résultats 🦆.csv", ";", false, false);
    contents(L"résultats 🦆.csv", "id,city\n42,été");
    output(tab, "csv", "résultats 🦆.csv", ";", true, true);
    contents(L"résultats 🦆.csv", "id;city\n42;été");
    output(tab, "md", "résultats.md", "", false, true);
    output(tab, "parquet", "results 🦆.parquet", "zstd", false, true);
    output(tab, "xlsx", "report 🦆.xlsx", "Data & sales", false, true);
    query(other, "results 🦆.parquet", "SELECT city FROM data WHERE id=42");
    cell(other, 0, 0, "été");
    query(other, "report 🦆.xlsx", "SELECT city FROM data WHERE id=42");
    cell(other, 0, 0, "été");
    query(other, "data.json", "SELECT sum(n) FROM data");
    cell(other, 0, 0, "42");
    puts("Isolated connections, CSV replacement, Markdown, typed Parquet/XLSX round trips and JSON verified");
    readstat(other);
    source_identity(tab, other);
    pond_close(other);
    export_races(tab);
    pond_close(tab);
    tab = pond_workspace("pondpilot.db");
    CHECK(tab);
    query(tab, "", "SELECT n FROM saved");
    cell(tab, 0, 0, "23");
    pond_close(tab);
    puts("Managed database reopened with its saved data");
}

// Exercise the pinned upstream fixtures without granting a user's query
// access to an arbitrary local directory. This test database is independent.
static void catalogs(void) {
    duckdb_database db = NULL;
    duckdb_connection conn = NULL;
    CHECK(!duckdb_open(NULL, &db) && !duckdb_connect(db, &conn));
    const char *queries[] = {
        "SELECT count(*) = 10 AND sum(len(events)) = 11 AND min(visitor.cookie_id) = '12aa3637e280000' "
        "FROM read_avro('avro.avro')",
        "SELECT count(*) = 99 AND min(col) = 1 AND max(col) = 99 AND count(*) FILTER(col=0) = 0 "
        "FROM iceberg_scan('iceberg', allow_moved_paths=true)"
    };
    for (size_t i = 0; i < ARRAYSIZE(queries); ++i) {
        duckdb_result result = {0};
        if (duckdb_query(conn, queries[i], &result)) {
            fprintf(stderr, "%s\n", duckdb_result_error(&result));
            exit(1);
        }
        duckdb_data_chunk chunk = duckdb_fetch_chunk(result);
        CHECK(chunk && duckdb_data_chunk_get_size(chunk) == 1);
        duckdb_vector values = duckdb_data_chunk_get_vector(chunk, 0);
        CHECK(*(bool *)duckdb_vector_get_data(values));
        duckdb_destroy_data_chunk(&chunk);
        duckdb_destroy_result(&result);
    }
    duckdb_disconnect(&conn);
    duckdb_close(&db);
    puts("Avro nested events and Iceberg v3 deletion vector verified");
}

static void drop(void) {
    const wchar_t names[] = L"C:\\résultats 🦆.csv\0C:\\sales.csv\0";
    HGLOBAL handle = GlobalAlloc(GHND, sizeof(DROPFILES) + sizeof(names));
    CHECK(handle);
    DROPFILES *data = GlobalLock(handle);
    CHECK(data);
    data->pFiles = sizeof(*data);
    data->fWide = TRUE;
    memcpy(data + 1, names, sizeof(names));
    GlobalUnlock(handle);
    pond_win_receive_drop((HDROP)handle);
    const char *paths[] = {"C:/résultats 🦆.csv", "C:/sales.csv"};
    for (size_t i = 0; i < ARRAYSIZE(paths); ++i) {
        uint8_t dst[256] = {0};
        int64_t size = (int64_t)strlen(paths[i]);
        CHECK(pond_desktop_drop(NULL, 0) == size && pond_desktop_drop(dst, 1) == size);
        CHECK(!dst[0] && pond_desktop_drop(dst, size) == size && !strcmp((char *)dst, paths[i]));
    }
    CHECK(!pond_desktop_drop(NULL, 0));
    puts("Win32 HDROP preserves multiple UTF-16 names across short-buffer retries");
}

static void clipboard(HWND owner) {
    FILE *file = _wfopen(L"chart.png", L"rb");
    uint8_t png[65536];
    CHECK(file);
    size_t length = fread(png, 1, sizeof(png), file);
    CHECK(length && length < sizeof(png) && !fclose(file));
    CHECK(!pond_desktop_copy_png(png, 7) && pond_desktop_copy_png(png, length));
    CHECK(OpenClipboard(owner));
    HANDLE bytes = GetClipboardData(RegisterClipboardFormatW(L"PNG"));
    HANDLE dib = GetClipboardData(CF_DIB);
    CHECK(bytes && dib && GlobalSize(bytes) >= length);
    void *original = GlobalLock(bytes);
    CHECK(original && !memcmp(original, png, length));
    GlobalUnlock(bytes);
    BITMAPINFOHEADER *header = GlobalLock(dib);
    CHECK(header && header->biWidth == 120 && header->biHeight == -60 && header->biBitCount == 32);
    uint8_t *first = (uint8_t *)(header + 1);
    CHECK(first[0] == 0x56 && first[1] == 0x34 && first[2] == 0x12 && first[3] == 0xff);
    GlobalUnlock(dib);
    CHECK(CloseClipboard());
    puts("Win32 clipboard preserved resvg PNG bytes and decoded BGRA pixels");

    const uint8_t html[] = "Version:1.0\r\nStartHTML:0000000105\r\nEndHTML:0000000191\r\n"
        "StartFragment:0000000137\r\nEndFragment:0000000159\r\n"
        "<html><body><!--StartFragment--><pre>SELECT 🦆</pre><!--EndFragment--></body></html>";
    const uint8_t plain[] = "SELECT 🦆\n-- a/b\r\n";
    CHECK(!pond_desktop_copy_html(html, sizeof(html), plain, sizeof(plain) - 1));
    CHECK(!pond_desktop_copy_html(html, sizeof(html) - 1, (const uint8_t *)"\x80", 1));
    CHECK(pond_desktop_copy_html(html, sizeof(html) - 1, plain, sizeof(plain) - 1));
    CHECK(OpenClipboard(owner));
    HANDLE rich = GetClipboardData(RegisterClipboardFormatW(L"HTML Format"));
    CHECK(rich && GlobalSize(rich) >= sizeof(html));
    original = GlobalLock(rich);
    CHECK(original && !memcmp(original, html, sizeof(html)));
    GlobalUnlock(rich);
    HANDLE text = GetClipboardData(CF_UNICODETEXT);
    CHECK(text);
    const WCHAR *wide = GlobalLock(text);
    CHECK(wide && !wcscmp(wide, L"SELECT 🦆\r\n-- a/b\r\n"));
    GlobalUnlock(text);
    CHECK(CloseClipboard());
    puts("Win32 CF_HTML and CF_UNICODETEXT retained UTF-8 offsets, CRLF and Unicode");
}

// Read the real application's clipboard from a different Win32 process.
static void capture(bool html) {
    CHECK(OpenClipboard(NULL));
    HANDLE bytes = GetClipboardData(RegisterClipboardFormatW(html ? L"HTML Format" : L"PNG"));
    CHECK(bytes);
    const uint8_t *data = GlobalLock(bytes);
    size_t length = GlobalSize(bytes);
    CHECK(data && length > 33 && length <= 128 * 1024 * 1024);
    if (html) {
        CHECK(memchr(data, 0, length));
        const char *text = (const char *)data;
        unsigned start, end, a, b;
        CHECK(sscanf(text, "Version:1.0\r\nStartHTML:%u\r\nEndHTML:%u\r\nStartFragment:%u\r\nEndFragment:%u",
                     &start, &end, &a, &b) == 4);
        CHECK(start < a && a < b && b < end && end == strlen(text));
        CHECK(!strncmp(text + start, "<html>", 6) && !strncmp(text + a, "<pre ", 5) &&
              !strncmp(text + b, "<!--EndFragment-->", 18) && strstr(text + a, "<span style="));
        HANDLE plain = GetClipboardData(CF_UNICODETEXT);
        CHECK(plain);
        const WCHAR *sql = GlobalLock(plain);
        CHECK(sql && !wcscmp(sql, L"select region, sum(total_revenue) as revenue from sales group by region"));
        GlobalUnlock(plain);
        puts("Rich copy from the editor produced validated HTML and plain SQL");
    } else {
        CHECK(!memcmp(data, "\x89PNG\r\n\x1a\n", 8));
        HANDLE dib = GetClipboardData(CF_DIB);
        CHECK(dib);
        BITMAPINFOHEADER *header = GlobalLock(dib);
        CHECK(header && header->biWidth > 600 && header->biHeight < -200 && header->biBitCount == 32);
        GlobalUnlock(dib);
        // GlobalSize may include padding after the IEND chunk.
        while (length && !data[length - 1]) --length;
        CHECK(length > 33 && !memcmp(data + length - 8, "IEND\xae\x42\x60\x82", 8));
        FILE *file = _wfopen(L"captured.png", L"wb");
        CHECK(file && fwrite(data, 1, length, file) == length && !fclose(file));
        puts("Copied chart exposed its original PNG and decoded DIB");
    }
    GlobalUnlock(bytes);
    CHECK(CloseClipboard());
}

// Drive the actual modal COM dialog on its STA. Show() dispatches timers.
// Only interact with a dialog owned by this test's window.
static HWND picker_owner;
static const WCHAR *picker_input;
static UINT picker_action;

static BOOL CALLBACK type_filename(HWND child, LPARAM input) {
    WCHAR name[32];
    if (!GetClassNameW(child, name, ARRAYSIZE(name)) || wcscmp(name, L"Edit") || !IsWindowVisible(child))
        return TRUE;
    CHECK(SetWindowTextW(child, (WCHAR *)input));
    return FALSE;
}

static void CALLBACK choose_file(HWND window, UINT message, UINT_PTR timer, DWORD time) {
    (void)window; (void)message; (void)time;
    HWND dialog = GetActiveWindow();
    if (!dialog || GetWindow(dialog, GW_OWNER) != picker_owner) return;
    WCHAR name[32];
    if (!GetClassNameW(dialog, name, ARRAYSIZE(name)) || wcscmp(name, L"#32770")) return;
    KillTimer(NULL, timer);
    if (picker_input) CHECK(!EnumChildWindows(dialog, type_filename, (LPARAM)picker_input));
    CHECK(PostMessageW(dialog, WM_COMMAND, MAKEWPARAM(picker_action, BN_CLICKED),
                       (LPARAM)GetDlgItem(dialog, picker_action)));
}

static void picker(const char *kind, const char *name, const WCHAR *input, const char *expected) {
    printf("Testing native %s picker\n", kind);
    picker_input = input;
    picker_action = expected ? IDOK : IDCANCEL;
    UINT_PTR timer = SetTimer(NULL, 0, 200, choose_file);
    CHECK(timer);
    int64_t n = pond_desktop_dialog(kind, name, NULL, 0);
    KillTimer(NULL, timer);
    if (!expected) {
        CHECK(n == 0);
        return;
    }
    CHECK(n == (int64_t)strlen(expected));
    uint8_t *result = calloc((size_t)n + 1, 1);
    CHECK(result && pond_desktop_dialog(kind, name, result, n - 1) == n && !result[0]);
    CHECK(pond_desktop_dialog(kind, name, result, n) == n && !strcmp((char *)result, expected));
    free(result);
}

static void dialogs(HWND owner) {
    picker_owner = owner;
    CHECK(pond_desktop_dialog("unknown", "", NULL, 0) == -2);
    picker("folder", "", NULL, NULL);
    picker("script", "", NULL, NULL);
    char *source = pond_win_canonical("sales.csv");
    WCHAR *wide = pond_win_wide(source);
    CHECK(source && wide);
    picker("one", "", wide, source);
    picker("data", "", wide, source);
    free(wide);
    free(source);
    char *target = pond_win_target("report [été] $1 🦆.xlsx");
    CHECK(target);
    picker("save", target, NULL, target);
    CHECK(pond_win_access(target) != 0);
    free(target);
    puts("File, folder, multiple-selection and literal Unicode save dialog lifecycles verified");
}

static void wrapping(void) {
    CHECK(SUCCEEDED(CoInitializeEx(NULL, COINIT_APARTMENTTHREADED)));
    UiText *text = ui_text_create(1.0f);
    CHECK(text);
    const uint8_t words[] = "XXXX XXXX";
    float metrics[4];
    CHECK(ui_text_font_metrics(text, 13, 0, metrics));
    float line = metrics[0] + metrics[1] + metrics[2];
    for (float scale = 1.0f; scale <= 2.0f; scale += 0.5f) {
        ui_text_set_scale(text, scale);
        ui_text_begin_frame(text);
        float width = ui_text_measure(text, scale, words, 4, 13, 0, NULL, 0) + 1;
        TextRun run = {.rect = {0, 0, width, 2 * line}, .rgba = {0, 0, 0, 255},
                       .size_milli = 13 * 16, .byte_len = sizeof(words) - 1};
        GlyphInst glyphs[16];
        ClipRect clips[2];
        uint32_t used = 0;
        CHECK(ui_text_shape(text, &run, 1, words, run.byte_len, false, glyphs, 0, 16, clips, &used, 2, 0) == 8);
        CHECK(fabsf(glyphs[4].pos[1] - glyphs[0].pos[1] - line * scale) <= 1.0f);
        run.align = UI_RUN_TRIM_CAP;
        uint32_t n = ui_text_shape(text, &run, 1, words, run.byte_len, false, glyphs, 0, 16, clips, &used, 2, 0);
        CHECK(n && n < 8);
    }
    ui_text_destroy(text);
    CoUninitialize();
    puts("DirectWrite preserved both lines of compact paragraphs and trimmed single-line controls at 100%, 150% and 200%");
}

int main(int argc, char **argv) {
    setbuf(stdout, NULL);
    SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX);
    if (argc == 3 && !strcmp(argv[1], "shell")) {
        // An explicit Open With choice leaves the default file handler alone.
        wchar_t *path = pond_win_wide(argv[2]);
        CHECK(path);
        SHELLEXECUTEINFOW request = {
            .cbSize = sizeof(request), .nShow = SW_SHOWNORMAL,
            .fMask = SEE_MASK_CLASSKEY | SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC | SEE_MASK_FLAG_NO_UI,
            .lpVerb = L"open", .lpFile = path
        };
        CHECK(SUCCEEDED(CoInitializeEx(NULL, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE)));
        // Wine does not merge HKCU\Software\Classes into HKCR. Pass the
        // installed per-user key directly to the Shell's class dispatcher.
        CHECK(RegOpenKeyExW(HKEY_CURRENT_USER, L"Software\\Classes\\io.pondpilot.PondPilot",
                            0, KEY_READ, &request.hkeyClass) == ERROR_SUCCESS);
        CHECK(ShellExecuteExW(&request) && request.hProcess);
        RegCloseKey(request.hkeyClass);
        DWORD code;
        // On a cold launch this process owns the application for the whole
        // interactive workflow. Warm handoffs have a shorter outer timeout.
        CHECK(WaitForSingleObject(request.hProcess, 180000) == WAIT_OBJECT_0);
        CHECK(GetExitCodeProcess(request.hProcess, &code) && !code);
        CloseHandle(request.hProcess);
        CoUninitialize();
        free(path);
        return 0;
    }
    if (argc == 2 && !strcmp(argv[1], "engine")) {
        catalogs();
        engine();
        return 0;
    }
    if (argc == 2 && !strcmp(argv[1], "quota")) {
        quota();
        return 0;
    }
    if (argc == 2 && (!strcmp(argv[1], "html") || !strcmp(argv[1], "png"))) {
        capture(!strcmp(argv[1], "html"));
        return 0;
    }
    CHECK(argc == 2 && !strcmp(argv[1], "desktop"));
    wrapping();
    HWND owner = CreateWindowExW(0, L"STATIC", L"PondPilot Windows test", WS_OVERLAPPEDWINDOW | WS_VISIBLE,
                                  10, 10, 320, 120, NULL, NULL, GetModuleHandleW(NULL), NULL);
    CHECK(owner);
    SetActiveWindow(owner);
    CHECK(GetActiveWindow() == owner);
    CHECK(pond_desktop_theme() >= 0 && pond_desktop_theme() <= 2);
    drop();
    clipboard(owner);
    dialogs(owner);
    CHECK(DestroyWindow(owner));
    return 0;
}
