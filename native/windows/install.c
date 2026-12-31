// Register one unpacked, versioned package for the current Windows user.
// Neither upgrades nor removal touch the workspace or delete package trees.
#include <windows.h>
#include <bcrypt.h>
#include <shlobj.h>
#include <stdio.h>
#include <stdlib.h>
#include <stdbool.h>
#include <string.h>
#include <wchar.h>

#define PROGID L"io.pondpilot.PondPilot"
#define CLASSES L"Software\\Classes\\"
#define KEY CLASSES PROGID
#define COMMAND KEY L"\\shell\\open\\command"
#define CAPACITY 32768

static const WCHAR *const associations[] = {
    L".csv", L".tsv", L".json", L".parquet", L".xlsx", L".duckdb", L".db",
    L".dta", L".sas7bdat", L".sav", L".zsav", L".por", L".xpt", L".sql", L".zip"
};

static bool format(WCHAR *out, const WCHAR *pattern, const WCHAR *arg) {
    int n = swprintf(out, CAPACITY, pattern, arg);
    return n > 0 && n < CAPACITY;
}

static bool digest(BCRYPT_ALG_HANDLE algorithm, const WCHAR *path, const char *expected) {
    HANDLE file = CreateFileW(path, GENERIC_READ, FILE_SHARE_READ, NULL, OPEN_EXISTING,
                              FILE_FLAG_SEQUENTIAL_SCAN | FILE_FLAG_OPEN_REPARSE_POINT, NULL);
    if (file == INVALID_HANDLE_VALUE) return false;
    BY_HANDLE_FILE_INFORMATION meta;
    BCRYPT_HASH_HANDLE hash = NULL;
    bool ok = GetFileInformationByHandle(file, &meta) &&
              !(meta.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) &&
              BCryptCreateHash(algorithm, &hash, NULL, 0, NULL, 0, 0) == 0;
    BYTE block[65536], result[32];
    while (ok) {
        DWORD bytes;
        ok = ReadFile(file, block, sizeof(block), &bytes, NULL);
        if (!ok || !bytes) break;
        ok = BCryptHashData(hash, block, bytes, 0) == 0;
    }
    if (ok) ok = BCryptFinishHash(hash, result, sizeof(result), 0) == 0;
    if (hash) BCryptDestroyHash(hash);
    CloseHandle(file);
    const char *hex = "0123456789abcdef";
    for (size_t i = 0; ok && i < sizeof(result); ++i)
        ok = expected[2 * i] == hex[result[i] >> 4] && expected[2 * i + 1] == hex[result[i] & 15];
    return ok;
}

static bool verify(const WCHAR *root) {
    WCHAR path[CAPACITY];
    if (!*root || !format(path, L"%ls\\SHA256SUMS", root)) return false;
    FILE *manifest = _wfopen(path, L"rb");
    if (!manifest) return false;
    BCRYPT_ALG_HANDLE algorithm = NULL;
    bool ok = BCryptOpenAlgorithmProvider(&algorithm, BCRYPT_SHA256_ALGORITHM, NULL, 0) == 0;
    bool app = false, renderer = false, installer = false, version = false;
    char line[2048], previous[2048] = {0};
    while (ok && fgets(line, sizeof(line), manifest)) {
        size_t n = strlen(line);
        ok = n > 69 && line[n - 1] == '\n' && !memcmp(line + 64, "  ./", 4);
        if (!ok) break;
        line[n - 1] = 0;
        const char *file = line + 68;
        if (strpbrk(file, "\\:") || *file == '/' || strstr(file, "../") ||
            strcmp(file, previous) <= 0) { ok = false; break; }
        strcpy(previous, file);
        int size = swprintf(path, CAPACITY, L"%ls\\%hs", root, file);
        if (size < 1 || size >= CAPACITY) { ok = false; break; }
        for (WCHAR *p = path; *p; ++p) if (*p == L'/') *p = L'\\';
        ok = digest(algorithm, path, line);
        if (!ok) fprintf(stderr, "File missing or modified: %s\n", file);
        app |= !strcmp(file, "bin/pondpilot.exe");
        renderer |= !strcmp(file, "bin/resvg.exe");
        version |= !strcmp(file, "VERSION");
        installer |= !strcmp(file, "install.exe");
    }
    ok = ok && !ferror(manifest) && app && renderer && version && installer;
    fclose(manifest);
    if (algorithm) BCryptCloseAlgorithmProvider(algorithm, 0);
    return ok;
}

static bool read_value(const WCHAR *key, const WCHAR *name, WCHAR *out) {
    DWORD size = CAPACITY * sizeof(WCHAR);
    out[0] = 0;
    LSTATUS status = RegGetValueW(HKEY_CURRENT_USER, key, name, RRF_RT_REG_SZ, NULL, out, &size);
    return status == ERROR_SUCCESS || status == ERROR_FILE_NOT_FOUND || status == ERROR_PATH_NOT_FOUND;
}

static bool write_value(const WCHAR *key, const WCHAR *name, const WCHAR *text) {
    if (!text || !*text) {
        LSTATUS s = RegDeleteKeyValueW(HKEY_CURRENT_USER, key, name);
        return s == ERROR_SUCCESS || s == ERROR_FILE_NOT_FOUND || s == ERROR_PATH_NOT_FOUND;
    }
    DWORD bytes = (DWORD)((wcslen(text) + 1) * sizeof(WCHAR));
    return RegSetKeyValueW(HKEY_CURRENT_USER, key, name, REG_SZ, text, bytes) == ERROR_SUCCESS;
}

static bool open_command(const WCHAR *root, WCHAR *out) {
    return format(out, L"\"%ls\\bin\\pondpilot.exe\" \"%%1\"", root);
}

// Register Open With suggestions. Never replace the user's default handler.
static bool registration(const WCHAR *root, const WCHAR *previous) {
    bool add = *root != 0, ok = true;
    WCHAR path[CAPACITY];
    for (size_t i = 0; i < ARRAYSIZE(associations); ++i) {
        if (!format(path, CLASSES L"%ls\\OpenWithProgids", associations[i])) return false;
        if (add) {
            if (RegSetKeyValueW(HKEY_CURRENT_USER, path, PROGID, REG_NONE, NULL, 0) != ERROR_SUCCESS)
                ok = false;
        } else if (!write_value(path, PROGID, NULL)) ok = false;
    }
    if (add) {
        ok = ok && write_value(KEY, NULL, L"PondPilot") &&
             format(path, L"\"%ls\\bin\\pondpilot.exe\",0", root) &&
             write_value(KEY L"\\DefaultIcon", NULL, path) &&
             open_command(root, path) && write_value(COMMAND, NULL, path) &&
             write_value(KEY, L"PreviousDirectory", previous) && write_value(KEY, L"Directory", root);
    } else {
        // Remove only the specific values we created. Other keys in this
        // namespace (including any user-added shell verbs) survive removal.
        ok &= write_value(COMMAND, NULL, NULL);
        ok &= write_value(KEY L"\\DefaultIcon", NULL, NULL);
        ok &= write_value(KEY, L"PreviousDirectory", NULL);
        ok &= write_value(KEY, L"Directory", NULL);
        ok &= write_value(KEY, NULL, NULL);
        const WCHAR *keys[] = {COMMAND, KEY L"\\shell\\open", KEY L"\\shell", KEY L"\\DefaultIcon", KEY};
        for (size_t i = 0; i < ARRAYSIZE(keys); ++i) {
            HKEY h;
            if (RegOpenKeyExW(HKEY_CURRENT_USER, keys[i], 0, KEY_READ, &h) != ERROR_SUCCESS) continue;
            DWORD subkeys = 0, values = 0;
            LSTATUS s = RegQueryInfoKeyW(h, NULL, NULL, NULL, &subkeys, NULL, NULL, &values, NULL, NULL, NULL, NULL);
            RegCloseKey(h);
            if (s == ERROR_SUCCESS && !subkeys && !values) RegDeleteKeyW(HKEY_CURRENT_USER, keys[i]);
        }
    }
    return ok;
}

// Verify new shortcuts and any existing one we intend to replace or remove.
static bool points_to(IShellLinkW *link, IPersistFile *file, const WCHAR *path, const WCHAR *target) {
    WCHAR existing[CAPACITY], expanded[CAPACITY];
    if (FAILED(IPersistFile_Load(file, path, STGM_READ)) ||
        IShellLinkW_GetPath(link, existing, CAPACITY, NULL, SLGP_RAWPATH) != S_OK || !*existing) return false;
    if (!wcscmp(target, existing)) return true;
    DWORD n = GetLongPathNameW(existing, expanded, CAPACITY);
    return n && n < CAPACITY && !wcscmp(target, expanded);
}

static bool save_link(IShellLinkW *link, IPersistFile *file, const WCHAR *path, const WCHAR *target) {
    if (FAILED(IPersistFile_Save(file, path, FALSE))) return false;
    if (points_to(link, file, path, target)) return true;
    // Some shell implementations store only an ANSI LinkInfo path. Retry
    // with a filesystem alias if available. Never publish a broken link.
    WCHAR alias[CAPACITY];
    DWORD n = GetShortPathNameW(target, alias, CAPACITY);
    return n && n < CAPACITY && wcscmp(target, alias) &&
           SUCCEEDED(IShellLinkW_SetPath(link, alias)) &&
           SUCCEEDED(IPersistFile_Save(file, path, FALSE)) && points_to(link, file, path, target);
}

static bool shortcut(const WCHAR *current, const WCHAR *next) {
    IShellLinkW *link = NULL;
    IPersistFile *file = NULL;
    WCHAR *folder = NULL, path[CAPACITY], target[CAPACITY];
    bool ok = SUCCEEDED(SHGetKnownFolderPath(&FOLDERID_Programs, KF_FLAG_CREATE, NULL, &folder)) &&
              format(path, L"%ls\\PondPilot.lnk", folder) &&
              SUCCEEDED(CoCreateInstance(&CLSID_ShellLink, NULL, CLSCTX_INPROC_SERVER,
                                         &IID_IShellLinkW, (void **)&link)) &&
              SUCCEEDED(IShellLinkW_QueryInterface(link, &IID_IPersistFile, (void **)&file));
    if (!ok) goto done;
    DWORD attrs = GetFileAttributesW(path);
    if (attrs != INVALID_FILE_ATTRIBUTES) {
        ok = *current && !(attrs & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) &&
             format(target, L"%ls\\bin\\pondpilot.exe", current) && points_to(link, file, path, target);
        if (ok && !*next) ok = DeleteFileW(path);
    } else ok = GetLastError() == ERROR_FILE_NOT_FOUND;
    if (ok && *next) {
        WCHAR temp[MAX_PATH];
        ok = format(target, L"%ls\\bin\\pondpilot.exe", next) &&
             SUCCEEDED(IShellLinkW_SetPath(link, target)) &&
             SUCCEEDED(IShellLinkW_SetArguments(link, L"")) &&
             SUCCEEDED(IShellLinkW_SetIconLocation(link, target, 0)) &&
             SUCCEEDED(IShellLinkW_SetWorkingDirectory(link, next)) &&
             GetTempFileNameW(folder, L"ppl", 0, temp);
        if (ok) {
            ok = save_link(link, file, temp, target) &&
                 MoveFileExW(temp, path, attrs == INVALID_FILE_ATTRIBUTES ? 0 : MOVEFILE_REPLACE_EXISTING);
            if (!ok) DeleteFileW(temp);
        }
    }
done:
    if (file) IPersistFile_Release(file);
    if (link) IShellLinkW_Release(link);
    CoTaskMemFree(folder);
    return ok;
}

static bool activate(const WCHAR *here, const WCHAR *action) {
    WCHAR current[CAPACITY], previous[CAPACITY], command[CAPACITY], expected[CAPACITY];
    if (!read_value(KEY, L"Directory", current) || !read_value(KEY, L"PreviousDirectory", previous) ||
        !read_value(COMMAND, NULL, command)) return false;
    if (*current ? (!open_command(current, expected) || wcscmp(command, expected)) : *command != 0)
        return false;
    const WCHAR *next = here;
    if (!wcscmp(action, L"--rollback")) {
        if (wcscmp(here, current) || !*previous) return false;
        next = previous;
    } else if (!wcscmp(action, L"--uninstall")) {
        if (wcscmp(here, current)) return false;
        next = L"";
    }
    if (*next && !verify(next)) return false;
    const WCHAR *saved = !wcscmp(current, next) ? previous : current;
    if (!registration(next, saved) || !shortcut(current, next)) {
        if (!registration(current, previous)) fputs("Could not restore the previous registration.\n", stderr);
        return false;
    }
    SHChangeNotify(SHCNE_ASSOCCHANGED, SHCNF_IDLIST, NULL, NULL);
    return true;
}

int wmain(int argc, WCHAR **argv) {
    if (argc != 2 || (wcscmp(argv[1], L"--check") && wcscmp(argv[1], L"--install") &&
                      wcscmp(argv[1], L"--uninstall") && wcscmp(argv[1], L"--rollback"))) {
        fputs("Usage: install.exe --check | --install | --rollback | --uninstall\n", stderr);
        return 2;
    }
    WCHAR root[CAPACITY];
    DWORD n = GetModuleFileNameW(NULL, root, CAPACITY);
    if (!n || n >= CAPACITY || !wcsrchr(root, L'\\')) return 1;
    *wcsrchr(root, L'\\') = 0;
    if (!wcscmp(argv[1], L"--check")) return verify(root) ? 0 : 1;
    HANDLE guard = CreateMutexW(NULL, FALSE, L"Local\\" PROGID L".Installer");
    if (!guard || GetLastError() == ERROR_ALREADY_EXISTS) return 1;
    HRESULT hr = CoInitializeEx(NULL, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
    bool ok = SUCCEEDED(hr) && activate(root, argv[1]);
    if (SUCCEEDED(hr)) CoUninitialize();
    CloseHandle(guard);
    if (!ok) fputs("Could not update PondPilot registration. Check the active package, its files and Start shortcut.\n", stderr);
    return ok ? 0 : 1;
}
