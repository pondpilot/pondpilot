# Linux desktop integration

Run `bash desktop/setup.sh` from `native/` after extracting Blood UI 0.0.23, including when reusing an existing `pkg/`. It checks the revision and manifest, applies the host patch to copies in `pkg/ui/pond/`, generates the Wayland text-input-v3 and xdg-foreign-v2 bindings and updates the extracted UI package's Linux link settings. The upstream Linux sources stay intact. Rerunning setup refreshes changed files and preserves unchanged timestamps.

The additional build tools are GNU patch, pkg-config, wayland-scanner and wayland-protocols. Install development files for xcb-imdkit, ATK 2.46 or newer, atk-bridge-2.0, GIO and Pango. No extra application linker flags are needed. When upgrading Blood, recheck the host ABI, revision, package manifest digest and patch together. The multiline helper uses bit 6 of `UiA11yNode.flags`, which the pinned host leaves free. The SQL editor sets bit 0 of `UiImeCursor.pad` on Linux when the caret precedes its anchor. AT-SPI reports the caret separately from the ordered interval.

## Application interface

- `pond_desktop_drop(dst, cap)` returns the byte length of one absolute UTF-8 path, excluding NUL. Zero means empty. A null pointer or a short buffer reports the required length and keeps the path queued. A buffer of exactly that length receives every byte. A larger one also receives a trailing NUL. Poll on the UI thread.
- File and directory drops use copy-only Xdnd 3–5 or the existing Wayland data device. Only local `file:` URIs in `text/uri-list` are accepted. Transfers are limited to 1 MiB and five seconds. The queue holds 1,024 paths, each shorter than `PATH_MAX`. A batch exceeding remaining capacity is rejected as a whole. Closing or adopting a window discards its pending paths.
- Left, right and middle buttons use the existing Blood button bits in `HostEvent.mods`. Both wheel axes use Blood's content-motion convention.
- Text clipboard reads and writes accept up to 64 MiB, matching Blood’s common guard. Incoming transfers allow 400 ms for the first byte and each subsequent sign of progress, with a two-second limit per transfer. An unavailable clipboard leaves the selection intact.
- Copy with syntax highlighting serves both UTF-8 SQL and `text/html` from the same selection, with a separate 64 MiB limit for each format. Copying plain text drops the HTML target. X11 uses INCR for large transfers. Wayland serves nonblocking pipes through the UI event loop. Each window has four outgoing transfer slots. A stalled reader releases its slot after five seconds. File drops keep their separate 1 MiB limit.
- `pond_desktop_parent(host, dst, cap)` returns a NUL-terminated portal parent ID for an X11 window or a Wayland toplevel exported by the compositor. When unavailable it returns false and an empty string. Pass that string to the portal unchanged.
- `pond_desktop_theme()` reads cached portal and GSettings preferences. It returns 0 for unspecified, 1 for dark and 2 for light. The initial portal query is asynchronous. Check again on the existing UI timer while following the system theme.

## Input and accessibility

Wayland uses the compositor's text-input-v3 protocol when available. X11 uses the XIM server selected by `XMODIFIERS` and retains XKB Compose for ordinary keys. Inline composition depends on the input method's preedit style. The Blood host ABI supplies a cursor rectangle and selection, without surrounding text for IME reconversion.

Blood fields already submit their cursor. For a custom editor, call `desktop_editor(mut v, sql)` inside the open container that owns `on_input`, and mark painted syntax rows decorative. Handle `.Composing` and `.Text` separately. Submit a window-relative `ui.ImeCursor.at` with UTF-16 selection offsets and deactivate it on blur.

The ATK bridge publishes Blood's semantic updates on AT-SPI, including control names, states, focus and press requests, live announcements and text navigation. Editing uses the focused control's normal keyboard and IME paths. The bridge honors `NO_AT_BRIDGE=1`. Wayland exposes window-relative geometry and does not supply global screen positions.

## Text rendering

Blood shapes the chosen face with HarfBuzz. For missing glyphs the renderer and width measurer try Blood’s regular fallback, then look for the Unicode scalar in Fontconfig’s ordered list of scalable system fonts. They use the same FreeType size and advance for drawing and caret placement. The list covers up to 512 candidates, with at most 16 additional open faces per context. Cached shapes keep stable face indices across eviction.

Install fonts covering the scripts you use. Noto Sans Mono, Noto Sans Symbols 2, Noto Sans Math and Noto Sans CJK cover the controls and mixed-script test. The grayscale atlas needs outline fonts. The fallback operates on individual missing scalars. For scripts requiring contextual shaping, the editor still registers whole script runs with HarfBuzz.

## Integration tests

From a prepared `native/` workspace, run the suite with the same compiler wrapper as the app.

```sh
BLOOD_CC="$HOME/.local/bin/blood-ui-cc" bash tests/desktop.sh
```

The suite starts private Xvfb and headless Sway sessions with fresh home directories and D-Bus instances under `TMPDIR`. It needs the fonts above, Clang sanitizers, GTK 3 and libatspi development files, XCB RandR, Xvfb, xdotool, Sway, wtype, wl-clipboard, Fcitx 5 with Hangul, the AT-SPI registry, GNOME desktop schemas, xdg-desktop-portal and its GTK backend. Sway needs a render node with GLES and the host needs working Vulkan. Set `WLR_RENDER_DRM_DEVICE` to override `/dev/dri/renderD128` or `VK_DRIVER_FILES` to select a Vulkan driver.

The tests verify a fresh install, reuse and protection of local manifest edits. They compare atlas pixels and caret advances against mixed Latin, symbol and CJK text at two scales. A separate GTK client and a native Blood window exchange clipboard text at the 64 MiB boundary and perform real drag-and-drop transfers of files and directories. The suite checks portal parent IDs, URI decoding, bounds and retries, clipboard preservation, all three mouse buttons, horizontal scrolling, Hangul composition, AT-SPI text and actions, live theme changes and shutdown.
