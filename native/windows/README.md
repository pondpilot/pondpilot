# PondPilot for Windows x64

This is an unsigned development candidate. It targets x64 Windows with the
Universal C Runtime, Direct3D 12 and DirectWrite. A minimum supported Windows
release and GPU have yet to be qualified on real Windows. The engine is
DuckDB 2.0.1 for `windows_amd64_mingw`. The `windows_amd64` extensions use
a different C++ ABI. Never copy one into this installation.

## Install for one user

1. Check the ZIP against the SHA-256 digest supplied separately by the
   builder. Extract it to a new, permanent, user-owned directory. Keep the
   entire versioned folder together.
2. From that folder run `./install.exe --check` in PowerShell. This verifies
   the listed files against the package checksums. Checksums detect accidental
   corruption. They cannot establish who built an unsigned archive.
3. Run `./install.exe --install` to add a Start shortcut and Open With options
   for supported data files and SQL scripts. Existing file defaults stay in
   place. Alternatively, run `./bin/pondpilot.exe` directly without registration.

Keep the old folder when extracting an upgrade. Run the new copy's install
command to switch over. Run `./install.exe --rollback` in the active package
to restore the previous verified folder. To remove registration, run
`./install.exe --uninstall` in the active folder. After closing the app you
can delete its versioned folders. The installer never deletes personal data,
including the workspace in `%LOCALAPPDATA%\pondpilot`. An older app may
require an older workspace format. Back up the closed workspace before
trying a different version.

## Contents and limits

The executable links Blood UI, DuckDB, Excel, ReadStat, Avro and Iceberg.
HTTPFS, DuckLake and Quack are signed, pinned extensions loaded from the
adjacent extension directory. The package includes Noto Emoji and JuliaMono
outline fonts, resvg for chart export and a regional sales sample. DirectWrite
uses JuliaMono only for missing standalone symbols. Both fonts are loaded
privately from the package. Core local workflows need no network, compiler,
PowerShell host or separately installed database.
MotherDuck has no matching signed extension for this ABI. Its connector is
unavailable. Release remains blocked until the required connector, real
Windows qualification and signing are complete.

`share/doc/pondpilot` contains the matching source archive, component list
and PE dependency inventory. `share/licenses/pondpilot` contains licenses,
notices and resvg's upstream source release with its vendored dependencies.

## Cross-build on Linux x86-64

Run from the source tree's `native` directory. Set `TMPDIR` to persistent
disk with at least 15 GiB free. Install the host build tools Bash, curl, Git, GNU
tar, gzip, zstd, xz, patch, GNU coreutils, CMake 3.24 or later, Ninja, unzip,
ImageMagick 7, Python 3, uv, Linux C development headers and a linker.
The script downloads and verifies Blood
0.0.23, LLVM-MinGW, Rtools42 and the remaining pinned inputs. It modifies
only private staging files, the download cache and the requested outputs.

```bash
just package-windows /path/to/pondpilot-windows-x64.zip
```

Set `POND_PACKAGE_CACHE` to reuse verified downloads and `POND_BUILD_JOBS` to
limit concurrent compilations. The default is four jobs. The build snapshots
its explicit inputs before compiling. It builds MiniZip from the pinned zlib
source for consistent compression across host Python installations.
To rebuild from the source archive
inside the package, extract it into a clean directory and run
`bash windows/build.sh /path/to/rebuilt.zip` from its `native` directory.

Blood emits Windows LLVM IR and the pinned native UI host. The build applies
a private patch to the staged host for MinGW COM headers, icon, file-drop
delivery, symbol fallback, wrapping on compact fonts, accessible names on
icon-only buttons and a diagnostic dialog when Direct3D initialization
fails. C++ and final startup use the same GCC 10.4.0 runtime and winpthreads
as DuckDB's official MinGW archives. Mixing in a different thread runtime
has stalled extension loading. The Avro C patch selects MinGW integer headers,
case-correct Windows includes and real thread-local error storage.

## Check a local candidate

```bash
just test-windows /path/to/pondpilot-windows-x64.zip
bash windows/release-check.sh /path/to/pondpilot-windows-x64.zip
```

Use only trusted local output. The test builds the ZIP if it does not
exist. For an existing ZIP it checks the SHA-256 sidecar and internal
checksums, runs the build script from the bundled source, then compares
the rebuilt ZIP byte for byte. Use a new output path to test a changed
checkout. Run the same build environment for both passes.

When an earlier trusted Windows ZIP and its digest are available, set
`POND_WINDOWS_PREVIOUS_ZIP` to its absolute path. The test installs that
version, creates a table, verifies it in the new app, switches back to the
older version and checks the table and saved tabs again. The two VERSION
files must differ. Without this input the installer check covers relocation
and rollback between folders containing the same build.

The test also needs Wine and wineserver in `/usr/bin`, Bubblewrap with
unprivileged user namespaces, Xvfb, xauth, Openbox, xdotool, GTK 3 development
files, a host C compiler, pkg-config, jq, bsdtar, OpenSSL, D-Bus, gdbus,
Fcitx 5 with Hangul and XIM, and Mesa lavapipe.
For the Arch test host it can fetch a pinned userspace lavapipe build.
It runs the Windows binaries in a private prefix and X display with only
loopback networking. DXVK and vkd3d-proton supply the test renderer.
Those libraries and the Linux fixture server stay outside the ZIP.

The checks exercise the Windows engine and loopback connectors, file
identity and export protections, registry and shortcut installation, Open
With handoff, a second launch that shows the open window and SQL archive
import.
One check pauses the owner for five seconds while a second script is
waiting, then verifies that one window holds both scripts and neither ran.
The installed app saves a manual version, joins two CSVs with a database,
exports Parquet, reads the result back and compares two tables. Another
join uses a local CSV, a database and a catalog served over loopback.
After restart, the test checks that the app waits for approval to reconnect
and exports an updated CSV after the catalog changes. Separate tabs use
the same temporary table name. A failed batch must expose the right line
and statement through UI Automation and roll back its earlier insert.

With one Blood pool thread, the installed app must autosave an edit while
idle, open the folder picker from the editor and discover both existing
and newly added nested files without duplicate aliases. Another check
cancels a local database review, verifies the batch did nothing, then
approves it. After an abrupt process kill the next launch must recover the
committed table and tabs without retaining access to the attached file.
The test also opens an empty workspace database with a pending log and
checks that both files remain unchanged. Once the log is moved aside,
the app must back up the empty file once, create a usable database and
reopen it with the committed row intact.

The C integration executables run the engine adapters and Windows bindings
with LLVM's undefined behavior sanitizer. A per-process 4 MiB file limit
interrupts an export. The check verifies preservation of the existing file,
staging cleanup and a successful retry. The production executables, Blood
code, C++ bridge and third-party static archives are not instrumented.

The checks launch the relocated app through its Start menu shortcut from
a directory containing spaces, accented letters and an emoji. They cover
native dialogs, Unicode paths, file drops, chart and rich
text clipboards, missing graphics device handling, saved tabs, migration,
relocation and uninstall. They verify that DirectWrite draws three distinct
emoji and four symbols in the editor and that a pointer edit affects only
the intended grapheme. A separate DirectWrite check confirms two-line
paragraphs wrap and single-line controls still truncate at 100%, 150% and
200% scaling. UI Automation locates the chart and PNG controls.
The checks compare the saved chart with the clipboard PNG byte for byte
and inspect the pixels for numeric labels and all three region labels.
They also compose Hangul through Wine's XIM bridge, edit a 5,000-line script,
navigate a 1,200-column result, drag a schema node and restore the diagram
at 150% scaling. A separate UI Automation client verifies names and control
types in the running app. Blood's upstream unit probe uses a mock tree.
Wine lacks the interaction pattern and value APIs needed for a full
accessibility test. Real Windows accessibility, IME, multi-monitor DPI
changes, Direct3D hardware, upgrades from supported releases and
authenticated service sessions still need independent testing.

The timing check links a separate executable from the same application
objects. It observes cursor positions, numbered rows and query status just
after Direct3D frame submission. It measures startup with a fresh profile
and restored tabs, typing, scrolling, first results, completion and cancel.
It limits the DuckDB buffer pool to 64 MB with two workers and checks ten
five-million-row results, actual spill, peak process RSS and cleanup after
Alt+Q, Escape and quit under load. The time budgets in
`tests/windows-performance.py` apply to the Wine software renderer
with four lavapipe workers. They do not qualify Windows display latency or
hardware GPU performance. No timing code is linked into the installed app.

The offline release check rejects missing extension pins or deployment
information and unsigned executables. Signature verification requires
`osslsigncode`. The current candidate is expected to fail this check.
