// Test-only linker wrappers. Record only the rendered cursor, numbered row
// markers and query status. The installed executable has neither wrapper.
#include <windows.h>
#include <duckdb.h>
#include <stdio.h>
#include <stdlib.h>
#include "ui_win.h"

extern typeof(duckdb_open_ext) __real_duckdb_open_ext;
extern typeof(ui_gpu_render) __real_ui_gpu_render;

duckdb_state __wrap_duckdb_open_ext(const char *path, duckdb_database *db, duckdb_config config, char **error) {
    if (config && (duckdb_set_config(config, "memory_limit", "64MB") ||
                   duckdb_set_config(config, "threads", "2"))) abort();
    return __real_duckdb_open_ext(path, db, config, error);
}

uint64_t __wrap_ui_gpu_render(
    UiGpu *gpu, const QuadInst *quads, uint32_t nq, const TriInst *tris, uint32_t nt,
    const TextRun *runs, uint32_t nr, const uint8_t *text, uint64_t length,
    const StrokeInst *strokes, uint32_t ns, const ImageInst *images, uint32_t ni,
    const ClipRect *clips, uint32_t nc, float width, uint64_t flags
) {
    uint64_t elapsed = __real_ui_gpu_render(gpu, quads, nq, tris, nt, runs, nr, text, length,
                                            strokes, ns, images, ni, clips, nc, width, flags);
    if (!elapsed) return elapsed;
    // The runner and Wine share a UTC clock. Sample immediately after the
    // renderer submits its swap chain, before parsing any text runs.
    FILETIME stamp;
    GetSystemTimePreciseAsFileTime(&stamp);
    ULARGE_INTEGER ticks = {.LowPart = stamp.dwLowDateTime, .HighPart = stamp.dwHighDateTime};
    struct {
        uint64_t ns;
        uint32_t line, column, query, bottom, running, cancelled;
    } frame = {.ns = (ticks.QuadPart - 116444736000000000ULL) * 100};
    for (uint32_t i = 0; i < nr; ++i) {
        uint64_t at = runs[i].byte_off, size = runs[i].byte_len;
        char label[64];
        if (size < 5 || size >= sizeof(label) || at + size > length) continue;
        memcpy(label, text + at, size);
        label[size] = '\0';
        unsigned line, col, query, row;
        if (!strncmp(label, "Ln ", 3) && sscanf(label, "Ln %u, Col %u", &line, &col) == 2) {
            frame.line = line;
            frame.column = col;
        } else if (!strncmp(label, "pp-", 3) && sscanf(label, "pp-%u-%u", &query, &row) == 2) {
            frame.query = query;
            if (row > frame.bottom) frame.bottom = row;
        } else if (!strcmp(label, "Query running")) frame.running = 1;
        else if (!strcmp(label, "Query cancelled.")) frame.cancelled = 1;
    }
    static HANDLE trace;
    static uint32_t count;
    if (!trace) trace = CreateFileW(L"frames.bin", GENERIC_WRITE, FILE_SHARE_READ, NULL, CREATE_NEW, 0, NULL);
    DWORD written;
    if (++count > 65536 || !WriteFile(trace, &frame, sizeof(frame), &written, NULL) || written != sizeof(frame))
        abort();
    return elapsed;
}
