#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <windows.h>

// The app and DuckDB exchange UTF-8 paths with '/' separators. Only Win32
// sees UTF-16. Callers own all returned strings, even for temporary paths.
wchar_t *pond_win_wide(const char *path);
char *pond_win_utf8(const wchar_t *path);
char *pond_win_canonical(const char *path);
char *pond_win_target(const char *path);
bool pond_win_module(char *file, size_t size);
bool pond_win_identity(const char *path, BY_HANDLE_FILE_INFORMATION *info);
int pond_win_access(const char *path);
char *pond_win_private_dir(const char *parent);
bool pond_win_remove(const char *path, bool directory);
