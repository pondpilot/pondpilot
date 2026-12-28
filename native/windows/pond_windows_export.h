#pragma once
// Included by app/export.c after Export and the common failure helpers.
// Do not use CRT st_ino for optimistic replacement. It is zero on Windows.
#include <io.h>

static bool inspect_target(Export *e, const wchar_t *path, bool recheck) {
    HANDLE file = CreateFileW(path, 0, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                              NULL, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS,
                              NULL);
    if (file == INVALID_HANDLE_VALUE) {
        if (GetLastError() == ERROR_FILE_NOT_FOUND && !e->existed) return true;
        return failure(e, "Cannot inspect the destination. Check the file and folder permissions.");
    }
    BY_HANDLE_FILE_INFORMATION now;
    bool regular = GetFileType(file) == FILE_TYPE_DISK && GetFileInformationByHandle(file, &now) &&
                   !(now.dwFileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY));
    CloseHandle(file);
    if (!regular) return failure(e, "Choose a regular file as the destination.");
    if (recheck) {
        const BY_HANDLE_FILE_INFORMATION *was = &e->original;
        if (!e->existed || now.dwVolumeSerialNumber != was->dwVolumeSerialNumber ||
            now.nFileIndexHigh != was->nFileIndexHigh || now.nFileIndexLow != was->nFileIndexLow ||
            now.nFileSizeHigh != was->nFileSizeHigh || now.nFileSizeLow != was->nFileSizeLow ||
            CompareFileTime(&now.ftLastWriteTime, &was->ftLastWriteTime))
            return failure(e, "Destination changed during export. Choose a new file.");
    } else {
        if (!e->overwrite) return failure(e, "This file already exists. Confirm replacement to continue.");
        e->existed = true;
        e->original = now;
    }
    return true;
}

static FILE *create_output(const char *path, bool spool) {
    wchar_t *wide = pond_win_wide(path);
    if (!wide) return NULL;
    int flags = _O_BINARY | _O_CREAT | _O_EXCL | _O_NOINHERIT;
    // Markdown alignment needs a second pass. The spool disappears even
    // if another write fails or the export is cancelled before that pass.
    flags |= spool ? (_O_RDWR | _O_TEMPORARY) : _O_WRONLY;
    int fd = _wopen(wide, flags, _S_IREAD | _S_IWRITE);
    free(wide);
    if (fd < 0) return NULL;
    FILE *file = _fdopen(fd, spool ? "w+b" : "wb");
    if (!file) _close(fd);
    return file;
}

static bool open_target(Export *e) {
    char *target = pond_win_target(e->path);
    if (!target) return failure(e, "Choose an existing folder and a file name");
    free(e->path);
    e->path = target;
    if (pond_protected_path(e->grid, target))
        return failure(e, "Choose a different destination. This file belongs to the open workspace.");
    wchar_t *wide = pond_win_wide(target);
    if (!wide) return failure(e, "Invalid destination");
    bool ok = inspect_target(e, wide, false);
    free(wide);
    if (!ok) return false;
    const char *slash = strrchr(target, '/');
    if (!slash) return failure(e, "Invalid destination folder");
    e->directory = strndup(target, (size_t)(slash - target));
    if (!e->directory) return failure(e, "Out of memory");
    e->staging = pond_win_private_dir(e->directory);
    if (!e->staging) return failure(e, "Cannot create a private folder beside the destination");
    if (asprintf(&e->output, "%s/result", e->staging) < 0) {
        e->output = NULL;
        return failure(e, "Out of memory");
    }
    e->file = create_output(e->output, false);
    if (!e->file) return io_failure(e);
    if (e->format == PARQUET) {
        int status = fclose(e->file);
        e->file = NULL;
        if (status != 0) return io_failure(e);
    }
    if (e->format == MARKDOWN && e->first_flag) {
        char *path;
        if (asprintf(&path, "%s/cells", e->staging) < 0) return failure(e, "Out of memory");
        e->spool = create_output(path, true);
        free(path);
        if (!e->spool) return io_failure(e);
    }
    return true;
}

static bool publish(Export *e) {
    wchar_t *src = pond_win_wide(e->output);
    wchar_t *dst = pond_win_wide(e->path);
    bool ok = false;
    if (!src || !dst) {
        failure(e, "Invalid destination");
        goto done;
    }
    HANDLE staged = CreateFileW(src, GENERIC_WRITE, 0, NULL, OPEN_EXISTING,
                                FILE_FLAG_OPEN_REPARSE_POINT, NULL);
    BY_HANDLE_FILE_INFORMATION info;
    bool flushed = staged != INVALID_HANDLE_VALUE && GetFileInformationByHandle(staged, &info) &&
                   !(info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) && FlushFileBuffers(staged);
    if (staged != INVALID_HANDLE_VALUE) CloseHandle(staged);
    if (!flushed) {
        failure(e, "Could not flush the export to disk");
        goto done;
    }
    if (pond_protected_path(e->grid, e->path)) {
        failure(e, "Destination became an open data source during export");
        goto done;
    }
    if (!inspect_target(e, dst, true)) goto done;
    int expected = RUNNING;
    if (!atomic_compare_exchange_strong(&e->stage, &expected, COMMITTING)) goto done;
    // Same-volume rename. MoveFileEx never replaces a late arrival and
    // ReplaceFile preserves the previously approved destination's ACL.
    ok = e->existed ? ReplaceFileW(dst, src, NULL, 0, NULL, NULL)
                    : MoveFileExW(src, dst, MOVEFILE_WRITE_THROUGH);
    if (!ok) failure(e, "Could not finalize the export. Check permissions or close the other application.");
done:
    free(src);
    free(dst);
    return ok;
}
