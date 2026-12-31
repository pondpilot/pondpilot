#include "desktop.h"
#include <assert.h>
#include <limits.h>
#include <stdio.h>
#include <string.h>

static void append(PondDrop *drop, const char *text) {
    assert(pond_drop_append(drop, text, strlen(text)));
}

static void expect(const char *expected) {
    int64_t len = (int64_t)strlen(expected);
    char dst[PATH_MAX] = "unchanged";
    assert(pond_desktop_drop(NULL, 0) == len);
    assert(pond_desktop_drop(dst, len - 1) == len);
    assert(!strcmp(dst, "unchanged"));
    assert(pond_desktop_drop(dst, len) == len);
    assert(!memcmp(dst, expected, len));
}

int main(void) {
    PondDrop a = {0}, b = {0};
    append(&a, "# Comment\r\n\nfile:///a%20folder/%23%3F%2B%25%27%F0%9F");
    append(&a, "%A6%86.csv\r\nfile://LOCALHOST/directory/\nfile:/a+b");
    assert(pond_drop_accept(&a));
    pond_drop_clear(&a);
    expect("/a folder/#?+%'🦆.csv");
    expect("/directory/");
    expect("/a+b");
    assert(!pond_desktop_drop(NULL, 0));

    append(&a, "file://example.org/path\nfile:relative\nhttps://invalid/abc\n"
               "file:///bad%00tail\nfile:///bad%GG\nfile:///bad%2fslash\nfile:///bad%ff\n"
               "file:///bad#frag\nfile:///bad?query\n/absolute\nrelative\n# file:///comment\n");
    assert(!pond_drop_accept(&a));
    pond_drop_clear(&a);
    assert(pond_drop_append(&a, "file:///ok\0file:///bad", 22));
    assert(!pond_drop_accept(&a));
    pond_drop_clear(&a);
    assert(!pond_desktop_drop(NULL, 0));

    append(&a, "file:///one\nfile://remote/no\nfile:///two");
    append(&b, "file:///three");
    assert(pond_drop_accept(&a) && pond_drop_accept(&b));
    pond_drop_forget(&a);
    expect("/three");
    assert(!pond_desktop_drop(NULL, 0));
    pond_drop_clear(&a);
    pond_drop_clear(&b);

    char path[PATH_MAX + 1];
    memset(path, 'p', sizeof(path));
    path[0] = '/';
    path[PATH_MAX] = 0;
    append(&a, "file://");
    append(&a, path);
    assert(!pond_drop_accept(&a));
    pond_drop_clear(&a);
    path[PATH_MAX - 1] = 0;
    append(&a, "file://");
    append(&a, path);
    assert(pond_drop_accept(&a));
    pond_drop_clear(&a);
    expect(path);

    append(&b, "file:///first");
    assert(pond_drop_accept(&b));
    for (int i = 0; i < 1024; i++) append(&a, "file:///x\n");
    assert(!pond_drop_accept(&a));
    expect("/first");
    assert(!pond_desktop_drop(NULL, 0));
    pond_drop_clear(&b);
    pond_drop_clear(&a);

    for (int i = 0; i <= 1024; i++) append(&a, "file:///x\n");
    assert(!pond_drop_accept(&a) && !pond_desktop_drop(NULL, 0));
    pond_drop_clear(&a);
    char page[4096] = {0};
    for (size_t i = 0; i < POND_DROP_MAX_BYTES; i += sizeof(page))
        assert(pond_drop_append(&a, page, sizeof(page)));
    assert(!pond_drop_append(&a, "!", 1));
    pond_drop_clear(&a);
    puts("URI parsing, bounds, cleanup and size negotiation passed");
}
