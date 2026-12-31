// Read the installed application's live semantic tree from a second process.
#define COBJMACROS
#define UNICODE
#include <windows.h>
#include <initguid.h>
#include <uiautomation.h>
#include <stdio.h>
#include <stdbool.h>
#include <string.h>
#include <wchar.h>

#define TRY(expr) do { \
    HRESULT hr = (expr); \
    if (FAILED(hr)) { fprintf(stderr, "%s: HRESULT 0x%08lx\n", #expr, hr); return 1; } \
} while (0)

// Wine's UIA client lacks property filters. Enumerating every cell and
// explorer row over RPC is slow. Search groups reaching the right half for
// the results controls or batch diagnostic. This also avoids matching the
// explorer's file type buttons, which may share a name with an export.
static int find_result(IUIAutomationElement *root, IUIAutomationCondition *any,
                       LONG middle, const wchar_t *button, RECT *found) {
    IUIAutomationElementArray *children = NULL;
    TRY(IUIAutomationElement_FindAll(root, TreeScope_Children, any, &children));
    if (!children) return 0; // Wine uses a null array for an empty group.
    int count = 0;
    TRY(IUIAutomationElementArray_get_Length(children, &count));
    for (int i = 0; i < count && IsRectEmpty(found); ++i) {
        IUIAutomationElement *child = NULL;
        RECT bounds;
        CONTROLTYPEID role;
        TRY(IUIAutomationElementArray_GetElement(children, i, &child));
        TRY(IUIAutomationElement_get_CurrentBoundingRectangle(child, &bounds));
        if (bounds.right > middle) {
            TRY(IUIAutomationElement_get_CurrentControlType(child, &role));
            if (role == UIA_GroupControlTypeId || role == UIA_PaneControlTypeId) {
                if (find_result(child, any, middle, button, found)) return 1;
            } else if (role == (button ? UIA_ButtonControlTypeId : UIA_TextControlTypeId)) {
                BSTR name = NULL;
                TRY(IUIAutomationElement_get_CurrentName(child, &name));
                if (name && (button ? !wcscmp(name, button) :
                             wcsstr(name, L"Line 2, statement 2") && wcsstr(name, L"missing_windows_relation")))
                    *found = bounds;
                SysFreeString(name);
            }
        }
        IUIAutomationElement_Release(child);
    }
    IUIAutomationElementArray_Release(children);
    return 0;
}

int main(int argc, char **argv) {
    bool takeover = argc == 2 && !strcmp(argv[1], "takeover");
    bool batch = argc == 2 && !strcmp(argv[1], "batch");
    bool attach = argc == 2 && !strcmp(argv[1], "attach");
    const wchar_t *button = attach ? L"Attach read-only" : NULL;
    if (argc == 2 && !strcmp(argv[1], "export")) button = L"Export\u2026";
    if (argc == 2 && !strcmp(argv[1], "parquet")) button = L"Parquet";
    if (argc == 2 && !strcmp(argv[1], "csv")) button = L"CSV";
    if (argc == 2 && !strcmp(argv[1], "chart")) button = L"Chart";
    if (argc == 2 && !strcmp(argv[1], "copy-png")) button = L"Copy PNG";
    if (argc == 2 && !strcmp(argv[1], "save-png")) button = L"Export PNG";
    if (argc != 1 && !takeover && !batch && !button) return 2;
    TRY(CoInitializeEx(NULL, COINIT_MULTITHREADED));
    HWND window = takeover ? GetForegroundWindow() : FindWindowW(NULL, L"PondPilot");
    if (!window) {
        fputs("PondPilot window missing\n", stderr);
        return 1;
    }
    IUIAutomation *client = NULL;
    IUIAutomationElement *root = NULL;
    IUIAutomationCondition *any = NULL;
    IUIAutomationElementArray *tree = NULL;
    TRY(CoCreateInstance(&CLSID_CUIAutomation, NULL, CLSCTX_INPROC_SERVER,
                         &IID_IUIAutomation, (void **)&client));
    TRY(IUIAutomation_ElementFromHandle(client, (UIA_HWND)window, &root));
    TRY(IUIAutomation_CreateTrueCondition(client, &any));
    int count = 0;
    bool settings = false, filter = false, map = false, lock = false, child = false;
    bool close = false, take = false;
    bool review = false, notice = false;
    RECT bounds = {0};
    // Both the access review and format picker are modal trees.
    bool toolbar = button && !attach && strcmp(argv[1], "parquet");
    if (batch || toolbar) {
        RECT frame;
        if (!GetWindowRect(window, &frame)) return 1;
        if (find_result(root, any, (frame.left + frame.right) / 2, button, &bounds)) return 1;
    } else {
        TRY(IUIAutomationElement_FindAll(root, TreeScope_Descendants, any, &tree));
        if (!tree) { fputs("Empty Windows UI Automation tree\n", stderr); return 1; }
        TRY(IUIAutomationElementArray_get_Length(tree, &count));
    }
    for (int i = 0; i < count; ++i) {
        IUIAutomationElement *node = NULL;
        TRY(IUIAutomationElementArray_GetElement(tree, i, &node));
        CONTROLTYPEID role;
        BSTR name = NULL;
        TRY(IUIAutomationElement_get_CurrentControlType(node, &role));
        TRY(IUIAutomationElement_get_CurrentName(node, &name));
        if (name) {
            if (button && role == UIA_ButtonControlTypeId && !wcscmp(name, button))
                TRY(IUIAutomationElement_get_CurrentBoundingRectangle(node, &bounds));
            review |= role == UIA_TextControlTypeId && !wcscmp(name, L"Review database access");
            notice |= role == UIA_TextControlTypeId && wcsstr(name, L"Nothing has run yet.");
            close |= role == UIA_ButtonControlTypeId && !wcscmp(name, L"Close this window");
            take |= role == UIA_ButtonControlTypeId && !wcscmp(name, L"Take over");
            settings |= role == UIA_ButtonControlTypeId && !wcscmp(name, L"Settings");
            filter |= role == UIA_EditControlTypeId && !wcscmp(name, L"Filter by name");
            map |= role == UIA_CheckBoxControlTypeId && !wcscmp(name, L"Map");
            lock |= role == UIA_CheckBoxControlTypeId && !wcscmp(name, L"Lock");
            child |= role == UIA_ButtonControlTypeId && wcsstr(name, L"child") && wcsstr(name, L"1 column");
            SysFreeString(name);
        }
        IUIAutomationElement_Release(node);
    }
    if (tree) IUIAutomationElementArray_Release(tree);
    IUIAutomationCondition_Release(any);
    IUIAutomationElement_Release(root);
    IUIAutomation_Release(client);
    CoUninitialize();
    if (button) {
        if (attach && (!review || !notice)) {
            fprintf(stderr, "Incomplete access review. Heading %d, notice %d\n", review, notice);
            return 1;
        }
        if (IsRectEmpty(&bounds)) {
            fprintf(stderr, "Missing accessible button %ls\n", button);
            return 1;
        }
        // Responsive toolbars and wrapping attachment paths move these
        // controls. Resolve their current bounds through UIA.
        POINT point = {(bounds.left + bounds.right) / 2, (bounds.top + bounds.bottom) / 2};
        if (!ScreenToClient(window, &point)) return 1;
        printf("%ld %ld\n", point.x, point.y);
        return 0;
    }
    if (batch) {
        if (IsRectEmpty(&bounds)) {
            fputs("Missing accessible diagnostic for failed statement on line 2\n", stderr);
            return 1;
        }
        puts("Live UI Automation exposed the relation and correct line and statement for a failed batch");
        return 0;
    }
    if (takeover) {
        if (!take || !close) {
            fputs("Expected takeover and dismissal controls on bare second launch\n", stderr);
            return 1;
        }
        puts("Bare second launch exposes takeover and dismissal controls");
        return 0;
    }
    if (!settings || !filter || !map || !lock || !child) {
        fprintf(stderr, "Incomplete UI Automation tree. Settings %d, filter %d, map %d, lock %d, child %d\n",
                settings, filter, map, lock, child);
        return 1;
    }
    UINT dpi = GetDpiForWindow(window);
    if (dpi != 144) {
        fprintf(stderr, "Expected 144 DPI, got %u\n", dpi);
        return 1;
    }
    printf("Live UI Automation names and roles verified in %d elements at %u DPI\n", count, dpi);
    return 0;
}
