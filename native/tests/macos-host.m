// Use the same ARC implementations and real AppKit objects as the UI. Keep
// the system clipboard and default file associations out of this test.
#import <Cocoa/Cocoa.h>
#include <assert.h>
#include <stdint.h>
#include <string.h>
#include "../pkg/ui/pond_mac/host.inc"
#include "../pkg/ui/pond_mac/a11y_mac.m"

static void paths(NSURL *first, NSURL *second, NSPasteboard *board) {
    NSURL *remote = [NSURL URLWithString:@"file://other.example.test/table.csv"];
    assert(!pond_enqueue(@[]));
    assert(!pond_enqueue(@[remote]));
    assert(!pond_enqueue(@[[NSURL URLWithString:@"https://example.test/table.csv"]]));
    assert(!pond_enqueue(@[[NSURL URLWithString:@"file:///table.csv#fragment"]]));
    assert(pond_enqueue(@[first, second]));
    assert(!pond_enqueue(@[second, remote]));
    assert(pond_paths.count == 2);
    NSData *original = [first.path dataUsingEncoding:NSUTF8StringEncoding];
    uint8_t bytes[PATH_MAX] = {0};
    int64_t count = pond_desktop_drop(NULL, 0);
    assert(count == (int64_t)original.length);
    assert(pond_desktop_drop(bytes, 1) == count && !bytes[0]);
    bytes[count] = 42;
    assert(pond_desktop_drop(bytes, count) == count && bytes[count] == 42);
    assert(!memcmp(bytes, original.bytes, original.length));
    assert(pond_desktop_drop(bytes, sizeof(bytes)) > 0 && !strcmp((char *)bytes, second.path.UTF8String));
    assert(!pond_desktop_drop(NULL, 0));

    [board clearContents];
    assert(([board writeObjects:@[first, second]]));
    assert(pond_accept_drag(board));
    assert(pond_desktop_drop(bytes, sizeof(bytes)) == count && !strcmp((char *)bytes, first.path.UTF8String));
    assert(pond_desktop_drop(bytes, sizeof(bytes)) > 0 && !strcmp((char *)bytes, second.path.UTF8String));
    assert(pond_drag_operation(nil) == NSDragOperationNone);
    [board clearContents];
    assert([board setString:@"file:///not-a-file-offer" forType:NSPasteboardTypeString]);
    assert(!pond_accept_drag(board) && !pond_desktop_drop(NULL, 0));
}

static void panels(NSURL *first, NSURL *second) {
    NSOpenPanel *open = (NSOpenPanel *)pond_panel(@"data", @"");
    assert(open.canChooseFiles && !open.canChooseDirectories && open.allowsMultipleSelection);
    assert(open.allowedContentTypes.count > 0);
    open = (NSOpenPanel *)pond_panel(@"script", @"");
    assert(open.allowsMultipleSelection && open.allowedContentTypes.count == 2);
    open = (NSOpenPanel *)pond_panel(@"one", @"");
    assert(!open.allowsMultipleSelection && open.canChooseFiles);
    open = (NSOpenPanel *)pond_panel(@"folder", @"");
    assert(!open.canChooseFiles && open.canChooseDirectories && !open.allowsMultipleSelection);
    NSSavePanel *save = pond_panel(@"save", second.path);
    assert([save.nameFieldStringValue isEqualToString:second.lastPathComponent]);
    assert(!pond_panel(@"unsupported", @""));
    assert(pond_desktop_dialog("unsupported", "", NULL, 0) == -2);

    // Retain exactly the accepted batch through repeated length probes.
    pond_pending = pond_selection(@[first, second]);
    pond_pending_kind = @"data";
    pond_pending_name = @"";
    size_t a = strlen(first.path.UTF8String);
    size_t b = strlen(second.path.UTF8String);
    int64_t size = (int64_t)(a + 1 + b);
    uint8_t bytes[PATH_MAX * 2 + 2] = {0};
    assert(pond_desktop_dialog("data", "", NULL, 0) == size);
    assert(pond_desktop_dialog("data", "", bytes, size - 1) == size);
    assert(!bytes[0]);
    bytes[size] = 42;
    assert(pond_desktop_dialog("data", "", bytes, size) == size);
    assert(!pond_pending && !memcmp(bytes, first.path.UTF8String, a + 1));
    assert(!memcmp(bytes + a + 1, second.path.UTF8String, b) && bytes[size] == 42);
    assert(!pond_selection(@[]));
    assert(!pond_selection(@[first, [NSURL URLWithString:@"https://example.test/bad.csv"]]));
    pond_pending = pond_selection(@[second]);
    pond_pending_kind = @"save";
    pond_pending_name = second.path;
    assert(pond_desktop_dialog("unsupported", "", NULL, 0) == -2);
    assert(!pond_pending && !pond_pending_kind && !pond_pending_name);
}

static void rich_text(NSPasteboard *board) {
    NSString *fragment = @"<pre><span style=\"color:rgb(70,80,90)\">SELECT</span> '🦆 &amp; &lt;'\n</pre>";
    NSString *sql = @"SELECT '🦆 & <'\n";
    NSData *html = [fragment dataUsingEncoding:NSUTF8StringEncoding];
    NSData *plain = [sql dataUsingEncoding:NSUTF8StringEncoding];
    assert(pond_write_html(board, html.bytes, html.length, plain.bytes, plain.length));
    assert(board.pasteboardItems.count == 1);
    assert([[board stringForType:NSPasteboardTypeHTML] isEqualToString:fragment]);
    assert([[board stringForType:NSPasteboardTypeString] isEqualToString:sql]);
    assert(![board dataForType:NSPasteboardTypePNG]);
    NSInteger change = board.changeCount;
    assert(!pond_write_html(board, NULL, 0, plain.bytes, plain.length));
    assert(!pond_write_html(board, html.bytes, html.length, NULL, 0));
    assert(!pond_write_html(board, html.bytes, POND_MAX_CLIPBOARD_BYTES + 1, plain.bytes, plain.length));
    assert(!pond_write_html(board, (const uint8_t *)"a\0b", 3, plain.bytes, plain.length));
    assert(!pond_write_html(board, (const uint8_t *)"\xff", 1, plain.bytes, plain.length));
    assert(!pond_write_html(board, html.bytes, html.length, (const uint8_t *)"\xff", 1));
    assert(board.changeCount == change);
    assert([[board dataForType:NSPasteboardTypeHTML] isEqualToData:html]);
    assert([[board dataForType:NSPasteboardTypeString] isEqualToData:plain]);
}

// Count what a press asks of the window without moving or hiding one.
@interface PressedWindow : NSWindow
@property int drags, zooms, minimized;
@end
@implementation PressedWindow
- (void)performWindowDragWithEvent:(NSEvent *)event { (void)event; self.drags++; }
- (void)performZoom:(id)sender { (void)sender; self.zooms++; }
- (void)performMiniaturize:(id)sender { (void)sender; self.minimized++; }
@end

static void shown(void) {
    // Transparent, so that a run on a desktop shows nothing.
    NSWindow *window = [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, 300, 200)
        styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskMiniaturizable
        backing:NSBackingStoreBuffered defer:YES];
    window.releasedWhenClosed = NO;
    window.alphaValue = 0;
    pond_desktop_show(1, "");
    assert(window.visible);
    [window close];
    pond_desktop_let_show(0);
    pond_desktop_let_show(1);
}

static NSEvent *press(NSInteger clicks) {
    return [NSEvent mouseEventWithType:NSEventTypeLeftMouseDown location:NSZeroPoint modifierFlags:0 timestamp:0
                          windowNumber:0 context:nil eventNumber:0 clickCount:clicks pressure:1];
}

static void titlebar(void) {
    // Until the app reports its controls, every press belongs to it.
    assert(pond_control_at(5, 5));
    const float rects[] = {400, 9, 200, 36, 1100, 14, 120, 26};
    pond_desktop_titlebar(rects, 8);
    assert(pond_control_at(400, 9) && pond_control_at(599, 44) && pond_control_at(1100, 14));
    assert(!pond_control_at(399, 20) && !pond_control_at(600, 20) && !pond_control_at(500, 45));
    pond_desktop_titlebar(NULL, 0);
    assert(!pond_control_at(500, 20));
    pond_desktop_titlebar(rects, 3);
    assert(pond_control_at(5, 5));

    PressedWindow *window = [[PressedWindow alloc] initWithContentRect:NSMakeRect(0, 0, 1260, 820)
        styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskFullSizeContentView
        backing:NSBackingStoreBuffered defer:YES];
    window.releasedWhenClosed = NO;
    window.toolbar = [[NSToolbar alloc] initWithIdentifier:@"test"];
    window.toolbar.displayMode = NSToolbarDisplayModeIconOnly; // as in the host, labels make it taller
    window.toolbarStyle = NSWindowToolbarStyleUnified;
    assert(pond_in_titlebar(window, NSMakePoint(5, 45)) && !pond_in_titlebar(window, NSMakePoint(5, 60)));
    assert(!pond_in_titlebar(nil, NSMakePoint(5, 5)));

    pond_titlebar_press(window, press(1));
    assert(window.drags == 1 && !window.zooms && !window.minimized);
    pond_titlebar_press(window, press(2));
    pond_titlebar_press(window, press(3));
    NSString *action = [NSUserDefaults.standardUserDefaults stringForKey:@"AppleActionOnDoubleClick"];
    assert(window.drags == 1 && window.zooms + window.minimized == ([action isEqualToString:@"None"] ? 0 : 1));
}

static NSEvent *press_at(double x, double y) {
    return [NSEvent mouseEventWithType:NSEventTypeLeftMouseDown location:NSMakePoint(x, y) modifierFlags:0 timestamp:0
                          windowNumber:0 context:nil eventNumber:0 clickCount:1 pressure:1];
}

// Only a press that can resize, move or zoom the window waits for the app.
static void held_press(void) {
    NSWindow *window = [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, 1260, 820)
        styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskResizable | NSWindowStyleMaskFullSizeContentView
        backing:NSBackingStoreBuffered defer:YES];
    window.releasedWhenClosed = NO;
    NSView *view = window.contentView;
    double w = window.frame.size.width, h = window.frame.size.height;
    assert(!pond_desktop_press_held());
    assert(!pond_hold_press(window, view, press_at(w / 2, h / 2), 1) && !pond_desktop_press_held());
    const double edges[][2] = {{1, h / 2}, {w - 1, h / 2}, {w / 2, 1}, {w - 2, 2}, {w + 3, -3}, {w / 2, h - 1}};
    for (unsigned i = 0; i < sizeof edges / sizeof *edges; i++) {
        NSEvent *event = press_at(edges[i][0], edges[i][1]);
        assert(pond_hold_press(window, view, event, 1) && pond_desktop_press_held());
        assert(pond_take_press() == event && !pond_desktop_press_held() && !pond_take_press());
        // The drags after it wait too, because AppKit may start the resize there.
        assert(pond_hold_drag(event) && pond_take_press() == event);
    }
    assert(!pond_hold_press(window, view, press_at(w / 2, h / 2), 1) && !pond_hold_drag(press_at(w / 2, h / 2)));
    window.styleMask &= ~NSWindowStyleMaskResizable;
    assert(!pond_hold_press(window, view, press_at(1, h / 2), 1) && !pond_desktop_press_held());
}

static void input(void) {
    NSEventModifierFlags option = NSEventModifierFlagOption, shift = NSEventModifierFlagShift;
    assert(pond_option_key(option, 'z', 0x03A9) && !pond_option_key(option, 'q', 0x0153)); // Ω and œ, US
    pond_desktop_busy(true);
    assert(pond_option_key(option, 'q', 0x0153));
    pond_desktop_busy(false);
    assert(!pond_option_key(option, 'q', 0x0153));
    assert(!pond_option_key(option, 'z', 0x017C)); // ż, Polish
    assert(!pond_option_key(option, 'l', '@') && !pond_option_key(option, 'f', 0x0192));
    assert(pond_option_key(option | shift, 'f', 0x00CF) && pond_option_key(option | shift, 'i', 0x02C6));
    assert(pond_option_key(option | shift, '.', 0x02D8) && !pond_option_key(option | shift, 'z', 0x00B8));
    assert(!pond_option_key(0, 'z', 'z') && !pond_option_key(option | NSEventModifierFlagCommand, 'z', 'z'));
    NSEvent *plain = [NSEvent keyEventWithType:NSEventTypeKeyDown location:NSZeroPoint modifierFlags:0 timestamp:0
        windowNumber:0 context:nil characters:@"z" charactersIgnoringModifiers:@"z" isARepeat:NO keyCode:6];
    assert(!pond_option_chord(plain));
    assert(pond_control_click(NSEventModifierFlagControl) && pond_control_click(NSEventModifierFlagControl | shift));
    assert(!pond_control_click(0) && !pond_control_click(NSEventModifierFlagControl | NSEventModifierFlagCommand));
    assert(!pond_secondary && !pond_right_down && POND_SECONDARY == 1 << 16);
}

int main(int argc, char **argv) {
    assert(argc == 2 && [NSThread isMainThread]);
    @autoreleasepool {
        [NSApplication sharedApplication];
        assert(pond_desktop_theme() == 1 || pond_desktop_theme() == 2);
        NSPasteboard *board = [NSPasteboard pasteboardWithUniqueName];
        NSString *base = NSTemporaryDirectory();
        NSURL *first = [NSURL fileURLWithPath:[base stringByAppendingPathComponent:@"Sales 🦆\n50% #1.csv"]];
        NSURL *second = [NSURL fileURLWithPath:[base stringByAppendingPathComponent:@"Review's draft.sql"]];
        paths(first, second, board);
        panels(first, second);
        titlebar();
        shown();
        held_press();
        input();
        NSData *png = [NSData dataWithContentsOfFile:[NSString stringWithUTF8String:argv[1]]];
        assert(pond_write_png(board, png.bytes, png.length));
        assert(!pond_write_png(board, NULL, 0));
        assert([[board dataForType:NSPasteboardTypePNG] isEqualToData:png]);
        rich_text(board);
        [board releaseGlobally];

        UiA11yStore *store = [[UiA11yStore alloc] initWithView:nil cb:NULL ctx:NULL];
        UiA11yElement *editor = [[UiA11yElement alloc] initWithNodeId:1 store:store];
        editor.roleRaw = UI_A11Y_ROLE_TEXT_FIELD;
        editor.valueText = @"SELECT '🦆'\nFROM data";
        editor.labelText = @"SQL editor";
        assert([editor.accessibilityRole isEqualToString:NSAccessibilityTextFieldRole]);
        editor.flagsRaw = 64;
        assert([editor.accessibilityRole isEqualToString:NSAccessibilityTextAreaRole]);
        assert([editor.accessibilityValue isEqualToString:editor.valueText]);
        assert([editor.accessibilityLabel isEqualToString:editor.labelText]);
    }
    return 0;
}
