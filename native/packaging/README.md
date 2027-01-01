# PondPilot for Linux x86-64

This desktop package requires a window of at least 850 × 550 logical pixels. It does not install on iOS, iPadOS or Android.

A portable, per-user build for a glibc desktop with Wayland or X11 and a Vulkan driver. Keep the extracted directory together. Each archive includes its build ID in VERSION, file digests in SHA256SUMS and the exact ELF requirements in [LINUX-ABI.tsv](share/doc/pondpilot/LINUX-ABI.tsv). This is a local, unsigned build. Check the archive digest from a trusted copy before extracting.

## Start or install

From the extracted directory, run these commands as your usual desktop user.

~~~
./install.sh --check
./bin/pondpilot
./bin/pondpilot /path/to/orders.parquet
~~~

The program and sample work offline. No compiler, Blood installation or independent DuckDB installation is required. To register a launcher, icons, supported MIME types and a command under ~/.local/bin, use the installer.

~~~
./install.sh
~/.local/bin/pondpilot
~~~

Close PondPilot before switching builds. Run the new build's installer to upgrade. The previous verified build stays available for rollback. The installer leaves default applications unchanged and refuses to replace existing unrelated commands. It stores program files under $XDG_DATA_HOME/pondpilot-desktop, defaulting to ~/.local/share/pondpilot-desktop. Each bundled sample has a stable path across upgrades. Uninstall removes the program and unmodified samples. Your own data and the workspace in $XDG_STATE_HOME/pondpilot, normally ~/.local/state/pondpilot, stay in place.

~~~
~/.local/bin/pondpilot-manage --rollback
~/.local/bin/pondpilot-manage --uninstall
~~~

A rollback switches executable and resources. Back up your workspace before upgrading because rolling back the executable will leave the current data format in place.

If an upgrade is interrupted, close PondPilot and rerun the same verified archive's installer. Activation switches the entire release at once. The next installer run completes any pending rollback link and cleans up its private staging files. You can then use the rollback command above if needed.

## Desktop requirements

| Capability | Host requirements |
| --- | --- |
| Runtime | glibc, libstdc++, libgcc, libarchive, expat and zlib. Use the symbol versions in LINUX-ABI.tsv to check the host. |
| Display and text | Vulkan loader and device driver, Wayland client, XCB and RandR, xkbcommon, xcb-imdkit, HarfBuzz, Fontconfig, FreeType, Pango, installed fonts for local scripts and CJK. |
| Desktop integration | GLib, GObject, GIO 2, ATK 2.46 or newer, ATK bridge 2, AT-SPI session bus and GSettings for theme changes. |
| File dialogs | A D-Bus session, xdg-desktop-portal and a FileChooser backend such as xdg-desktop-portal-gtk. You can also enter paths directly. |
| Chart export and clipboard | rsvg-convert from librsvg, wl-copy from wl-clipboard on Wayland, xclip on X11 |
| Browser links | xdg-open from xdg-utils |
| Network connections | System CA certificates and an accessible network for the selected service. Proxy checks and sending reviewed reports use curl. |
| Per-user installation | Bash, GNU coreutils, findutils, util-linux flock, glibc ldd, shared-mime-info and desktop-file-utils |
| Optional MotherDuck installation | curl, gzip, network access and a valid MotherDuck agreement |

The build includes DuckDB, wgpu-native, Noto Emoji and the extensions named in [COMPONENTS.tsv](share/doc/pondpilot/COMPONENTS.tsv). A system Vulkan driver is still required. Software rendering with Mesa lavapipe also works. If your shell exports POND_DUCKDB_EXTENSIONS for development, unset it to use the packaged extensions.

### MotherDuck

Postgres, MySQL, SQL Server, Snowflake, Databricks, BigQuery, Iceberg, DuckLake, Quack, SQLite and MotherDuck support is not part of the archive. PondPilot offers each one as a download from extensions.duckdb.org when it is first needed, or under Extensions in Settings. It accepts only the pinned archive and checks DuckDB's signature again before loading it. SQL Server, Snowflake, Databricks and BigQuery come from community-extensions.duckdb.org, where only the signature of the DuckDB community is checked. Snowflake also needs a pinned driver from GitHub. Downloads are kept in ~/.local/share/pondpilot/extensions.

The archive excludes the proprietary MotherDuck plug-in. If you are authorized under the [MotherDuck terms](https://motherduck.com/terms-of-service/#license-grant-to-the-motherduck-plug-in-and-motherduck-sdk), the following explicit action downloads the pinned signed extension directly from extensions.duckdb.org and verifies both the compressed and extracted files. Restart the program afterwards. Installation, startup and upgrades never download this component automatically.

~~~
~/.local/bin/pondpilot-manage --motherduck
~~~

To check compatibility offline, run `~/.local/bin/pondpilot-manage --check-motherduck v2.0.1`. The command prints the approved release, URL and both SHA-256 digests without downloading or loading the plug-in. It accepts the core version as `v2.0.1` or `v2-0-1` and accepts a build suffix only for the exact pinned release.

## License and rebuilding

PondPilot is distributed under AGPL-3.0-only. See the [license](share/licenses/pondpilot/PondPilot-LICENSE), [third-party notices](share/licenses/pondpilot/), and [native source archive](share/doc/pondpilot/native-source.tar.gz). The source archive includes the package scripts, pinned dependency manifests and local patches. Extract the source archive into an empty directory and build from its native directory with a disk-backed TMPDIR.

The program needs at least the glibc of the system it was built on. Build a release on Ubuntu 24.04, where `packaging/ubuntu.sh` installs the pinned tools. That package runs with glibc 2.38 or newer, for example on Ubuntu 24.04 and Debian 13. Set `POND_BUILD_CHECKS=1` to run the app tests and lint in the same build, as the Desktop workflow does.

~~~
bash packaging/ubuntu.sh "$HOME/pondpilot-tools"
export PATH="$HOME/pondpilot-tools/bin:$PATH"
bash packaging/build.sh /path/to/pondpilot-linux-x86_64.tar.gz
bash tests/package.sh /path/to/pondpilot-linux-x86_64.tar.gz
bash tests/package.sh /path/to/pondpilot-linux-x86_64.tar.gz --workflow
bash tests/package.sh /path/to/pondpilot-linux-x86_64.tar.gz --formats
~~~

The builder compiles a fresh source snapshot for generic x86-64 with Blood 0.0.23 in release mode. It downloads and verifies the matching headers and shared libraries for DuckDB 2.0.1 and wgpu-native 29.0.1.1, plus patchelf 0.19.3 for the build. Before packaging, it runs the DuckDB ABI, engine and export tests against those libraries. The other build requirements are Clang and Clang++ with C23 and C++17 support, just, git, curl, GNU tar, gzip, unzip, patch, binutils, coreutils, pkg-config, wayland-scanner, wayland-protocols, desktop-file-utils and development headers for the runtime libraries.

The build requires a network connection for upstream downloads. The default cache for pinned packages, archives, extensions, licenses and fonts is .blood/package-cache. Set POND_PACKAGE_CACHE to use a different directory. The build never downloads the optional MotherDuck plug-in.

The package test uses bubblewrap with unprivileged user namespaces, Xvfb, xdotool, xprop, GIO, Sway, wtype, jq and Mesa lavapipe. Set VK_DRIVER_FILES to the lavapipe ICD JSON if it is outside /usr/share/vulkan/icd.d. The test installs into a disposable home, launches the desktop entry offline on X11 and reopens the same workspace under headless Wayland.

Set POND_PREVIOUS_PACKAGE to an earlier Linux archive with its adjacent .sha256 file when testing an upgrade. The offline test will install that build first, save query results, then launch the new build, roll back to the previous executable and reopen the new one. It also kills the installer immediately before and after activation, restarts from the desktop launcher at each boundary and retries installation. It checks the saved SQL, result rows, source bindings and version history after each launch.

The separate workflow test runs the installed client on private X11 and Wayland displays with a private D-Bus session, accessibility registry and loopback-only HTTP database fixture. It exercises import, temporary tables in separate tabs, transaction rollback, SQL history, rich clipboard, chart PNG pixels, CSV export, comparison, restart and manual reconnect. It checks that the source files and unrelated script survive intact and that the synthetic session token stays out of workspace data and logs.

It also launches the installed desktop entry twice with CSV, DuckDB, ZIP and SQL documents and checks that the same running process receives all eight files without executing scripts. A separate workspace exercises overwrite confirmation, a forced exit while a large CSV is being written, two restarts, cancellation and a complete retry. Another crash run checks that each new process reclaims ownership and that a saved INSERT remains unexecuted after reopening. The test independently reads every exported row and checks that unrelated workspace data is untouched.

The workflow test needs dbus-daemon, dbus-uuidgen, gdbus, AT-SPI, xclip, wl-copy, wl-paste, rsvg-convert, uv and a system Python 3 with PyGObject and Pillow. DuckDB CLI 2.0.1 creates the test databases before entering the sandbox. Set POND_DUCKDB_CLI to its executable if needed. The installed client runs without a compiler, a DuckDB CLI or access to the host network.

### Export and conversion checks

Use the --formats command above or run `just test-formats /path/to/pondpilot-linux-x86_64.tar.gz` from the native directory. This test has the same prerequisites as --workflow. It also needs mkfs.ext4, fuse2fs, fusermount3, mountpoint, truncate and user access to /dev/fuse. The runner creates a private 16 MiB ext4 image under TMPDIR for a disk-full failure and retry. Only that image is filled.

The test launches the installed client on private X11 and Wayland displays. It exercises all seven export formats, four Parquet codecs and the 91 combinations of explorer source and destination. Four matching formats are hidden. The other 87 choices each produce a file. It checks page position, suggestions, option defaults, validation, protected inputs, the Excel row limit and the saved preview after restart.

The host uses Python's CSV and XML readers, PyArrow 23.0.1, openpyxl 3.1.5 and markdown-it-py 4.0.0. It replays SQL with DuckDB CLI 2.0.1 in a disposable in-memory database in safe mode and checks the resulting table schemas. It compares every row and the two displays' output hashes. The first run of uv may download these Python packages on the host. Once cached, set UV_OFFLINE=true to repeat the checks without network access.

The single-column CSV fixture retains the web reader's doubled quotes. For Markdown the native writer escapes a pipe inside a cell. The web byte fixture leaves that pipe unescaped, which splits the cell in a GitHub-style renderer. The checks verify both the native escape and the rendered value.
