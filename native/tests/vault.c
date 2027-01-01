// Run through tests/vault.sh, which provides a password store of its own.
#define _DEFAULT_SOURCE
#include "../app/vault.h"
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static void reads(const char *account, const char *expected) {
    char *value;
    PondVaultWait *wait = pond_vault_wait();
    PondVaultStatus status = pond_vault_read(account, &value, wait);
    pond_vault_done(wait);
    if (expected ? status != VAULT_OK || strcmp(value, expected) : status != VAULT_MISSING || value) {
        fprintf(stderr, "%s: status %d\n", account, status);
        abort();
    }
    pond_vault_free(value);
}

int main(void) {
    const char *first = "postgres://reader@db.example.com:5432/sales?ssl=verify";
    const char *other = "postgres://reader@db.example.net:5432/sales?ssl=verify";
    const char *password = "pa'ss w\\ord;\"ü\nsecond\nthird";
    assert(pond_vault_available());
    reads(first, NULL);
    assert(pond_vault_remove(first, NULL) == VAULT_MISSING);
    assert(pond_vault_write(first, "old", NULL) == VAULT_OK);
    assert(pond_vault_write(first, password, NULL) == VAULT_OK);
    reads(first, password);
    // Another server never receives it.
    reads(other, NULL);
    assert(pond_vault_write(other, "two", NULL) == VAULT_OK);
    assert(pond_vault_remove(first, NULL) == VAULT_OK);
    reads(first, NULL);
    reads(other, "two");
    pond_vault_forget(other);
    char *value = NULL;
    for (int i = 0; i < 200 && pond_vault_read(other, &value, NULL) != VAULT_MISSING; i++) {
        pond_vault_free(value);
        usleep(10000);
    }
    reads(other, NULL);
#if defined(__linux__)
    PondVaultWait *wait = pond_vault_wait();
    pond_vault_cancel(wait);
    assert(pond_vault_read(first, &value, wait) == VAULT_FAILED && !value);
    pond_vault_done(wait);
#endif
    setenv("POND_VAULT", "off", 1);
    assert(!pond_vault_available() && pond_vault_write(first, "x", NULL) == VAULT_FAILED);
    puts("Passwords are stored, replaced, kept apart by server and removed");
}
