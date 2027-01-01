#include "pond_windows_desktop.h"
#include "pond_windows_files.h"
#include <objbase.h>
#include <shobjidl.h>
#include <stdlib.h>
#include <string.h>
#include <wchar.h>

int64_t pond_desktop_theme(void) {
    HIGHCONTRASTW contrast = {.cbSize = sizeof(contrast)};
    if (SystemParametersInfoW(SPI_GETHIGHCONTRAST, sizeof(contrast), &contrast, 0) &&
        (contrast.dwFlags & HCF_HIGHCONTRASTON)) {
        COLORREF bg = GetSysColor(COLOR_WINDOW);
        return 299 * GetRValue(bg) + 587 * GetGValue(bg) + 114 * GetBValue(bg) >= 128000 ? 2 : 1;
    }
    DWORD light = 0, size = sizeof(light);
    LONG result = RegGetValueW(HKEY_CURRENT_USER,
        L"Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize", L"AppsUseLightTheme",
        RRF_RT_REG_DWORD, NULL, &light, &size);
    if (result == ERROR_FILE_NOT_FOUND) return 2; // Windows default
    return result == ERROR_SUCCESS ? (light ? 2 : 1) : 0;
}

static BOOL CALLBACK show_window(HWND window, LPARAM unused) {
    (void)unused;
    DWORD process = 0;
    GetWindowThreadProcessId(window, &process);
    if (process != GetCurrentProcessId() || !IsWindowVisible(window) || GetWindow(window, GW_OWNER)) return TRUE;
    if (IsIconic(window)) ShowWindow(window, SW_RESTORE);
    // A dialog of the system disables the window behind it.
    SetForegroundWindow(GetLastActivePopup(window));
    return FALSE;
}

// Another launch asked for the window.
void pond_desktop_show(uint64_t host, const char *token) {
    (void)host;
    (void)token;
    EnumWindows(show_window, 0);
}

// Only the process that the user started can pass the foreground on.
void pond_desktop_let_show(uint32_t pid) { if (pid) AllowSetForegroundWindow(pid); }

typedef struct {
    char *data;
    size_t size, capacity;
} Paths;

static bool append_path(Paths *paths, const wchar_t *name) {
    char *path = pond_win_utf8(name);
    if (!path || !*path) { free(path); return false; }
    size_t length = strlen(path) + 1;
    if (length > INT64_MAX - paths->size) { free(path); return false; }
    if (paths->size + length > paths->capacity) {
        size_t capacity = 2 * (paths->size + length);
        char *next = realloc(paths->data, capacity);
        if (!next) { free(path); return false; }
        paths->data = next;
        paths->capacity = capacity;
    }
    memcpy(paths->data + paths->size, path, length);
    paths->size += length;
    free(path);
    return true;
}

// The Win32 message thread owns the HDROP only during WM_DROPFILES. Blood
// pulls one path per call, querying the size first. Consume it on copy only.
static Paths dropped;
static size_t consumed;
static SRWLOCK drop_lock = SRWLOCK_INIT;

void pond_win_receive_drop(HDROP drop) {
    UINT count = DragQueryFileW(drop, UINT_MAX, NULL, 0);
    AcquireSRWLockExclusive(&drop_lock);
    for (UINT i = 0; i < count; ++i) {
        UINT length = DragQueryFileW(drop, i, NULL, 0);
        if (!length || length >= 32768) continue;
        wchar_t *wide = malloc(((size_t)length + 1) * sizeof(*wide));
        if (!wide) break;
        bool ok = DragQueryFileW(drop, i, wide, length + 1) == length && append_path(&dropped, wide);
        free(wide);
        if (!ok) break;
    }
    ReleaseSRWLockExclusive(&drop_lock);
    DragFinish(drop);
}

static void clear_drops(void) {
    free(dropped.data);
    dropped = (Paths){0};
    consumed = 0;
}

void pond_win_discard_drops(void) {
    AcquireSRWLockExclusive(&drop_lock);
    clear_drops();
    ReleaseSRWLockExclusive(&drop_lock);
}

int64_t pond_desktop_drop(uint8_t *dst, uint64_t len) {
    AcquireSRWLockExclusive(&drop_lock);
    size_t n = 0;
    if (consumed < dropped.size) {
        const char *path = dropped.data + consumed;
        n = strlen(path);
        if (dst && len >= n) {
            memcpy(dst, path, n);
            consumed += n + 1;
            if (consumed == dropped.size) clear_drops();
        }
    }
    ReleaseSRWLockExclusive(&drop_lock);
    return (int64_t)n;
}

static HRESULT collect_item(IShellItem *item, Paths *paths) {
    PWSTR name = NULL;
    HRESULT hr = IShellItem_GetDisplayName(item, SIGDN_FILESYSPATH, &name);
    if (SUCCEEDED(hr) && !append_path(paths, name)) hr = E_FAIL;
    CoTaskMemFree(name);
    return hr;
}

static HRESULT collect_files(IFileDialog *dialog, Paths *paths) {
    IFileOpenDialog *open = NULL;
    HRESULT hr = IFileDialog_QueryInterface(dialog, &IID_IFileOpenDialog, (void **)&open);
    if (FAILED(hr)) return hr;
    IShellItemArray *items = NULL;
    hr = IFileOpenDialog_GetResults(open, &items);
    IFileOpenDialog_Release(open);
    if (FAILED(hr)) return hr;
    DWORD count = 0;
    hr = IShellItemArray_GetCount(items, &count);
    for (DWORD i = 0; SUCCEEDED(hr) && i < count; ++i) {
        IShellItem *item = NULL;
        hr = IShellItemArray_GetItemAt(items, i, &item);
        if (SUCCEEDED(hr)) {
            hr = collect_item(item, paths);
            IShellItem_Release(item);
        }
    }
    IShellItemArray_Release(items);
    return hr;
}

static HRESULT suggest_destination(IFileDialog *dialog, const char *name) {
    wchar_t *wide = pond_win_wide(name);
    if (!wide || !*wide) { free(wide); return E_INVALIDARG; }
    wchar_t *slash = wcsrchr(wide, L'\\');
    HRESULT hr = S_OK;
    if (slash) {
        wchar_t first = slash[1];
        slash[1] = 0; // Keep the separator for drive roots such as C:\.
        IShellItem *folder = NULL;
        hr = SHCreateItemFromParsingName(wide, NULL, &IID_IShellItem, (void **)&folder);
        if (SUCCEEDED(hr)) {
            hr = IFileDialog_SetFolder(dialog, folder);
            IShellItem_Release(folder);
        }
        slash[1] = first;
    }
    if (SUCCEEDED(hr)) hr = IFileDialog_SetFileName(dialog, slash ? slash + 1 : wide);
    free(wide);
    return hr;
}

static HRESULT choose(const char *kind, const char *name, Paths *paths) {
    bool save = !strcmp(kind, "save"), folder = !strcmp(kind, "folder"), script = !strcmp(kind, "script");
    bool many = script || !strcmp(kind, "data");
    if (!save && !folder && !many && strcmp(kind, "one")) return E_INVALIDARG;
    IFileDialog *dialog = NULL;
    HRESULT hr = CoCreateInstance(save ? &CLSID_FileSaveDialog : &CLSID_FileOpenDialog, NULL,
                                   CLSCTX_INPROC_SERVER, &IID_IFileDialog, (void **)&dialog);
    if (FAILED(hr)) return hr;
    FILEOPENDIALOGOPTIONS flags = FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST | FOS_NOCHANGEDIR | FOS_DONTADDTORECENT;
    if (save) flags |= FOS_OVERWRITEPROMPT | FOS_NOREADONLYRETURN;
    else if (folder) flags |= FOS_PICKFOLDERS;
    else flags |= FOS_FILEMUSTEXIST;
    if (many) flags |= FOS_ALLOWMULTISELECT;
    hr = IFileDialog_SetOptions(dialog, flags);
    if (SUCCEEDED(hr) && save) hr = suggest_destination(dialog, name);
    if (SUCCEEDED(hr) && !save && !folder) {
        COMDLG_FILTERSPEC filters[] = {
            {script ? L"SQL scripts and archives" : L"Data files",
             script ? L"*.sql;*.zip" :
                L"*.csv;*.tsv;*.json;*.parquet;*.xlsx;*.duckdb;*.db;*.dta;*.xpt;*.sas7bdat;*.sav;*.zsav;*.por"},
            {L"All files", L"*.*"}
        };
        hr = IFileDialog_SetFileTypes(dialog, ARRAYSIZE(filters), filters);
    }
    if (SUCCEEDED(hr)) hr = IFileDialog_Show(dialog, GetActiveWindow());
    if (SUCCEEDED(hr) && many) hr = collect_files(dialog, paths);
    else if (SUCCEEDED(hr)) {
        IShellItem *item = NULL;
        hr = IFileDialog_GetResult(dialog, &item);
        if (SUCCEEDED(hr)) {
            hr = collect_item(item, paths);
            IShellItem_Release(item);
        }
    }
    IFileDialog_Release(dialog);
    return hr;
}

// One dialog is outstanding on the UI thread. Keep the NUL-separated
// result alive for the size probe and any short-buffer retries.
int64_t pond_desktop_dialog(const char *kind, const char *name, uint8_t *dst, uint64_t len) {
    static _Thread_local Paths pending;
    if (!kind || !name) return -2;
    if (!pending.size) {
        HRESULT hr = CoInitializeEx(NULL, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
        if (FAILED(hr)) return -1;
        hr = choose(kind, name, &pending);
        CoUninitialize();
        if (FAILED(hr) || !pending.size) {
            free(pending.data);
            pending = (Paths){0};
            if (hr == HRESULT_FROM_WIN32(ERROR_CANCELLED)) return 0;
            return hr == REGDB_E_CLASSNOTREG || hr == E_NOINTERFACE ? -1 : -2;
        }
    }
    int64_t size = (int64_t)pending.size - 1;
    if (dst && len >= (uint64_t)size) {
        memcpy(dst, pending.data, (size_t)size);
        free(pending.data);
        pending = (Paths){0};
    }
    return size;
}
