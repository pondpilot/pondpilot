#pragma once
#include "ui_linux.h"

bool pond_access_available(void);
UiLinuxA11y *pond_access_create(uint64_t host, const char *title);
void pond_access_title(UiLinuxA11y *a, const char *title);
void pond_access_active(UiLinuxA11y *a, bool active);
void pond_access_cursor(UiLinuxA11y *a, UiImeCursor cursor);
void pond_access_geometry(UiLinuxA11y *a, float x, float y, float width, float height, float scale);
