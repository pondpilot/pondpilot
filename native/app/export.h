#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

// Give a complete staged file its final name in the same folder, unless that
// name is already taken. Unix only.
bool pond_publish_new(const char *staged, const char *path);

// An export borrows one idle result connection until pond_export_finish.
// Every string and selection is copied before start returns. Indices are
// absolute in the filtered, sorted result, zero-based. Empty means all.
uint64_t pond_export_start(uint64_t grid, const char *format, const char *path,
                           const char *option, const char *second, bool header,
                           bool first_flag, bool second_flag, bool overwrite,
                           const uint64_t *rows, size_t row_count,
                           const uint64_t *columns, size_t column_count);
// Interactive callers reserve the destination before launching a writer.
// Record the stage for recovery and recheck approval between prepare and
// launch. Calling finish without launch discards a reservation.
uint64_t pond_export_prepare(uint64_t grid, const char *format, const char *path,
                             const char *option, const char *second, bool header,
                             bool first_flag, bool second_flag, bool overwrite,
                             const uint64_t *rows, size_t row_count,
                             const uint64_t *columns, size_t column_count);
uint64_t pond_export_staging(uint64_t job, uint8_t *path, size_t capacity);
void pond_export_launch(uint64_t job, bool managed);
void pond_export_cancel(uint64_t job);
// Block until completion when a synchronous caller owns the job. The result
// is still readable until finish, which also cancels any outstanding work.
void pond_export_wait(uint64_t job);
void pond_export_finish(uint64_t job);
uint64_t pond_export_rows(uint64_t job);
// 0 running, 1 committed, 2 failed, 3 cancelled.
uint32_t pond_export_status(uint64_t job);
// After completion only. Returns the size needed, never a truncated prefix.
uint64_t pond_export_text(uint64_t job, bool clipboard, uint8_t *out, size_t capacity);
