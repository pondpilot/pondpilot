// Linux test-only instrumentation. Observe the frame Blood actually presents,
// after its accessibility update. Never record editor text or result cells.
#define _GNU_SOURCE
#include <assert.h>
#include <atk/atk.h>
#include <dlfcn.h>
#include <duckdb.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
#include <webgpu/webgpu.h>

static typeof(&atk_object_set_name) set_name;
static typeof(&wgpuSurfacePresent) present;
static typeof(&wgpuAdapterGetLimits) limits;
static typeof(&duckdb_open_ext) open_db;
static typeof(&duckdb_set_config) set_config;
static int trace;
static bool limited;
static uint32_t frames;
static struct {
    uint64_t ns;
    uint32_t line, column, query, row, changes, padding;
} frame;

__attribute__((constructor)) static void setup(void) {
    set_name = dlsym(RTLD_NEXT, "atk_object_set_name");
    present = dlsym(RTLD_NEXT, "wgpuSurfacePresent");
    limits = dlsym(RTLD_NEXT, "wgpuAdapterGetLimits");
    open_db = dlsym(RTLD_NEXT, "duckdb_open_ext");
    set_config = dlsym(RTLD_NEXT, "duckdb_set_config");
    assert(set_name && present && limits && open_db && set_config);
    assert(getenv("POND_TRACE_FD"));
    trace = atoi(getenv("POND_TRACE_FD"));
    assert(trace > 2 && !fcntl(trace, F_SETFD, FD_CLOEXEC));
    limited = getenv("POND_LIMIT_DB") != NULL;
    // Do not instrument desktop subprocesses.
    assert(!unsetenv("LD_PRELOAD"));
}

WGPUStatus wgpuAdapterGetLimits(WGPUAdapter adapter, WGPULimits *out) {
    WGPUAdapterInfo info = WGPU_ADAPTER_INFO_INIT;
    assert(wgpuAdapterGetInfo(adapter, &info) == WGPUStatus_Success);
    fprintf(stderr, "renderer=%.*s vendor=%04x device=%04x\n", (int)info.device.length,
            info.device.data, info.vendorID, info.deviceID);
    if (getenv("POND_PERF_GPU") && *getenv("POND_PERF_GPU"))
        assert(info.adapterType == WGPUAdapterType_DiscreteGPU || info.adapterType == WGPUAdapterType_IntegratedGPU);
    wgpuAdapterInfoFreeMembers(info);
    return limits(adapter, out);
}

duckdb_state duckdb_open_ext(const char *path, duckdb_database *db, duckdb_config config, char **error) {
    if (limited) {
        assert(!set_config(config, "memory_limit", "64MB"));
        assert(!set_config(config, "threads", "2"));
    }
    return open_db(path, db, config, error);
}

// Both hooks run on the UI thread. A row label changes when scrolled into
// view. Incrementing changes distinguishes those frames from idle redraws.
void atk_object_set_name(AtkObject *object, const char *name) {
    set_name(object, name);
    unsigned line, col, query, row;
    if (name && sscanf(name, "Ln %u, Col %u", &line, &col) == 2) {
        frame.line = line;
        frame.column = col;
    } else if (name && sscanf(name, "pp-%u-%u", &query, &row) == 2) {
        frame.query = query;
        frame.row = row;
        ++frame.changes;
    }
}

WGPUStatus wgpuSurfacePresent(WGPUSurface surface) {
    WGPUStatus status = present(surface);
    if (status == WGPUStatus_Success) {
        struct timespec now;
        assert(!clock_gettime(CLOCK_MONOTONIC, &now));
        frame.ns = (uint64_t)now.tv_sec * 1000000000 + now.tv_nsec;
        assert(++frames <= 65536 && write(trace, &frame, sizeof(frame)) == sizeof(frame));
    }
    return status;
}
