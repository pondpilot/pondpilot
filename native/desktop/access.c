// Blood emits incremental semantic updates. Keep stable accessible objects
// for live ids and let the system ATK bridge own AT-SPI registration, object
// paths, D-Bus marshalling, client subscriptions and the accessible cache.
#include "access.h"
#include "desktop.h"
#include <atk/atk.h>
#include <atk-bridge.h>
#include <math.h>
#include <pango/pango-break.h>
#include <string.h>

typedef struct {
    AtkObject object;
    GPtrArray *children; // borrowed, the window's id map owns the nodes
    AtkStateSet *states;
    UiA11yNode node;
    uint64_t host;
    float scale;
    char *text;
    int length, anchor, caret; // Unicode characters, as required by AtkText
} PondNode;

struct UiLinuxA11y {
    GHashTable *nodes;
    PondNode *frame;
    PondNode *focus;
    UiImeCursor cursor;
    guint pending_cursor;
    bool active;
};

static PondNode *root;
static bool bridge_failed;
static void component_init(AtkComponentIface *iface);
static void action_init(AtkActionIface *iface);
static void text_init(AtkTextIface *iface);

typedef AtkObjectClass PondNodeClass;
G_DEFINE_TYPE_WITH_CODE(PondNode, pond_node, ATK_TYPE_OBJECT,
                        G_IMPLEMENT_INTERFACE(ATK_TYPE_COMPONENT, component_init))

// Expose the relevant interfaces only. A container with no action should
// never be advertised to a screen reader as a clickable control.
typedef PondNode PondButton;
typedef PondNodeClass PondButtonClass;
G_DEFINE_TYPE_WITH_CODE(PondButton, pond_button, pond_node_get_type(),
                        G_IMPLEMENT_INTERFACE(ATK_TYPE_ACTION, action_init))
static void pond_button_init(PondButton *n) { (void)n; }
static void pond_button_class_init(PondButtonClass *c) { (void)c; }

typedef PondNode PondEntry;
typedef PondNodeClass PondEntryClass;
G_DEFINE_TYPE_WITH_CODE(PondEntry, pond_entry, pond_node_get_type(),
                        G_IMPLEMENT_INTERFACE(ATK_TYPE_TEXT, text_init))
static void pond_entry_init(PondEntry *n) { n->text = g_strdup(""); }
static void pond_entry_class_init(PondEntryClass *c) { (void)c; }

typedef PondNode PondFrame;
typedef PondNodeClass PondFrameClass;
G_DEFINE_TYPE_WITH_CODE(PondFrame, pond_frame, pond_node_get_type(),
                        G_IMPLEMENT_INTERFACE(ATK_TYPE_WINDOW, NULL))
static void pond_frame_init(PondFrame *n) { (void)n; }
static void pond_frame_class_init(PondFrameClass *c) { (void)c; }

static int child_count(AtkObject *obj) {
    return (int)((PondNode *)obj)->children->len;
}

static AtkObject *ref_child(AtkObject *obj, int index) {
    GPtrArray *children = ((PondNode *)obj)->children;
    if (index < 0 || (guint)index >= children->len) return NULL;
    return g_object_ref(children->pdata[index]);
}

static int index_in_parent(AtkObject *obj) {
    if (obj == ATK_OBJECT(root)) return -1;
    PondNode *parent = (PondNode *)atk_object_get_parent(obj);
    guint index;
    return parent && g_ptr_array_find(parent->children, obj, &index) ? (int)index : -1;
}

static AtkAttribute *attribute(const char *key, uint32_t value) {
    AtkAttribute *item = g_new(AtkAttribute, 1);
    item->name = g_strdup(key);
    item->value = g_strdup_printf("%u", value);
    return item;
}

static AtkAttributeSet *attributes(AtkObject *obj) {
    UiA11yNode node = ((PondNode *)obj)->node;
    AtkAttributeSet *attrs = NULL;
    if (node.pos_in_set) attrs = g_slist_prepend(attrs, attribute("posinset", node.pos_in_set));
    if (node.set_size) attrs = g_slist_prepend(attrs, attribute("setsize", node.set_size));
    return attrs;
}

static AtkStateSet *ref_states(AtkObject *obj) {
    return g_object_ref(((PondNode *)obj)->states);
}

static void pond_node_finalize(GObject *obj) {
    PondNode *n = (PondNode *)obj;
    g_free(n->text);
    g_ptr_array_unref(n->children);
    g_object_unref(n->states);
    G_OBJECT_CLASS(pond_node_parent_class)->finalize(obj);
}

static void pond_node_class_init(PondNodeClass *klass) {
    G_OBJECT_CLASS(klass)->finalize = pond_node_finalize;
    klass->get_n_children = child_count;
    klass->ref_child = ref_child;
    klass->get_index_in_parent = index_in_parent;
    klass->ref_state_set = ref_states;
    klass->get_attributes = attributes;
}

static void pond_node_init(PondNode *n) {
    n->children = g_ptr_array_new();
    n->states = atk_state_set_new();
    n->scale = 1;
    atk_state_set_add_state(n->states, ATK_STATE_VISIBLE);
    atk_state_set_add_state(n->states, ATK_STATE_SHOWING);
}

static void state(PondNode *n, AtkStateType type, bool on) {
    bool changed = on ? atk_state_set_add_state(n->states, type) : atk_state_set_remove_state(n->states, type);
    if (changed && atk_object_get_parent(ATK_OBJECT(n)))
        atk_object_notify_state_change(ATK_OBJECT(n), type, on);
}

static gboolean post(PondNode *n, uint32_t action) {
    uint64_t id = n->node.id;
    return n->host && id && atk_state_set_contains_state(n->states, ATK_STATE_ENABLED)
        && blood_ui_post_event(n->host, UI_EV_A11Y_ACTION, action, (int32_t)id, (int32_t)(id >> 32));
}

static gboolean grab_focus(AtkComponent *obj) {
    PondNode *n = (PondNode *)obj;
    return atk_state_set_contains_state(n->states, ATK_STATE_FOCUSABLE) && post(n, UI_A11Y_ACT_FOCUS);
}

static void extents(AtkComponent *component, int *x, int *y, int *w, int *h, AtkCoordType coords) {
    PondNode *n = (PondNode *)component;
    float left = 0, top = 0, scale = 1;
    for (PondNode *p = n; p && p != root; p = (PondNode *)atk_object_get_parent(ATK_OBJECT(p))) {
        if (ATK_IS_WINDOW(p)) {
            scale = p->scale;
            if (coords != ATK_XY_SCREEN) break;
        }
        if (p == n || coords != ATK_XY_PARENT) {
            left += p->node.x;
            top += p->node.y;
        }
    }
    if (x) *x = (int)lroundf(left * scale);
    if (y) *y = (int)lroundf(top * scale);
    if (w) *w = (int)lroundf(n->node.w * scale);
    if (h) *h = (int)lroundf(n->node.h * scale);
}

static AtkObject *child_at_point(AtkComponent *component, int x, int y, AtkCoordType coords) {
    PondNode *n = (PondNode *)component;
    if (coords == ATK_XY_PARENT) {
        int left, top;
        extents(component, &left, &top, NULL, NULL, coords);
        if (__builtin_sub_overflow(x, left, &x) || __builtin_sub_overflow(y, top, &y)) return NULL;
    }
    for (guint i = n->children->len; i > 0; i--) {
        AtkComponent *child = ATK_COMPONENT(n->children->pdata[i - 1]);
        if (atk_component_contains(child, x, y, coords)) return g_object_ref(ATK_OBJECT(child));
    }
    return NULL;
}

static void component_init(AtkComponentIface *iface) {
    iface->ref_accessible_at_point = child_at_point;
    iface->grab_focus = grab_focus;
    iface->get_extents = extents;
}

static int action_count(AtkAction *obj) { (void)obj; return 1; }
static const char *action_name(AtkAction *obj, int index) {
    (void)obj;
    return index == 0 ? "press" : NULL;
}
static gboolean press(AtkAction *obj, int index) {
    return index == 0 && post((PondNode *)obj, UI_A11Y_ACT_PRESS);
}
static void action_init(AtkActionIface *iface) {
    iface->get_n_actions = action_count;
    iface->get_name = iface->get_localized_name = action_name;
    iface->do_action = press;
}

static int text_count(AtkText *obj) { return ((PondNode *)obj)->length; }
static int caret(AtkText *obj) { return ((PondNode *)obj)->caret; }
static int selection_count(AtkText *obj) { return ((PondNode *)obj)->anchor != caret(obj); }
static char *text_range(AtkText *obj, int start, int end) {
    int count = text_count(obj);
    start = CLAMP(start, 0, count);
    end = end < 0 ? count : CLAMP(end, start, count);
    return g_utf8_substring(((PondNode *)obj)->text, start, end);
}
static gunichar character(AtkText *obj, int index) {
    if (index < 0 || index >= text_count(obj)) return 0;
    return g_utf8_get_char(g_utf8_offset_to_pointer(((PondNode *)obj)->text, index));
}
static char *selection(AtkText *obj, int index, int *start, int *end) {
    if (index || !selection_count(obj)) return NULL;
    PondNode *n = (PondNode *)obj;
    *start = MIN(n->anchor, n->caret);
    *end = MAX(n->anchor, n->caret);
    return text_range(obj, *start, *end);
}

// ATK expects each word, sentence or line to extend to the beginning of
// the next one. Use Unicode boundaries, including scripts without spaces.
static bool boundary(PangoLogAttr attr, AtkTextGranularity granularity) {
    switch (granularity) {
        case ATK_TEXT_GRANULARITY_CHAR: return attr.is_cursor_position;
        case ATK_TEXT_GRANULARITY_WORD: return attr.is_word_start;
        case ATK_TEXT_GRANULARITY_SENTENCE: return attr.is_sentence_start;
        case ATK_TEXT_GRANULARITY_LINE:
        case ATK_TEXT_GRANULARITY_PARAGRAPH: return attr.is_mandatory_break;
        default: return true;
    }
}

static char *string_at(AtkText *obj, int offset, AtkTextGranularity granularity, int *start, int *end) {
    const char *text = ((PondNode *)obj)->text;
    int count = text_count(obj);
    if (offset == -1) offset = caret(obj);
    *start = *end = CLAMP(offset, 0, count);
    if (offset < 0 || offset >= count) return g_strdup("");
    // Pango needs only the paragraph containing the position. Allocating an
    // attribute for every character of a large SQL script on each key is costly.
    const char *pos = g_utf8_offset_to_pointer(text, offset);
    const char *line = pos;
    while (line > text && line[-1] != '\n') line--;
    const char *nl = strchr(pos, '\n');
    const char *limit = nl ? nl + 1 : pos + strlen(pos);
    int first = offset - (int)g_utf8_strlen(line, pos - line);
    int last = offset + (int)g_utf8_strlen(pos, limit - pos);
    if (limit - line > G_MAXINT) return NULL;
    g_autofree PangoLogAttr *attrs = g_try_new(PangoLogAttr, last - first + 1);
    if (!attrs) return NULL;
    pango_get_log_attrs(line, (int)(limit - line), 0, pango_language_get_default(), attrs, last - first + 1);
    while (*start > first && !boundary(attrs[*start - first], granularity)) (*start)--;
    do { (*end)++; } while (*end < last && !boundary(attrs[*end - first], granularity));
    return g_utf8_substring(line, *start - first, *end - first);
}

static void text_init(AtkTextIface *iface) {
    iface->get_string_at_offset = string_at;
    iface->get_text = text_range;
    iface->get_character_at_offset = character;
    iface->get_character_count = text_count;
    iface->get_caret_offset = caret;
    iface->get_n_selections = selection_count;
    iface->get_selection = selection;
}

// Blood's field selection uses UTF-16 units. AT-SPI indexes Unicode characters.
static int char_offset(const char *text, uint32_t units) {
    int offset = 0;
    while (*text && units) {
        uint32_t width = g_utf8_get_char(text) > 0xffff ? 2 : 1;
        if (width > units) break;
        units -= width;
        text = g_utf8_next_char(text);
        offset++;
    }
    return offset;
}

static void set_caret(PondNode *n, int anchor, int at) {
    bool moved = n->caret != at;
    bool selected = (n->anchor != n->caret || anchor != at) && (moved || n->anchor != anchor);
    n->anchor = anchor;
    n->caret = at;
    if (moved) g_signal_emit_by_name(n, "text-caret-moved", at);
    if (selected) g_signal_emit_by_name(n, "text-selection-changed");
}

static void apply_cursor(UiLinuxA11y *a) {
    UiImeCursor cursor = a->cursor;
    PondNode *n = a->focus;
    if (!n || !n->text || !cursor.active) return;
    int start = char_offset(n->text, cursor.sel_start);
    int end = cursor.sel_start == cursor.sel_end ? start : char_offset(n->text, cursor.sel_end);
    if (cursor.pad & POND_IME_ANCHOR_AT_END) set_caret(n, end, start);
    else set_caret(n, start, end);
}

// Blood submits the incoming field's cursor before it submits the frame's
// focus and text deltas. A cursor-only move has no semantic delta, so commit
// it on the next GLib dispatch before servicing AT-SPI requests.
static gboolean commit_cursor(gpointer data) {
    UiLinuxA11y *a = data;
    a->pending_cursor = 0;
    apply_cursor(a);
    return G_SOURCE_REMOVE;
}

void pond_access_cursor(UiLinuxA11y *a, UiImeCursor cursor) {
    if (!a) return;
    a->cursor = cursor;
    if (!a->pending_cursor && cursor.active)
        a->pending_cursor = g_idle_add_full(G_PRIORITY_HIGH, commit_cursor, a, NULL);
}

static void set_text(PondNode *n, char *value) {
    char *old = n->text;
    if (!strcmp(old, value)) { g_free(value); return; }
    int length = (int)g_utf8_strlen(value, -1);
    if (atk_object_get_parent(ATK_OBJECT(n))) {
        // Report the edited span so a single keystroke doesn't reread a field.
        const char *a = old, *b = value;
        int at = 0;
        while (*a && *b && g_utf8_get_char(a) == g_utf8_get_char(b)) {
            a = g_utf8_next_char(a);
            b = g_utf8_next_char(b);
            at++;
        }
        const char *ae = a + strlen(a), *be = b + strlen(b);
        while (ae > a && be > b) {
            const char *ap = g_utf8_prev_char(ae), *bp = g_utf8_prev_char(be);
            if (g_utf8_get_char(ap) != g_utf8_get_char(bp)) break;
            ae = ap;
            be = bp;
        }
        if (a != ae) {
            g_autofree char *removed = g_strndup(a, ae - a);
            g_signal_emit_by_name(n, "text-remove", at, (int)g_utf8_strlen(removed, -1), removed);
        }
        n->text = value;
        n->length = length;
        if (b != be) {
            g_autofree char *inserted = g_strndup(b, be - b);
            g_signal_emit_by_name(n, "text-insert", at, (int)g_utf8_strlen(inserted, -1), inserted);
        }
    } else {
        n->text = value;
        n->length = length;
    }
    g_free(old);
    if (n->anchor > length || n->caret > length)
        set_caret(n, MIN(n->anchor, length), MIN(n->caret, length));
}

static void attach(PondNode *n, PondNode *parent) {
    AtkObject *obj = ATK_OBJECT(n);
    PondNode *old = (PondNode *)atk_object_get_parent(obj);
    if (old == parent) return;
    if (old) {
        int index = index_in_parent(obj);
        g_ptr_array_remove_index(old->children, (guint)index);
        g_signal_emit_by_name(old, "children-changed::remove", index, obj);
    }
    atk_object_set_parent(obj, parent ? ATK_OBJECT(parent) : NULL);
    if (parent) {
        guint index = parent->children->len;
        g_ptr_array_add(parent->children, obj);
        g_signal_emit_by_name(parent, "children-changed::add", index, obj);
    }
}

static AtkObject *get_root(void) { return ATK_OBJECT(root); }
static const char *toolkit(void) { return "Blood UI"; }
static const char *version(void) { return "0.0.23"; }

bool pond_access_available(void) {
    return !bridge_failed && g_strcmp0(g_getenv("NO_AT_BRIDGE"), "1") &&
           (g_getenv("AT_SPI_BUS_ADDRESS") || g_getenv("DBUS_SESSION_BUS_ADDRESS"));
}

static PondNode *create_node(GType type, AtkRole role, const char *name, uint64_t host) {
    PondNode *n = g_object_new(type, NULL);
    n->host = host;
    atk_object_initialize(ATK_OBJECT(n), NULL);
    atk_object_set_role(ATK_OBJECT(n), role);
    atk_object_set_name(ATK_OBJECT(n), name);
    return n;
}

UiLinuxA11y *pond_access_create(uint64_t host, const char *title) {
    if (!pond_access_available()) return NULL;
    if (!root) {
        AtkUtilClass *util = g_type_class_ref(ATK_TYPE_UTIL);
        util->get_root = get_root;
        util->get_toolkit_name = toolkit;
        util->get_toolkit_version = version;
        root = create_node(pond_node_get_type(), ATK_ROLE_APPLICATION, "PondPilot", 0);
        if (atk_bridge_adaptor_init(NULL, NULL) != 0) {
            bridge_failed = true;
            g_clear_object(&root);
            return NULL;
        }
    }
    UiLinuxA11y *a = g_new0(UiLinuxA11y, 1);
    a->frame = create_node(pond_frame_get_type(), ATK_ROLE_FRAME, title, host);
    a->nodes = g_hash_table_new_full(g_int64_hash, g_int64_equal, NULL, g_object_unref);
    attach(a->frame, root);
    return a;
}

void pond_access_title(UiLinuxA11y *a, const char *title) {
    if (a && g_strcmp0(atk_object_get_name(ATK_OBJECT(a->frame)), title))
        atk_object_set_name(ATK_OBJECT(a->frame), title);
}

void pond_access_active(UiLinuxA11y *a, bool active) {
    if (!a || a->active == active) return;
    a->active = active;
    state(a->frame, ATK_STATE_ACTIVE, active);
    g_signal_emit_by_name(a->frame, active ? "activate" : "deactivate");
    if (a->focus) state(a->focus, ATK_STATE_FOCUSED, active);
}

void pond_access_geometry(UiLinuxA11y *a, float x, float y, float width, float height, float scale) {
    if (!a) return;
    a->frame->node = (UiA11yNode){.x = x, .y = y, .w = width, .h = height};
    a->frame->scale = scale;
}

static void retire(UiLinuxA11y *a, PondNode *n) {
    if (a->focus == n) {
        state(n, ATK_STATE_FOCUSED, false);
        a->focus = NULL;
    }
    while (n->children->len) attach(n->children->pdata[n->children->len - 1], NULL);
    state(n, ATK_STATE_DEFUNCT, true);
    attach(n, NULL);
    n->host = 0;
}

void ui_linux_a11y_destroy(UiLinuxA11y *a) {
    if (!a) return;
    g_clear_handle_id(&a->pending_cursor, g_source_remove);
    pond_access_active(a, false);
    GHashTableIter it;
    gpointer value;
    g_hash_table_iter_init(&it, a->nodes);
    while (g_hash_table_iter_next(&it, NULL, &value)) retire(a, value);
    g_hash_table_unref(a->nodes);
    retire(a, a->frame);
    g_object_unref(a->frame);
    g_free(a);
}

static AtkRole role_for(uint8_t role) {
    static const AtkRole roles[] = {
        [UI_A11Y_ROLE_GROUP] = ATK_ROLE_PANEL, [UI_A11Y_ROLE_GRID] = ATK_ROLE_TABLE,
        [UI_A11Y_ROLE_SCROLL_VIEW] = ATK_ROLE_SCROLL_PANE, [UI_A11Y_ROLE_LIST] = ATK_ROLE_LIST,
        [UI_A11Y_ROLE_LIST_ITEM] = ATK_ROLE_LIST_ITEM, [UI_A11Y_ROLE_HEADING] = ATK_ROLE_HEADING,
        [UI_A11Y_ROLE_LABEL] = ATK_ROLE_LABEL, [UI_A11Y_ROLE_BUTTON] = ATK_ROLE_PUSH_BUTTON,
        [UI_A11Y_ROLE_TEXT_FIELD] = ATK_ROLE_ENTRY, [UI_A11Y_ROLE_SWITCH] = ATK_ROLE_CHECK_BOX,
        [UI_A11Y_ROLE_DIALOG] = ATK_ROLE_DIALOG, [UI_A11Y_ROLE_EMBED] = ATK_ROLE_EMBEDDED
    };
    return role < G_N_ELEMENTS(roles) ? roles[role] : ATK_ROLE_UNKNOWN;
}

static char *slice(const uint8_t *text, uint32_t at, uint32_t len) {
    return len ? g_utf8_make_valid((const char *)text + at, len) : g_strdup("");
}

// Composite actions have no label of their own. Icon buttons may have
// only a painted glyph. In both cases View.describe supplies the name.
static bool icon_label(const char *label) {
    for (const char *p = label; *p; p = g_utf8_next_char(p))
        if (g_unichar_isalnum(g_utf8_get_char(p))) return false;
    return true;
}

static void update_node(UiLinuxA11y *a, const UiA11yNode *item, const uint8_t *bytes) {
    PondNode *n = g_hash_table_lookup(a->nodes, &item->id);
    bool button = item->role == UI_A11Y_ROLE_BUTTON || item->role == UI_A11Y_ROLE_SWITCH;
    bool entry = item->role == UI_A11Y_ROLE_TEXT_FIELD;
    GType type = entry ? pond_entry_get_type() : button ? pond_button_get_type() : pond_node_get_type();
    g_autofree char *label = slice(bytes, item->label_at, item->label_len);
    g_autofree char *value = slice(bytes, item->value_at, item->value_len);
    const char *name = label;
    if (*value && !entry && item->role != UI_A11Y_ROLE_SWITCH && (!*label || (button && icon_label(label))))
        name = value;
    AtkRole role = role_for(item->role);
    if (!n || G_OBJECT_TYPE(n) != type) {
        PondNode *next = create_node(type, role, name, a->frame->host);
        if (n) {
            while (n->children->len) attach(n->children->pdata[0], next);
            retire(a, n);
        }
        n = next;
        n->node.id = item->id;
        g_hash_table_replace(a->nodes, &n->node.id, n);
    } else {
        if (role != atk_object_get_role(ATK_OBJECT(n))) atk_object_set_role(ATK_OBJECT(n), role);
        if (g_strcmp0(name, atk_object_get_name(ATK_OBJECT(n)))) atk_object_set_name(ATK_OBJECT(n), name);
    }
    n->node = *item;
    if (entry) {
        bool multiline = (item->flags & POND_A11Y_MULTILINE) || strchr(value, '\n');
        state(n, ATK_STATE_MULTI_LINE, multiline);
        state(n, ATK_STATE_SINGLE_LINE, !multiline);
        state(n, ATK_STATE_SELECTABLE_TEXT, true);
        set_text(n, g_steal_pointer(&value));
    } else {
        const char *description = strcmp(name, value) ? value : "";
        if (g_strcmp0(description, atk_object_get_description(ATK_OBJECT(n))))
            atk_object_set_description(ATK_OBJECT(n), description);
    }
    uint8_t flags = item->flags;
    bool enabled = !(flags & UI_A11Y_FLAG_DISABLED);
    state(n, ATK_STATE_ENABLED, enabled);
    state(n, ATK_STATE_SENSITIVE, enabled);
    state(n, ATK_STATE_FOCUSABLE, enabled && (button || entry || (flags & UI_A11Y_FLAG_SELECTABLE)));
    state(n, ATK_STATE_CHECKABLE, item->role == UI_A11Y_ROLE_SWITCH);
    state(n, ATK_STATE_CHECKED, flags & UI_A11Y_FLAG_CHECKED);
    state(n, ATK_STATE_INDETERMINATE, item->role == UI_A11Y_ROLE_SWITCH
        && !(flags & UI_A11Y_FLAG_CHECKED) && !g_strcmp0(value, "mixed"));
    state(n, ATK_STATE_EXPANDED, flags & UI_A11Y_FLAG_EXPANDED);
    state(n, ATK_STATE_SELECTED, flags & UI_A11Y_FLAG_SELECTED);
    state(n, ATK_STATE_SELECTABLE, flags & UI_A11Y_FLAG_SELECTABLE);
    state(n, ATK_STATE_READ_ONLY, flags & UI_A11Y_FLAG_READ_ONLY);
    state(n, ATK_STATE_EDITABLE, enabled && entry && !(flags & UI_A11Y_FLAG_READ_ONLY));
}

bool ui_linux_a11y_update(UiLinuxA11y *a, const UiA11yNode *nodes, uint64_t count,
                          const uint64_t *removed, uint64_t removals, const uint8_t *bytes,
                          uint64_t len, uint64_t focus_id, bool focus_changed) {
    if (!a || (count && !nodes) || (removals && !removed) || (len && !bytes)) return false;
    for (uint64_t i = 0; i < count; i++) {
        const UiA11yNode *n = &nodes[i];
        if (!n->id || n->parent == n->id || n->value_len >= G_MAXINT ||
            (uint64_t)n->label_at + n->label_len > len ||
            (uint64_t)n->value_at + n->value_len > len) return false;
    }
    uint64_t wanted = focus_changed ? focus_id : a->focus ? a->focus->node.id : 0;
    for (uint64_t i = 0; i < removals; i++) {
        PondNode *n = g_hash_table_lookup(a->nodes, &removed[i]);
        if (n) {
            retire(a, n);
            g_hash_table_remove(a->nodes, &removed[i]);
        }
    }
    bool refresh_cursor = focus_changed;
    for (uint64_t i = 0; i < count; i++) {
        update_node(a, &nodes[i], bytes);
        if (nodes[i].id == wanted) refresh_cursor = true;
    }
    for (uint64_t i = 0; i < count; i++) {
        PondNode *n = g_hash_table_lookup(a->nodes, &nodes[i].id);
        PondNode *parent = g_hash_table_lookup(a->nodes, &nodes[i].parent);
        // The frame can change the parent and child in one delta. Detach
        // obsolete edges before attaching any new ones, in either order.
        if (atk_object_get_parent(ATK_OBJECT(n)) != ATK_OBJECT(parent ? parent : a->frame)) attach(n, NULL);
    }
    for (uint64_t i = 0; i < count; i++) {
        PondNode *n = g_hash_table_lookup(a->nodes, &nodes[i].id);
        if (atk_object_get_parent(ATK_OBJECT(n))) continue;
        PondNode *parent = g_hash_table_lookup(a->nodes, &nodes[i].parent);
        for (PondNode *p = parent; p && p != root; p = (PondNode *)atk_object_get_parent(ATK_OBJECT(p)))
            if (p == n) return false;
        attach(n, parent ? parent : a->frame);
    }
    PondNode *next = g_hash_table_lookup(a->nodes, &wanted);
    if (next != a->focus) {
        if (a->focus) state(a->focus, ATK_STATE_FOCUSED, false);
        a->focus = next;
        if (next) state(next, ATK_STATE_FOCUSED, a->active);
    }
    if (refresh_cursor && a->pending_cursor) {
        g_clear_handle_id(&a->pending_cursor, g_source_remove);
        apply_cursor(a);
    }
    return true;
}

bool ui_linux_a11y_announce(UiLinuxA11y *a, const uint8_t *text, uint64_t len, bool polite) {
    if (!a || !text || !len || len > G_MAXSSIZE) return false;
    g_autofree char *message = g_utf8_make_valid((const char *)text, (gssize)len);
#if ATK_CHECK_VERSION(2, 50, 0)
    g_signal_emit_by_name(a->frame, "notification", message, polite ? ATK_LIVE_POLITE : ATK_LIVE_ASSERTIVE);
#else
    (void)polite;
    g_signal_emit_by_name(a->frame, "announcement", message);
#endif
    return true;
}
