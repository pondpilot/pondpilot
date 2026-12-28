// Independent GTK client. Use the system selection, never a local paste.
#include <gtk/gtk.h>
#include <stdio.h>
#include <string.h>

static void provide(GtkClipboard *board, GtkSelectionData *data, guint delay_ms, gpointer text) {
    (void)board;
    if (delay_ms) g_usleep(delay_ms * 1000);
    gtk_selection_data_set(data, gtk_selection_data_get_target(data), 8, text, (int)strlen(text));
    puts("sending");
}

static void check_contents(GtkClipboard *board, const char *mime, const char *expected, size_t len) {
    GtkSelectionData *data = gtk_clipboard_wait_for_contents(board, gdk_atom_intern(mime, FALSE));
    g_assert_nonnull(data);
    g_assert_cmpint(gtk_selection_data_get_length(data), ==, (int)len);
    g_assert_true(memcmp(gtk_selection_data_get_data(data), expected, len) == 0);
    gtk_selection_data_free(data);
}

int main(int argc, char **argv) {
    setvbuf(stdout, NULL, _IOLBF, 0);
    gtk_init(&argc, &argv);
    g_assert_cmpint(argc, ==, 2);
    g_autofree char *text = NULL;
    size_t len;
    g_assert_true(g_file_get_contents("clip.txt", &text, &len, NULL));
    if (g_getenv("WAYLAND_DISPLAY")) {
        GtkWidget *window = gtk_window_new(GTK_WINDOW_TOPLEVEL);
        gtk_window_set_title(GTK_WINDOW(window), "PondClipGTK");
        gtk_widget_show_all(window);
        while (!gtk_window_has_toplevel_focus(GTK_WINDOW(window))) gtk_main_iteration();
    }
    GtkClipboard *clipboard = gtk_clipboard_get(GDK_SELECTION_CLIPBOARD);
    GtkTargetEntry targets[] = {{"UTF8_STRING", 0, 0}, {"text/plain;charset=utf-8", 0, 0}};
    if (!strcmp(argv[1], "read") || !strcmp(argv[1], "read-rich") || !strcmp(argv[1], "read-plain")) {
        check_contents(clipboard, "UTF8_STRING", text, len);
        if (strcmp(argv[1], "read")) {
            gboolean rich = !strcmp(argv[1], "read-rich");
            GdkAtom mime = gdk_atom_intern_static_string("text/html");
            g_assert_cmpint(gtk_clipboard_wait_is_target_available(clipboard, mime), ==, rich);
            if (rich) {
                g_autofree char *html = NULL;
                size_t size;
                g_assert_true(g_file_get_contents("clip.html", &html, &size, NULL));
                check_contents(clipboard, "text/html", html, size);
                check_contents(clipboard, "text/plain;charset=utf-8", text, len);
            }
        }
        printf("matched %zu\n", len);
    } else {
        guint delay_ms = 0;
        if (!strcmp(argv[1], "delayed")) delay_ms = 180;
        else if (!strcmp(argv[1], "stalled")) delay_ms = 900;
        else g_assert_cmpstr(argv[1], ==, "write");
        for (size_t i = 0; i < G_N_ELEMENTS(targets); ++i) targets[i].info = delay_ms;
        g_assert_true(gtk_clipboard_set_with_data(clipboard, targets, G_N_ELEMENTS(targets), provide, NULL, text));
        gdk_display_sync(gdk_display_get_default());
        puts("ready");
        gtk_main();
    }
}
