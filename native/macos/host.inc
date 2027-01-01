// Included by the pinned Blood AppKit host. AppKit dispatches Finder opens
// during finishLaunching, before PondPilot has an NSWindow to receive them.
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>
#include <limits.h>

enum { POND_MAX_PATHS = 1024 };
static NSMutableArray<NSData *> *pond_paths;

static NSData *pond_path(NSURL *url) {
    if (!url.isFileURL || url.query || url.fragment ||
        (url.host.length && [url.host caseInsensitiveCompare:@"localhost"] != NSOrderedSame)) return nil;
    NSString *path = url.filePathURL.path;
    if (![path hasPrefix:@"/"]) return nil;
    NSData *data = [path dataUsingEncoding:NSUTF8StringEncoding];
    if (!data.length || data.length >= PATH_MAX || memchr(data.bytes, 0, data.length)) return nil;
    return data;
}

// Main thread only. A failed multi-select must leave the old queue intact.
static BOOL pond_enqueue(NSArray<NSURL *> *urls) {
    if (!urls.count || urls.count > POND_MAX_PATHS - pond_paths.count) return NO;
    NSMutableArray<NSData *> *batch = [NSMutableArray arrayWithCapacity:urls.count];
    for (NSURL *url in urls) {
        NSData *path = pond_path(url);
        if (!path) return NO;
        [batch addObject:path];
    }
    if (!pond_paths) pond_paths = [NSMutableArray array];
    [pond_paths addObjectsFromArray:batch];
    return YES;
}

int64_t pond_desktop_drop(uint8_t *dst, uint64_t cap) {
    if (![NSThread isMainThread]) return 0;
    @autoreleasepool {
        NSData *path = pond_paths.firstObject;
        NSUInteger size = path.length;
        if (size && dst && cap >= size) {
            memcpy(dst, path.bytes, size);
            if (cap > size) dst[size] = 0;
            [pond_paths removeObjectAtIndex:0];
        }
        return (int64_t)size;
    }
}

int64_t pond_desktop_theme(void) {
    if (![NSThread isMainThread]) return 0;
    @autoreleasepool {
        // The window may have an explicit appearance. Follow the app instead.
        // Before the first window opens, avoid initializing AppKit just to
        // read the preference (the host can also run headless).
        if (!NSApp) {
            NSString *mode = [NSUserDefaults.standardUserDefaults stringForKey:@"AppleInterfaceStyle"];
            return [mode isEqualToString:@"Dark"] ? 1 : 2;
        }
        NSAppearanceName best = [NSApp.effectiveAppearance
            bestMatchFromAppearancesWithNames:@[NSAppearanceNameAqua, NSAppearanceNameDarkAqua]];
        if (!best) return 0;
        return [best isEqualToString:NSAppearanceNameDarkAqua] ? 1 : 2;
    }
}

// Another launch asked for the window. A panel of the system stays in front.
void pond_desktop_show(uint64_t host, const char *token) {
    (void)host;
    (void)token;
    if (![NSThread isMainThread] || !NSApp) return;
    @autoreleasepool {
        [NSApp unhide:nil];
        for (NSWindow *window in NSApp.windows) {
            if (NSApp.modalWindow || !window.canBecomeMainWindow) continue;
            if (window.miniaturized) [window deminiaturize:nil];
            [window makeKeyAndOrderFront:nil];
            break;
        }
        [NSApp activate];
    }
}

// An app cannot take the focus by itself. Before this process leaves, it lets
// the system activate the copy that runs already, as the Finder would.
void pond_desktop_let_show(uint32_t pid) {
    if (!pid) return;
    @autoreleasepool {
        NSRunningApplication *app = [NSRunningApplication runningApplicationWithProcessIdentifier:(pid_t)pid];
        // Without a bundle it was started from a terminal and shows itself.
        if (!app.bundleIdentifier || !app.bundleURL) return;
        dispatch_semaphore_t done = dispatch_semaphore_create(0);
        [NSWorkspace.sharedWorkspace openApplicationAtURL:app.bundleURL
                                            configuration:NSWorkspaceOpenConfiguration.configuration
                                        completionHandler:^(NSRunningApplication *opened, NSError *error) {
            (void)opened;
            (void)error;
            dispatch_semaphore_signal(done);
        }];
        dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC));
    }
}

// The header of the app lies under a transparent title bar, where AppKit would
// turn every press into a window drag. The app reports its controls there as x,
// y, width and height. Until it does, all presses belong to the app.
enum { POND_MAX_CONTROLS = 32 };
static float pond_controls[POND_MAX_CONTROLS];
static uint64_t pond_control_count = UINT64_MAX;

void pond_desktop_titlebar(const float *rects, uint64_t count) {
    if (![NSThread isMainThread]) return;
    if (count > POND_MAX_CONTROLS || count % 4 || (count && !rects)) {
        pond_control_count = UINT64_MAX;
        return;
    }
    if (count) memcpy(pond_controls, rects, count * sizeof(float));
    pond_control_count = count;
}

static BOOL pond_control_at(double x, double y) {
    if (pond_control_count == UINT64_MAX) return YES;
    for (uint64_t i = 0; i < pond_control_count; i += 4) {
        const float *r = pond_controls + i;
        if (x >= r[0] && x < r[0] + r[2] && y >= r[1] && y < r[1] + r[3]) return YES;
    }
    return NO;
}

// The point has its origin at the top left of the content view.
static BOOL pond_in_titlebar(NSWindow *window, NSPoint point) {
    if (!window || (window.styleMask & NSWindowStyleMaskFullScreen)) return NO;
    return point.y < NSHeight(window.contentView.bounds) - NSMaxY(window.contentLayoutRect);
}

static void pond_titlebar_press(NSWindow *window, NSEvent *event) {
    if (event.clickCount == 1) { [window performWindowDragWithEvent:event]; return; }
    if (event.clickCount != 2) return;
    // The user chooses this in System Settings, Desktop & Dock.
    NSString *action = [NSUserDefaults.standardUserDefaults stringForKey:@"AppleActionOnDoubleClick"];
    if ([action isEqualToString:@"Minimize"]) [window performMiniaturize:nil];
    else if (![action isEqualToString:@"None"]) [window performZoom:nil];
}

// AppKit follows a drag of the window edge in a loop of its own, and the zoom
// button animates in one. The app has to draw every step of both, so it starts
// them itself. Keep the press for it. A press that turns out to be nothing
// special is only sent a moment later.
static NSEvent *pond_held_press;
static BOOL pond_press_open;
static BOOL pond_hold_press(NSWindow *window, NSView *view, NSEvent *event, double inv_ui) {
    pond_press_open = NO;
    if (!view || !(window.styleMask & NSWindowStyleMaskResizable) ||
        (window.styleMask & NSWindowStyleMaskFullScreen)) return NO;
    NSPoint at = event.locationInWindow;
    NSSize size = window.frame.size;
    BOOL edge = at.x < 16 || at.y < 16 || at.x > size.width - 16 || at.y > size.height - 16;
    if (!edge) {
        NSPoint point = [view convertPoint:at fromView:nil];
        if (!pond_in_titlebar(window, point) || pond_control_at(point.x * inv_ui, point.y * inv_ui)) return NO;
    }
    pond_held_press = event;
    pond_press_open = YES;
    return YES;
}

// The gesture recognizers of NSWindow can delay such a press. AppKit then runs
// the whole resize inside a drag that follows, so the app starts that as well.
static BOOL pond_hold_drag(NSEvent *event) {
    if (!pond_press_open) return NO;
    pond_held_press = event;
    return YES;
}

static NSEvent *pond_take_press(void) {
    NSEvent *event = pond_held_press;
    pond_held_press = nil;
    return event;
}

bool pond_desktop_press_held(void) { return pond_held_press != nil; }

static NSDictionary *pond_drag_options(void) {
    return @{NSPasteboardURLReadingFileURLsOnlyKey: @YES};
}

static NSDragOperation pond_drag_operation(id<NSDraggingInfo> info) {
    if (!(info.draggingSourceOperationMask & NSDragOperationCopy)) return NSDragOperationNone;
    return [info.draggingPasteboard canReadObjectForClasses:@[NSURL.class] options:pond_drag_options()]
        ? NSDragOperationCopy : NSDragOperationNone;
}

static BOOL pond_accept_drag(NSPasteboard *board) {
    NSArray *urls = [board readObjectsForClasses:@[NSURL.class] options:pond_drag_options()];
    return pond_enqueue(urls);
}

static NSArray<UTType *> *pond_file_types(BOOL script) {
    NSArray<NSString *> *extensions = script ? @[@"sql", @"zip"] :
        @[@"csv", @"tsv", @"json", @"parquet", @"xlsx", @"duckdb", @"db",
          @"dta", @"sas7bdat", @"sav", @"por", @"xpt", @"zsav"];
    NSMutableArray<UTType *> *types = [NSMutableArray array];
    for (NSString *ext in extensions) {
        UTType *type = [UTType typeWithFilenameExtension:ext];
        if (type) [types addObject:type];
    }
    return types;
}

static NSSavePanel *pond_panel(NSString *kind, NSString *name) {
    if ([kind isEqualToString:@"save"]) {
        NSSavePanel *panel = [NSSavePanel savePanel];
        panel.canCreateDirectories = YES;
        panel.extensionHidden = NO;
        if (name.isAbsolutePath) {
            panel.directoryURL = [NSURL fileURLWithPath:name.stringByDeletingLastPathComponent isDirectory:YES];
        }
        if (name.length) panel.nameFieldStringValue = name.lastPathComponent;
        return panel;
    }
    BOOL folder = [kind isEqualToString:@"folder"];
    BOOL script = [kind isEqualToString:@"script"];
    BOOL many = script || [kind isEqualToString:@"data"];
    if (!folder && !many && ![kind isEqualToString:@"one"]) return nil;
    NSOpenPanel *panel = [NSOpenPanel openPanel];
    panel.canChooseFiles = !folder;
    panel.canChooseDirectories = folder;
    panel.allowsMultipleSelection = many;
    panel.resolvesAliases = YES;
    if (!folder) panel.allowedContentTypes = pond_file_types(script);
    return panel;
}

static NSData *pond_selection(NSArray<NSURL *> *urls) {
    if (!urls.count || urls.count > POND_MAX_PATHS) return nil;
    NSMutableData *result = [NSMutableData data];
    for (NSURL *url in urls) {
        NSData *path = pond_path(url);
        if (!path) return nil;
        if (result.length) [result appendBytes:"\0" length:1];
        [result appendData:path];
    }
    return result;
}

// Blood asks for the length first. The second call copies the same choice,
// including any newline characters embedded in the original filenames.
static NSData *pond_pending;
static NSString *pond_pending_kind;
static NSString *pond_pending_name;

int64_t pond_desktop_dialog(const char *kind, const char *name, uint8_t *dst, uint64_t cap) {
    if (![NSThread isMainThread] || !NSApp) return -1;
    if (!kind || !name) return -2;
    @autoreleasepool {
        NSString *action = [NSString stringWithUTF8String:kind];
        NSString *target = [NSString stringWithUTF8String:name];
        if (!action || !target) return -2;
        if (!pond_pending || ![action isEqualToString:pond_pending_kind] ||
            ![target isEqualToString:pond_pending_name]) {
            pond_pending = nil;
            pond_pending_kind = nil;
            pond_pending_name = nil;
            NSSavePanel *panel = pond_panel(action, target);
            if (!panel) return -2;
            NSModalResponse response = [panel runModal];
            if (response == NSModalResponseCancel) return 0;
            if (response != NSModalResponseOK) return -2;
            NSArray<NSURL *> *urls;
            if ([panel isKindOfClass:NSOpenPanel.class]) {
                // A multi-file panel exposes the entire selection through URLs.
                urls = ((NSOpenPanel *)panel).URLs;
            } else {
                NSURL *destination = panel.URL;
                if (!destination) return -2;
                urls = @[destination];
            }
            pond_pending = pond_selection(urls);
            if (!pond_pending) return -2;
            pond_pending_kind = action;
            pond_pending_name = target;
        }
        NSUInteger size = pond_pending.length;
        if (dst && cap >= size) {
            memcpy(dst, pond_pending.bytes, size);
            pond_pending = nil;
            pond_pending_kind = nil;
            pond_pending_name = nil;
        }
        return (int64_t)size;
    }
}

enum { POND_MAX_CLIPBOARD_BYTES = 128 * 1024 * 1024 };

static NSString *pond_clipboard_text(const uint8_t *bytes, uint64_t length) {
    if (!bytes || !length || length > POND_MAX_CLIPBOARD_BYTES || memchr(bytes, 0, length)) return nil;
    return [[NSString alloc] initWithBytes:bytes length:length encoding:NSUTF8StringEncoding];
}

static bool pond_write_html(NSPasteboard *board, const uint8_t *html, uint64_t length,
                            const uint8_t *plain, uint64_t plain_len) {
    // Publish both representations on one item. Validate the entire selection
    // before replacing the previous clipboard, including the plain SQL.
    NSString *fragment = pond_clipboard_text(html, length);
    NSString *sql = pond_clipboard_text(plain, plain_len);
    if (!fragment || !sql) return false;
    NSPasteboardItem *item = [[NSPasteboardItem alloc] init];
    if (![item setString:fragment forType:NSPasteboardTypeHTML] ||
        ![item setString:sql forType:NSPasteboardTypeString]) return false;
    [board clearContents];
    return [board writeObjects:@[item]];
}

bool pond_desktop_copy_html(const uint8_t *html, uint64_t length, const uint8_t *plain, uint64_t plain_len) {
    if (![NSThread isMainThread] || !NSApp) return false;
    @autoreleasepool {
        return pond_write_html(NSPasteboard.generalPasteboard, html, length, plain, plain_len);
    }
}

static bool pond_write_png(NSPasteboard *board, const uint8_t *png, uint64_t len) {
    if (!png || len < 33 || len > POND_MAX_CLIPBOARD_BYTES || memcmp(png, "\x89PNG\r\n\x1a\n", 8)) return false;
    NSData *data = [NSData dataWithBytes:png length:len];
    [board clearContents];
    return [board setData:data forType:NSPasteboardTypePNG];
}

bool pond_desktop_copy_png(const uint8_t *png, uint64_t len) {
    if (![NSThread isMainThread] || !NSApp) return false;
    @autoreleasepool {
        return pond_write_png(NSPasteboard.generalPasteboard, png, len);
    }
}

// The index of the mouse button follows the modifiers of an event, as on Linux.
enum { POND_SECONDARY = 1 << 16 };
static bool pond_secondary;
static bool pond_right_down;

// Option+Q cancels a query and types a letter or a sign at all other times.
static bool pond_busy;
void pond_desktop_busy(bool busy) { pond_busy = busy; }

// A click with Control is the secondary click of a mouse with one button.
static bool pond_control_click(NSEventModifierFlags flags) {
    return (flags & NSEventModifierFlagControl) && !(flags & NSEventModifierFlagCommand);
}

// Option types symbols, so text input sees its keys first. These are shortcuts
// of the app instead. Some layouts have a letter on Option+Z, such as the
// Polish one. It stays a letter there.
static bool pond_option_key(NSEventModifierFlags modifiers, unichar key, unichar typed) {
    NSEventModifierFlags flags = modifiers &
        (NSEventModifierFlagOption | NSEventModifierFlagShift | NSEventModifierFlagCommand | NSEventModifierFlagControl);
    if (flags == (NSEventModifierFlagOption | NSEventModifierFlagShift)) return key == 'f' || key == 'i' || key == '.';
    if (flags != NSEventModifierFlagOption) return false;
    bool latin = (typed >= 0xC0 && typed <= 0x24F) || (typed >= 0x1E00 && typed <= 0x1EFF);
    return (key == 'q' && pond_busy) || (key == 'z' && !latin);
}

static bool pond_option_chord(NSEvent *e) {
    if (!(e.modifierFlags & NSEventModifierFlagOption)) return false;
    NSString *key = [e charactersByApplyingModifiers:0];
    NSString *typed = e.characters;
    return key.length == 1 && pond_option_key(e.modifierFlags, [key characterAtIndex:0],
        typed.length == 1 ? [typed characterAtIndex:0] : 0);
}
