// Offer only files. Wine's Xdnd bridge reads every advertised format and
// converts the URI list to the HDROP delivered to the native Windows host.
#include <gtk/gtk.h>
#include <stdio.h>

static void send_file(GtkWidget *widget, GdkDragContext *context, GtkSelectionData *data,
                      guint info, guint time, gpointer payload) {
    (void)widget; (void)context; (void)info; (void)time;
    gchar *uris[] = {payload, NULL};
    g_assert_true(gtk_selection_data_set_uris(data, uris));
    puts("sent");
}

int main(int argc, char **argv) {
    gtk_init(&argc, &argv);
    if (argc != 2) return 2;
    setvbuf(stdout, NULL, _IOLBF, 0);
    g_autofree gchar *uri = g_filename_to_uri(argv[1], NULL, NULL);
    if (!uri) return 1;
    GtkWidget *window = gtk_window_new(GTK_WINDOW_TOPLEVEL);
    gtk_window_set_title(GTK_WINDOW(window), "PondDragSource");
    gtk_window_set_default_size(GTK_WINDOW(window), 260, 220);
    GtkWidget *box = gtk_event_box_new();
    gtk_container_add(GTK_CONTAINER(window), box);
    GtkTargetEntry target = {"text/uri-list", 0, 1};
    gtk_drag_source_set(box, GDK_BUTTON1_MASK, &target, 1, GDK_ACTION_COPY);
    g_signal_connect(box, "drag-data-get", G_CALLBACK(send_file), uri);
    gtk_widget_show_all(window);
    gtk_main();
    return 0;
}
