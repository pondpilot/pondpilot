# Native Spotlight checks

Run `just check` in `native` with a disk-backed `TMPDIR`. The Blood tests in
`app/spotlight_tests.blood` and `app/spotlight_integration_tests.blood`
exercise ranking, keyboard and pointer routing, native accessibility names,
contrast, scroll and focus at 850 × 550. They also deliver file picker
responses using temporary SQL files, a CSV and a folder with ignored children.
The imported queries remain unexecuted.

## Linux desktop

Run `just test-spotlight` from `native` to build and exercise the app. To
repeat the test on the same binary, run the Python entry point directly.

```sh
uv run --offline --no-project --python /usr/bin/python python tests/spotlight.py
```

Use the system Python with PyGObject and AT-SPI 2, a matching DuckDB CLI and
the local Excel extension installed by the build. The suite uses D-Bus,
Xvfb, xdotool, Fcitx 5 with Hangul, headless Sway, wtype, clang and
wayland-client. Set `VK_DRIVER_FILES` to a working Vulkan ICD and
`WLR_RENDER_DRM_DEVICE` to an accessible render node if the default
`/dev/dri/renderD128` is unsuitable. X11 uses Mesa software presentation.
Wayland uses GLES2 for Sway and Vulkan for the application. To capture
screenshots, set `SPOTLIGHT_SHOTS` to an existing absolute directory on
persistent storage and install grim and ImageMagick.

Each run creates private displays, D-Bus and AT-SPI sessions, a home and a
workspace. The test sends real keys and clicks. It locates controls using
AT-SPI and checks independent persisted workspace snapshots after changes
and restarts. A local recorder receives help URLs in place of a browser.

| Web case in `tests/web-cases.tsv` | Native interaction and expected result |
| --- | --- |
| 557e787167a34ae9 | Search for the 75-character test name. The visible row ends in an ellipsis and its accessible name remains complete. Open the same query again. |
| 1065dc9e1c9d3c8a | Click New Query twice. Enter the two SQL fixtures and verify each editor after switching. |
| d1e3626b410207cd | Click Close All Tabs with three queries open. The guide returns and the library retains all three. |
| 9531e6648a31bd8b | Press Ctrl+K, navigate to Close All Tabs using the arrow keys, then press Enter. Reopen both queries and verify their SQL. |
| 984d7ace7a760bc5 | Keep the first of three queries active and click Close All But Active Tab. Verify the surviving tab and text. |
| b08661f85a1760cf | Repeat with the middle query and verify its identity after the tab strip shrinks. |

The desktop suite also checks mode help, named creation, a Unicode filename,
X11 Hangul composition, settings and report focus, Show and Hide Minimap,
formatting and undo, two Excel sheets, same-named tables in different schemas,
recent queries and tables after restart, and selecting both sides of an
unexecuted comparison.
Run `just test-picker` for portal integration and `just test-scripts` for
the clipboard and shared-query workflow. Installed packages on other
platforms require their own runs.
