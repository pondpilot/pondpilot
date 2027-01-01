#pragma once
#include <stdbool.h>
#include <stdint.h>
#include <windows.h>
#include <shellapi.h>

void pond_win_receive_drop(HDROP drop);
void pond_win_discard_drops(void);
int64_t pond_desktop_drop(uint8_t *dst, uint64_t len);
int64_t pond_desktop_theme(void);
void pond_desktop_show(uint64_t host, const char *token);
void pond_desktop_let_show(uint32_t pid);
int64_t pond_desktop_dialog(const char *kind, const char *name, uint8_t *dst, uint64_t len);
bool pond_desktop_copy_png(const uint8_t *png, uint64_t length);
bool pond_desktop_copy_html(const uint8_t *html, uint64_t length, const uint8_t *plain, uint64_t plain_len);
