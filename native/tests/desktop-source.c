// GTK is a separate drag source, with a real compositor grab and data transfer.
// Offering more than three targets forces XdndTypeList on X11.
#include <gtk/gtk.h>
#include <stdio.h>

static void send_uris(GtkWidget *widget, GdkDragContext *context, GtkSelectionData *data,
                      guint info, guint time, gpointer payload) {
    (void)widget; (void)context; (void)time;
    g_assert_true(info == 1 || info == 2);
    const char *text = ((const char *const *)payload)[info - 1];
    gtk_selection_data_set(data, gtk_selection_data_get_target(data), 8, (const guchar *)text, strlen(text));
    puts("sent");
}

static void done(GtkWidget *widget, GdkDragContext *context, gpointer data) {
    (void)data;
    static unsigned count;
    g_assert_cmpint(gdk_drag_context_get_selected_action(context), ==, GDK_ACTION_COPY);
    // A second, ordinary single-file drag exercises the XdndEnter inline
    // MIME list, direct selection transfer, and reuse of the same window.
    if (!count) {
        GtkTargetEntry single = {"text/uri-list", 0, 2};
        GtkTargetList *list = gtk_target_list_new(&single, 1);
        gtk_drag_source_set_target_list(widget, list);
        gtk_target_list_unref(list);
    }
    printf("done %u\n", ++count);
}

int main(int argc, char **argv) {
    setvbuf(stdout, NULL, _IOLBF, 0);
    gtk_init(&argc, &argv);
    GtkWidget *window = gtk_window_new(GTK_WINDOW_TOPLEVEL);
    gtk_window_set_title(GTK_WINDOW(window), "PondDragSource");
    gtk_window_set_default_size(GTK_WINDOW(window), 260, 220);
    GtkWidget *box = gtk_event_box_new();
    gtk_container_add(GTK_CONTAINER(window), box);
    GtkTargetEntry targets[] = {{"text/plain", 0, 0}, {"UTF8_STRING", 0, 0},
        {"text/html", 0, 0}, {"text/uri-list", 0, 1}};
    if (g_getenv("DISPLAY")) {
        GtkClipboard *clipboard = gtk_widget_get_clipboard(box, GDK_SELECTION_CLIPBOARD);
        gtk_clipboard_set_text(clipboard, "Clipboard 🦆", -1);
    }
    gtk_drag_source_set(box, GDK_BUTTON1_MASK, targets, G_N_ELEMENTS(targets), GDK_ACTION_COPY);
    gchar *folder = g_filename_to_uri(argv[1], NULL, NULL);
    g_autofree gchar *file = g_filename_to_uri(argv[2], NULL, NULL);
    // Force a transfer larger than a pipe buffer without expanding the queue.
    g_autofree gchar *comment = g_strnfill(512 * 1024, 'x');
    gchar *uris = g_strdup_printf("#%s\r\n%s\r\n%s\r\n", comment, folder, file);
    g_free(folder);
    const char *payloads[] = {uris, file};
    g_signal_connect(box, "drag-data-get", G_CALLBACK(send_uris), payloads);
    g_signal_connect(box, "drag-end", G_CALLBACK(done), NULL);
    gtk_widget_show_all(window);
    puts("ready");
    gtk_main();
    g_free(uris);
}
