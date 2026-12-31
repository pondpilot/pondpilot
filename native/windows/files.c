#define _GNU_SOURCE
#include "pond_windows_files.h"
#include <aclapi.h>
#include <errno.h>
#include <objbase.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <wchar.h>

wchar_t *pond_win_wide(const char *path) {
    if (!path) return NULL;
    int size = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, path, -1, NULL, 0);
    if (!size) return NULL;
    wchar_t *wide = malloc((size_t)size * sizeof(*wide));
    if (!wide || !MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, path, -1, wide, size)) {
        free(wide);
        return NULL;
    }
    for (wchar_t *p = wide; *p; ++p) if (*p == L'/') *p = L'\\';
    return wide;
}

char *pond_win_utf8(const wchar_t *path) {
    if (!path) return NULL;
    int size = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, path, -1, NULL, 0, NULL, NULL);
    if (!size) return NULL;
    char *utf8 = malloc((size_t)size);
    if (!utf8 || !WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, path, -1, utf8, size, NULL, NULL)) {
        free(utf8);
        return NULL;
    }
    for (char *p = utf8; *p; ++p) if (*p == '\\') *p = '/';
    return utf8;
}

bool pond_win_module(char *file, size_t size) {
    wchar_t path[32768];
    DWORD length = GetModuleFileNameW(NULL, path, ARRAYSIZE(path));
    if (!length || length >= ARRAYSIZE(path)) return false;
    char *utf8 = pond_win_utf8(path);
    bool ok = utf8 && strlen(utf8) < size;
    if (ok) memcpy(file, utf8, strlen(utf8) + 1);
    free(utf8);
    return ok;
}

static HANDLE open_metadata(const char *path, DWORD flags) {
    wchar_t *wide = pond_win_wide(path);
    if (!wide) return INVALID_HANDLE_VALUE;
    HANDLE file = CreateFileW(wide, 0, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                              NULL, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | flags, NULL);
    DWORD error = GetLastError();
    free(wide);
    if (file == INVALID_HANDLE_VALUE)
        errno = error == ERROR_FILE_NOT_FOUND || error == ERROR_PATH_NOT_FOUND ? ENOENT : EACCES;
    return file;
}

bool pond_win_identity(const char *path, BY_HANDLE_FILE_INFORMATION *info) {
    HANDLE file = open_metadata(path, FILE_FLAG_OPEN_REPARSE_POINT);
    if (file == INVALID_HANDLE_VALUE) return false;
    bool ok = GetFileType(file) == FILE_TYPE_DISK && GetFileInformationByHandle(file, info);
    CloseHandle(file);
    return ok;
}

int pond_win_access(const char *path) {
    BY_HANDLE_FILE_INFORMATION info;
    return pond_win_identity(path, &info) ? 0 : -1;
}

// _fullpath resolves '..' lexically, leaving junctions and symbolic links
// unresolved. Grants and workspace protection must agree on the final path.
char *pond_win_canonical(const char *path) {
    HANDLE file = open_metadata(path, 0);
    if (file == INVALID_HANDLE_VALUE) return NULL;
    wchar_t buffer[32768];
    DWORD length = GetFinalPathNameByHandleW(file, buffer, ARRAYSIZE(buffer), FILE_NAME_NORMALIZED);
    CloseHandle(file);
    if (!length || length >= ARRAYSIZE(buffer)) return NULL;
    wchar_t *name = buffer;
    if (!wcsncmp(name, L"\\\\?\\UNC\\", 8)) {
        name += 6;
        *name = L'\\';
    } else if (!wcsncmp(name, L"\\\\?\\", 4)) {
        name += 4;
    }
    return pond_win_utf8(name);
}

static bool device_name(const wchar_t *leaf) {
    size_t size = wcscspn(leaf, L".");
    while (size && leaf[size - 1] == L' ') --size;
    if (size == 3) return !_wcsnicmp(leaf, L"CON", 3) || !_wcsnicmp(leaf, L"PRN", 3) ||
                          !_wcsnicmp(leaf, L"AUX", 3) || !_wcsnicmp(leaf, L"NUL", 3);
    if (size == 4 && wcschr(L"123456789¹²³", leaf[3]))
        return !_wcsnicmp(leaf, L"COM", 3) || !_wcsnicmp(leaf, L"LPT", 3);
    return (size == 6 && !_wcsnicmp(leaf, L"CONIN$", size)) ||
           (size == 7 && !_wcsnicmp(leaf, L"CONOUT$", size));
}

// Resolve only the parent. Never follow a destination reparse point. Check
// the input before GetFullPathNameW can strip trailing spaces and dots.
char *pond_win_target(const char *path) {
    if (!path || !*path) return NULL;
    char tail = path[strlen(path) - 1];
    if (tail == '.' || tail == ' ' || tail == '/' || tail == '\\') return NULL;
    wchar_t *wide = pond_win_wide(path);
    if (!wide) return NULL;
    wchar_t full[32768], *leaf = NULL;
    DWORD n = GetFullPathNameW(wide, ARRAYSIZE(full), full, &leaf);
    free(wide);
    if (!n || n >= ARRAYSIZE(full) || !leaf || !*leaf || wcspbrk(leaf, L":*?\"<>|") ||
        device_name(leaf) || !wcsncmp(full, L"\\\\.\\", 4)) return NULL;
    for (wchar_t *p = leaf; *p; ++p) if (*p < L' ') return NULL;
    char *base = pond_win_utf8(leaf);
    *leaf = 0;
    char *parent = pond_win_utf8(full);
    char *dir = parent ? pond_win_canonical(parent) : NULL;
    char *out = NULL;
    if (dir && *dir && base && asprintf(&out, "%s%s%s", dir, dir[strlen(dir)-1] == '/' ? "" : "/", base) < 0)
        out = NULL;
    free(dir);
    free(parent);
    free(base);
    return out;
}

// Inherit only the current user's ACE, even if the chosen export folder is
// shared. The descriptor is applied atomically at directory creation.
static bool create_private(const wchar_t *path) {
    HANDLE token;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) return false;
    DWORD size = 0;
    GetTokenInformation(token, TokenUser, NULL, 0, &size);
    TOKEN_USER *user = size ? malloc(size) : NULL;
    bool ok = user && GetTokenInformation(token, TokenUser, user, size, &size);
    CloseHandle(token);
    PACL acl = NULL;
    if (ok) {
        EXPLICIT_ACCESSW access = {
            .grfAccessPermissions = FILE_ALL_ACCESS,
            .grfAccessMode = SET_ACCESS,
            .grfInheritance = SUB_CONTAINERS_AND_OBJECTS_INHERIT
        };
        BuildTrusteeWithSidW(&access.Trustee, user->User.Sid);
        SECURITY_DESCRIPTOR sd;
        SECURITY_ATTRIBUTES sa = {sizeof(sa), &sd, FALSE};
        ok = SetEntriesInAclW(1, &access, NULL, &acl) == ERROR_SUCCESS &&
             InitializeSecurityDescriptor(&sd, SECURITY_DESCRIPTOR_REVISION) &&
             SetSecurityDescriptorDacl(&sd, TRUE, acl, FALSE) &&
             SetSecurityDescriptorControl(&sd, SE_DACL_PROTECTED, SE_DACL_PROTECTED) &&
             CreateDirectoryW(path, &sa);
    }
    LocalFree(acl);
    free(user);
    return ok;
}

char *pond_win_private_dir(const char *parent) {
    GUID id;
    wchar_t text[39];
    if (!parent || !*parent || FAILED(CoCreateGuid(&id)) || !StringFromGUID2(&id, text, ARRAYSIZE(text)))
        return NULL;
    char *dir = NULL;
    if (asprintf(&dir, "%s/.pondpilot-%ls", parent, text) < 0) return NULL;
    wchar_t *wide = pond_win_wide(dir);
    if (!wide || !create_private(wide)) {
        free(dir);
        dir = NULL;
    }
    free(wide);
    return dir;
}

bool pond_win_remove(const char *path, bool directory) {
    wchar_t *wide = pond_win_wide(path);
    if (!wide) return false;
    bool ok = directory ? RemoveDirectoryW(wide) : DeleteFileW(wide);
    free(wide);
    return ok;
}
