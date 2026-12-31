// Inspect the window from a second process, over the desktop AT-SPI protocol.
#include <atspi/atspi.h>
#include <stdio.h>

static AtspiAccessible *child(AtspiAccessible *parent, int i, AtspiRole role, const char *name) {
    AtspiAccessible *obj = atspi_accessible_get_child_at_index(parent, i, NULL);
    g_assert_nonnull(obj);
    g_autofree char *label = atspi_accessible_get_name(obj, NULL);
    g_assert_cmpstr(label, ==, name);
    g_assert_cmpint(atspi_accessible_get_role(obj, NULL), ==, role);
    return obj;
}

static gboolean has_state(AtspiAccessible *obj, AtspiStateType state) {
    AtspiStateSet *states = atspi_accessible_get_state_set(obj);
    gboolean result = atspi_state_set_contains(states, state);
    g_object_unref(states);
    return result;
}

static void event_received(AtspiEvent *ev, gpointer expected) {
    if (G_VALUE_HOLDS_STRING(&ev->any_data) && !g_strcmp0(g_value_get_string(&ev->any_data), *(const char **)expected))
        *(const char **)expected = NULL;
    g_boxed_free(ATSPI_TYPE_EVENT, ev);
}

static void wait_for_event(const char **expected) {
    for (int i = 0; i < 100 && *expected; i++) {
        while (g_main_context_iteration(NULL, FALSE)) {}
        g_usleep(20000);
    }
    g_assert_null(*expected);
}

int main(void) {
    g_assert_nonnull(g_getenv("AT_SPI_BUS_ADDRESS"));
    g_assert_cmpint(atspi_init(), ==, 0);
    AtspiAccessible *desktop = atspi_get_desktop(0);
    for (int i = 0; i < 100 && !atspi_accessible_get_child_count(desktop, NULL); i++) {
        g_main_context_iteration(NULL, FALSE);
        g_usleep(30000);
    }
    AtspiAccessible *app = child(desktop, 0, ATSPI_ROLE_APPLICATION, "PondPilot");
    AtspiAccessible *frame = child(app, 0, ATSPI_ROLE_FRAME, "PondDropTarget");
    AtspiAccessible *panel = child(frame, 0, ATSPI_ROLE_PANEL, "Query");
    AtspiAccessible *button = child(panel, 0, ATSPI_ROLE_PUSH_BUTTON, "Run");
    AtspiAccessible *entry = child(panel, 1, ATSPI_ROLE_ENTRY, "SQL");
    AtspiAccessible *option = child(panel, 2, ATSPI_ROLE_CHECK_BOX, "Source");
    g_assert_true(has_state(option, ATSPI_STATE_CHECKABLE));
    g_assert_true(has_state(option, ATSPI_STATE_INDETERMINATE));
    g_assert_false(has_state(option, ATSPI_STATE_CHECKED));
    g_object_unref(option);
    AtspiAccessible *notes = child(panel, 3, ATSPI_ROLE_ENTRY, "Notes");
    g_assert_true(has_state(notes, ATSPI_STATE_MULTI_LINE));
    g_assert_true(has_state(notes, ATSPI_STATE_SELECTABLE_TEXT));
    g_assert_false(has_state(notes, ATSPI_STATE_SINGLE_LINE));
    g_object_unref(notes);
    AtspiAccessible *rename = child(panel, 4, ATSPI_ROLE_PUSH_BUTTON, "Rename");
    AtspiAccessible *close = child(panel, 5, ATSPI_ROLE_PUSH_BUTTON, "Close tab");
    g_autofree char *desc = atspi_accessible_get_description(close, NULL);
    g_assert_true(!desc || !*desc);
    g_object_unref(rename);
    g_object_unref(close);
    GHashTable *attributes = atspi_accessible_get_attributes(button, NULL);
    g_assert_nonnull(attributes);
    g_assert_cmpstr(g_hash_table_lookup(attributes, "posinset"), ==, "2");
    g_assert_cmpstr(g_hash_table_lookup(attributes, "setsize"), ==, "4");
    g_hash_table_unref(attributes);
    g_assert_null(atspi_accessible_get_action_iface(panel));
    g_assert_true(has_state(entry, ATSPI_STATE_FOCUSED));
    g_assert_true(has_state(entry, ATSPI_STATE_EDITABLE));

    AtspiText *text = atspi_accessible_get_text_iface(entry);
    g_assert_nonnull(text);
    g_autofree char *contents = atspi_text_get_text(text, 0, -1, NULL);
    g_assert_cmpstr(contents, ==, "A🦆B\nSELECT id");
    g_assert_cmpint(atspi_text_get_character_count(text, NULL), ==, 13);
    AtspiTextRange *word = atspi_text_get_string_at_offset(text, 6, ATSPI_TEXT_GRANULARITY_WORD, NULL);
    g_assert_nonnull(word);
    g_assert_cmpstr(word->content, ==, "SELECT ");
    g_assert_cmpint(word->start_offset, ==, 4);
    g_assert_cmpint(word->end_offset, ==, 11);
    g_boxed_free(ATSPI_TYPE_TEXT_RANGE, word);
    AtspiTextRange *line = atspi_text_get_string_at_offset(text, 6, ATSPI_TEXT_GRANULARITY_LINE, NULL);
    g_assert_nonnull(line);
    g_assert_cmpstr(line->content, ==, "SELECT id");
    g_boxed_free(ATSPI_TYPE_TEXT_RANGE, line);
    line = atspi_text_get_string_at_offset(text, 3, ATSPI_TEXT_GRANULARITY_LINE, NULL);
    g_assert_nonnull(line);
    g_assert_cmpstr(line->content, ==, "A🦆B\n");
    g_assert_cmpint(line->start_offset, ==, 0);
    g_assert_cmpint(line->end_offset, ==, 4);
    g_boxed_free(ATSPI_TYPE_TEXT_RANGE, line);
    AtspiTextRange *emoji = atspi_text_get_string_at_offset(text, 1, ATSPI_TEXT_GRANULARITY_CHAR, NULL);
    g_assert_nonnull(emoji);
    g_assert_cmpstr(emoji->content, ==, "🦆");
    g_assert_cmpint(emoji->end_offset, ==, 2);
    g_boxed_free(ATSPI_TYPE_TEXT_RANGE, emoji);
    g_assert_cmpint(atspi_text_get_caret_offset(text, NULL), ==, 1);
    g_assert_cmpint(atspi_text_get_n_selections(text, NULL), ==, 1);
    AtspiRange *range = atspi_text_get_selection(text, 0, NULL);
    g_assert_nonnull(range);
    g_assert_cmpint(range->start_offset, ==, 1);
    g_assert_cmpint(range->end_offset, ==, 2);
    g_boxed_free(ATSPI_TYPE_RANGE, range);

    AtspiComponent *component = atspi_accessible_get_component_iface(button);
    AtspiRect *rect = atspi_component_get_extents(component, ATSPI_COORD_TYPE_WINDOW, NULL);
    g_assert_nonnull(rect);
    g_assert_cmpint(rect->x, ==, 35);
    g_assert_cmpint(rect->y, ==, 40);
    g_assert_cmpint(rect->width, ==, 100);
    g_assert_cmpint(rect->height, ==, 45);
    g_boxed_free(ATSPI_TYPE_RECT, rect);
    AtspiComponent *group = atspi_accessible_get_component_iface(panel);
    AtspiAccessible *hit = atspi_component_get_accessible_at_point(group, 41, 45, ATSPI_COORD_TYPE_WINDOW, NULL);
    g_assert_true(hit == button);
    g_object_unref(hit);
    g_object_unref(group);
    const char *expected = "123";
    AtspiEventListener *listener = atspi_event_listener_new(event_received, &expected, NULL);
    g_assert_true(atspi_event_listener_register(listener, "object:text-changed:insert", NULL));
    g_assert_true(atspi_component_grab_focus(component, NULL));
    wait_for_event(&expected);
    g_autofree char *inserted = atspi_text_get_text(text, 11, -1, NULL);
    g_assert_cmpstr(inserted, ==, "123");
    g_assert_cmpint(atspi_text_get_caret_offset(text, NULL), ==, 1);
    g_assert_cmpint(atspi_text_get_n_selections(text, NULL), ==, 1);
    range = atspi_text_get_selection(text, 0, NULL);
    g_assert_nonnull(range);
    g_assert_cmpint(range->start_offset, ==, 1);
    g_assert_cmpint(range->end_offset, ==, 2);
    g_boxed_free(ATSPI_TYPE_RANGE, range);
    atspi_event_listener_deregister(listener, "object:text-changed:insert", NULL);

    expected = "Complete";
    g_assert_true(atspi_event_listener_register(listener, "object:announcement", NULL));
    AtspiAction *action = atspi_accessible_get_action_iface(button);
    g_assert_nonnull(action);
    g_assert_cmpint(atspi_action_get_n_actions(action, NULL), ==, 1);
    g_autofree char *name = atspi_action_get_action_name(action, 0, NULL);
    g_assert_cmpstr(name, ==, "press");
    g_assert_true(atspi_action_do_action(action, 0, NULL));
    wait_for_event(&expected);
    atspi_accessible_clear_cache(panel);
    atspi_accessible_clear_cache(button);
    g_assert_cmpint(atspi_accessible_get_child_count(panel, NULL), ==, 1);
    g_autofree char *changed = atspi_accessible_get_name(button, NULL);
    g_assert_cmpstr(changed, ==, "Complete");
    g_assert_false(has_state(button, ATSPI_STATE_ENABLED));
    // libatspi reports call delivery. The host log must contain only one press.
    (void)atspi_action_do_action(action, 0, NULL);

    atspi_event_listener_deregister(listener, "object:announcement", NULL);
    g_object_unref(listener);
    g_object_unref(action);
    g_object_unref(component);
    g_object_unref(text);
    g_object_unref(entry);
    g_object_unref(button);
    g_object_unref(panel);
    g_object_unref(frame);
    g_object_unref(app);
    g_object_unref(desktop);
    atspi_exit();
    puts("AT-SPI hierarchy, text, geometry, actions, updates and announcement passed");
}
