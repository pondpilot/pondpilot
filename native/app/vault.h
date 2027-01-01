#pragma once

#include <stdbool.h>

// Passwords of saved connections, in the store that the system protects: the
// Keychain, the Secret Service or the Credential Manager. Every call can wait
// for the user to unlock it, so never call these on the UI thread.
typedef enum { VAULT_OK, VAULT_MISSING, VAULT_FAILED } PondVaultStatus;

// The account names the exact server and user. A connection that was edited to
// point elsewhere has another account, and so never receives the password.
typedef struct PondVaultWait PondVaultWait;
PondVaultWait *pond_vault_wait(void);
void pond_vault_cancel(PondVaultWait *wait); // from any thread
void pond_vault_done(PondVaultWait *wait);

// Release the value with pond_vault_free, which also clears it.
PondVaultStatus pond_vault_read(const char *account, char **value, PondVaultWait *wait);
PondVaultStatus pond_vault_write(const char *account, const char *value, PondVaultWait *wait);
PondVaultStatus pond_vault_remove(const char *account, PondVaultWait *wait);
void pond_vault_free(char *value);

// For the UI. The first says whether this system has such a store. The second
// returns at once and removes the password in the background.
bool pond_vault_available(void);
void pond_vault_forget(const char *account);
