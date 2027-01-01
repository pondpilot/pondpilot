#include "vault.h"

#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define SERVICE "PondPilot"

// Tests must not touch the passwords of whoever runs them.
static bool disabled(void) {
    const char *off = getenv("POND_VAULT");
    return off && !strcmp(off, "off");
}

void pond_vault_free(char *value) {
    if (!value) return;
    volatile char *p = value;
    while (*p) *p++ = 0;
    free(value);
}

#if defined(__APPLE__)
#include <Security/Security.h>

static CFMutableDictionaryRef item(const char *account) {
    CFMutableDictionaryRef query = CFDictionaryCreateMutable(NULL, 0, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
    CFStringRef name = CFStringCreateWithCString(NULL, account, kCFStringEncodingUTF8);
    if (query && name) {
        CFDictionarySetValue(query, kSecClass, kSecClassGenericPassword);
        CFDictionarySetValue(query, kSecAttrService, CFSTR(SERVICE));
        CFDictionarySetValue(query, kSecAttrAccount, name);
    }
    if (name) CFRelease(name);
    else if (query) { CFRelease(query); query = NULL; }
    return query;
}

static PondVaultStatus outcome(OSStatus status) {
    return status == errSecSuccess ? VAULT_OK : status == errSecItemNotFound ? VAULT_MISSING : VAULT_FAILED;
}

bool pond_vault_available(void) { return !disabled(); }
PondVaultWait *pond_vault_wait(void) { return NULL; }
void pond_vault_cancel(PondVaultWait *wait) { (void)wait; }
void pond_vault_done(PondVaultWait *wait) { (void)wait; }

PondVaultStatus pond_vault_read(const char *account, char **value, PondVaultWait *wait) {
    (void)wait;
    *value = NULL;
    CFMutableDictionaryRef query = disabled() ? NULL : item(account);
    if (!query) return VAULT_FAILED;
    CFDictionarySetValue(query, kSecReturnData, kCFBooleanTrue);
    CFDictionarySetValue(query, kSecMatchLimit, kSecMatchLimitOne);
    CFTypeRef data = NULL;
    PondVaultStatus status = outcome(SecItemCopyMatching(query, &data));
    CFRelease(query);
    if (status == VAULT_OK && data && CFGetTypeID(data) == CFDataGetTypeID())
        *value = strndup((const char *)CFDataGetBytePtr(data), (size_t)CFDataGetLength(data));
    if (data) CFRelease(data);
    return status == VAULT_OK && !*value ? VAULT_FAILED : status;
}

PondVaultStatus pond_vault_write(const char *account, const char *value, PondVaultWait *wait) {
    (void)wait;
    CFMutableDictionaryRef query = disabled() ? NULL : item(account);
    if (!query) return VAULT_FAILED;
    CFDataRef data = CFDataCreate(NULL, (const UInt8 *)value, (CFIndex)strlen(value));
    OSStatus status = errSecAllocate;
    if (data) {
        const void *key = kSecValueData, *bytes = data;
        CFDictionaryRef change = CFDictionaryCreate(NULL, &key, &bytes, 1, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
        if (change) {
            status = SecItemUpdate(query, change);
            CFRelease(change);
        }
        if (status == errSecItemNotFound) {
            CFDictionarySetValue(query, kSecValueData, data);
            status = SecItemAdd(query, NULL);
        }
        CFRelease(data);
    }
    CFRelease(query);
    return outcome(status);
}

PondVaultStatus pond_vault_remove(const char *account, PondVaultWait *wait) {
    (void)wait;
    CFMutableDictionaryRef query = disabled() ? NULL : item(account);
    if (!query) return VAULT_FAILED;
    OSStatus status = SecItemDelete(query);
    CFRelease(query);
    return outcome(status);
}

#elif defined(_WIN32)
#include <windows.h>
#include <wincred.h>

static wchar_t *target(const char *account) {
    int size = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, account, -1, NULL, 0);
    const size_t lead = sizeof(SERVICE);
    wchar_t *name = size > 0 ? malloc((lead + (size_t)size) * sizeof(wchar_t)) : NULL;
    if (!name) return NULL;
    for (size_t i = 0; i + 1 < lead; i++) name[i] = (wchar_t)SERVICE[i];
    name[lead - 1] = L':';
    MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, account, -1, name + lead, size);
    return name;
}

static PondVaultStatus outcome(BOOL ok) {
    return ok ? VAULT_OK : GetLastError() == ERROR_NOT_FOUND ? VAULT_MISSING : VAULT_FAILED;
}

bool pond_vault_available(void) { return !disabled(); }
PondVaultWait *pond_vault_wait(void) { return NULL; }
void pond_vault_cancel(PondVaultWait *wait) { (void)wait; }
void pond_vault_done(PondVaultWait *wait) { (void)wait; }

PondVaultStatus pond_vault_read(const char *account, char **value, PondVaultWait *wait) {
    (void)wait;
    *value = NULL;
    wchar_t *name = disabled() ? NULL : target(account);
    if (!name) return VAULT_FAILED;
    PCREDENTIALW found = NULL;
    PondVaultStatus status = outcome(CredReadW(name, CRED_TYPE_GENERIC, 0, &found));
    free(name);
    if (status == VAULT_OK) {
        *value = calloc(1, found->CredentialBlobSize + 1);
        if (*value) memcpy(*value, found->CredentialBlob, found->CredentialBlobSize);
        else status = VAULT_FAILED;
        SecureZeroMemory(found->CredentialBlob, found->CredentialBlobSize);
        CredFree(found);
    }
    return status;
}

PondVaultStatus pond_vault_write(const char *account, const char *value, PondVaultWait *wait) {
    (void)wait;
    wchar_t *name = disabled() ? NULL : target(account);
    if (!name) return VAULT_FAILED;
    wchar_t user[] = L"PondPilot";
    CREDENTIALW entry = { .Type = CRED_TYPE_GENERIC, .TargetName = name, .CredentialBlobSize = (DWORD)strlen(value),
        .CredentialBlob = (LPBYTE)(uintptr_t)value, .Persist = CRED_PERSIST_LOCAL_MACHINE, .UserName = user };
    PondVaultStatus status = outcome(CredWriteW(&entry, 0));
    free(name);
    return status;
}

PondVaultStatus pond_vault_remove(const char *account, PondVaultWait *wait) {
    (void)wait;
    wchar_t *name = disabled() ? NULL : target(account);
    if (!name) return VAULT_FAILED;
    PondVaultStatus status = outcome(CredDeleteW(name, CRED_TYPE_GENERIC, 0));
    free(name);
    return status;
}

#else
#include <dlfcn.h>
#include <pthread.h>

// Not every desktop has libsecret, so the app must also start without it. These
// declarations follow its stable interface.
typedef struct {
    const char *name;
    int flags;
    struct { const char *name; int type; } attributes[32];
    int reserved;
    void *reserved1, *reserved2, *reserved3, *reserved4, *reserved5, *reserved6, *reserved7;
} Schema;

static const Schema schema = { .name = "io.pondpilot.PondPilot", .attributes = { { "account", 0 } } };

static struct {
    int (*store)(const Schema *, void *, const char *, const char *, const char *, void *, void **);
    char *(*lookup)(const Schema *, void *, void *, void **);
    int (*clear)(const Schema *, void *, void *, void **);
    void (*release)(char *);
    void *(*table)(void *, void *);
    int (*insert)(void *, void *, void *);
    void (*drop_table)(void *);
    void (*drop_error)(void *);
    void *(*cancellable)(void);
    void (*cancel)(void *);
    void (*drop_object)(void *);
    void *hash, *equal;
} lib;
static bool ready;

static void load(void) {
    void *handle = dlopen("libsecret-1.so.0", RTLD_NOW | RTLD_LOCAL);
    if (!handle) return;
    const struct { void **slot; const char *name; } symbols[] = {
        { (void **)&lib.store, "secret_password_storev_sync" }, { (void **)&lib.lookup, "secret_password_lookupv_sync" },
        { (void **)&lib.clear, "secret_password_clearv_sync" }, { (void **)&lib.release, "secret_password_free" },
        { (void **)&lib.table, "g_hash_table_new" }, { (void **)&lib.insert, "g_hash_table_insert" },
        { (void **)&lib.drop_table, "g_hash_table_unref" }, { (void **)&lib.drop_error, "g_error_free" },
        { (void **)&lib.cancellable, "g_cancellable_new" }, { (void **)&lib.cancel, "g_cancellable_cancel" },
        { (void **)&lib.drop_object, "g_object_unref" }, { &lib.hash, "g_str_hash" }, { &lib.equal, "g_str_equal" },
    };
    for (size_t i = 0; i < sizeof(symbols) / sizeof(*symbols); i++)
        if (!(*symbols[i].slot = dlsym(handle, symbols[i].name))) return;
    ready = true;
}

bool pond_vault_available(void) {
    static pthread_once_t once = PTHREAD_ONCE_INIT;
    if (disabled()) return false;
    pthread_once(&once, load);
    return ready;
}

PondVaultWait *pond_vault_wait(void) { return pond_vault_available() ? lib.cancellable() : NULL; }
void pond_vault_cancel(PondVaultWait *wait) { if (wait) lib.cancel(wait); }
void pond_vault_done(PondVaultWait *wait) { if (wait) lib.drop_object(wait); }

static void *attributes(const char *account) {
    void *table = pond_vault_available() ? lib.table(lib.hash, lib.equal) : NULL;
    if (table) lib.insert(table, (void *)(uintptr_t)"account", (void *)(uintptr_t)account);
    return table;
}

static bool failed(void *error) {
    if (error) lib.drop_error(error);
    return error != NULL;
}

PondVaultStatus pond_vault_read(const char *account, char **value, PondVaultWait *wait) {
    *value = NULL;
    void *table = attributes(account), *error = NULL;
    if (!table) return VAULT_FAILED;
    char *found = lib.lookup(&schema, table, wait, &error);
    lib.drop_table(table);
    if (found) {
        *value = strdup(found);
        lib.release(found);
    }
    return failed(error) ? VAULT_FAILED : !found ? VAULT_MISSING : *value ? VAULT_OK : VAULT_FAILED;
}

PondVaultStatus pond_vault_write(const char *account, const char *value, PondVaultWait *wait) {
    void *table = attributes(account), *error = NULL;
    if (!table) return VAULT_FAILED;
    char label[512];
    snprintf(label, sizeof(label), SERVICE " %s", account);
    int stored = lib.store(&schema, table, "default", label, value, wait, &error);
    lib.drop_table(table);
    return failed(error) || !stored ? VAULT_FAILED : VAULT_OK;
}

PondVaultStatus pond_vault_remove(const char *account, PondVaultWait *wait) {
    void *table = attributes(account), *error = NULL;
    if (!table) return VAULT_FAILED;
    int removed = lib.clear(&schema, table, wait, &error);
    lib.drop_table(table);
    return failed(error) ? VAULT_FAILED : removed ? VAULT_OK : VAULT_MISSING;
}
#endif

#ifdef _WIN32
static DWORD WINAPI forget(void *account) {
#else
#include <pthread.h>
static void *forget(void *account) {
#endif
    pond_vault_remove(account, NULL);
    free(account);
    return 0;
}

void pond_vault_forget(const char *account) {
    char *copy = disabled() ? NULL : strdup(account);
    if (!copy) return;
#ifdef _WIN32
    HANDLE thread = CreateThread(NULL, 0, forget, copy, 0, NULL);
    if (thread) CloseHandle(thread);
    else free(copy);
#else
    pthread_t thread;
    if (pthread_create(&thread, NULL, forget, copy)) free(copy);
    else pthread_detach(thread);
#endif
}
