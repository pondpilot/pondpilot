# Linux performance and recovery checks

Run these from `native/` as an unprivileged user. Set `TMPDIR` to an absolute,
writable directory on disk with at least 2 GiB free. Run one benchmark at a
time, with the host otherwise idle. These checks create their own displays,
accessibility buses, home directories and copies of the executable and data.

```sh
# Software Vulkan on Xvfb and headless Sway
VK_DRIVER_FILES=/usr/share/vulkan/icd.d/lvp_icd.json just --tempdir "$TMPDIR" test-performance

# Real GPU on Xwayland and headless Sway. Use the machine's render node and ICD.
POND_PERF_GPU=/dev/dri/renderD128 \
    VK_DRIVER_FILES=/usr/share/vulkan/icd.d/radeon_icd.json just --tempdir "$TMPDIR" test-performance

# Repeat from the Linux archive and its adjacent .sha256 file
POND_PERF_GPU=/dev/dri/renderD128 \
    VK_DRIVER_FILES=/usr/share/vulkan/icd.d/radeon_icd.json \
    just --tempdir "$TMPDIR" test-installed-performance "$archive"

# Independent workspace tests, including process death at write boundaries
VK_DRIVER_FILES=/usr/share/vulkan/icd.d/lvp_icd.json just --tempdir "$TMPDIR" test-workspace
```

In addition to the native build tools, install a Vulkan driver, Xvfb or
Xwayland, Sway, xdotool, xclip, wtype, wl-clipboard, D-Bus, GIO, AT-SPI,
uv, and system Python with PyGObject and the Atspi typelib. Performance tests
also need ATK and Wayland client headers, pkg-config, mkfs.ext4, fuse2fs,
fusermount3, findmnt and user access to `/dev/fuse`. Run
`bash tests/duck-benchmark.sh` for the engine probe alone. The workspace
suite checks recovery after SIGKILL at four persistence boundaries,
two-window takeover during a query and a blocked save, migration, SQL
history, per-tab isolation, clipboard imports and database reset. It also
checks the complete database path and alias in the SQL attachment dialog,
cancellation before the first write, read-only enforcement, detachment and
restart without replay. It uses its own desktop sessions and never reads
an existing user profile.

Use a trusted, locally built archive. The installed check verifies its digest,
runs the package check and installer with a disposable HOME and XDG data
directory, then launches through the registered command. It checks the
running executable against the installation and leaves library resolution
to the package. The development check also runs the independent C benchmark.
The installed check skips that benchmark because it links the development
engine. Preserve the two logs separately, including the raw sample arrays,
process CPU affinity and archive hash.

### Optional installed evidence

For a physical GPU run, set `POND_PERF_EVIDENCE` to an absolute directory
containing only `request.json`. This also requires Pillow with XCB support,
grim and the GioUnix typelib. For each display (`x11` and `wayland`), supply
an object keyed by case ID. Each value is the [trace header](coverage/README.md)
from the candidate's draft for that display. Use the verified package binary
hash and current revision for each row. Assign a run ID per platform report
and retain it for both launches and any other manual cases in that report.

For the baseline, request `host.renderer`, `host.no-renderer` and
`host.performance` together. For qualification, use a fresh directory and
request only `release.performance`. Both runs execute the entire benchmark.
Each checks the binary and archive hashes before recording. The baseline
also uses the installed desktop entry to launch without a Vulkan driver.
Capture the original diagnostic and a frame after restoring graphics.

The test copies `x11/<case-id>/` and `wayland/<case-id>/` into the request
directory only after both sessions succeed. Review the rendered frames,
launch diagnostics, memory and spill totals, timing arrays and raw logs.
Record the baseline and the separate qualification results using the
[manual evidence procedure](coverage/README.md#recording-a-manual-run).
The test never fills in a passing verdict.

## What is measured

- The Linux test preload watches accessibility updates and records numeric
  caret, synthetic row and query positions at successful `wgpuSurfacePresent`
  calls. It uses the monotonic clock. Typing and first-result times start
  before launching the keyboard helper and end when presentation returns.
  Display scanout is outside the measurement. The GPU run rejects a software
  adapter.
- Fresh launch creates an empty profile and requests page-cache eviction for
  only the disposable application bundle. Drivers, system libraries and kernel
  caches remain shared. Five restarts must reopen the saved script. A launch
  without a renderer must report the error, exit with code 2, preserve the
  workspace bytes and allow a clean restart. On a normal launch the window
  must display both columns of `SELECT 42 AS answer, 'compatible' AS status`.
- Typing checks 40 individual keys in each of three documents containing
  1, 3,001 and 100,000 lines. The p95 budgets are 100, 150 and 250 ms.
  Scrolling sends 150 real wheel events at 50 Hz. The grid must
  show at least 90 changed frames and span at least 30 rows. P95 uses the
  nearest-rank method throughout, so restart p95 is the slowest of five.
- Each sustained run opens the bundled sales file and verifies the preview,
  then issues 10 one-million-row and 20 five-million-row queries. Two DuckDB
  threads and a 64 MB pool are confirmed through SQL. Both workloads have
  a 1,000 ms p95 budget to first visible results.
  The first visible row must belong to the new query. Completion includes
  observing the count and bounded preview in autosaved metadata, polled at
  50 ms intervals. RSS uses process high-water marks. Spill uses allocated
  blocks while the complete snapshot is live. The engine probe independently
  validates the first and last pages and 80 cancelled transactions.
- Ten cancellations time the interval from requesting the accessible Cancel
  action through observing its confirmation. The p95 budget is 1,000 ms.
  Cancelling and quitting while a mutation is pending must roll it back,
  preserve the editable script and remove spill files. A private 32 MiB
  ext4 image mounted with fuse2fs exercises real ENOSPC separately during an
  autosave and a query spill. Tests check the prior bytes, close guard, retry,
  rollback, relaunch and persisted result.

## Reference run

2026-12-26, Linux 7.3.10-4-omarchy x86-64, AMD Ryzen AI MAX+ 395
(16 cores, 32 hardware threads), 125 GiB RAM, Btrfs, 1400 × 930,
Blood 0.0.23 (304e45c1) and the official DuckDB 2.0.1 Linux library.
RADV 26.3.1 used a Radeon 8060S. Software rendering used Mesa lavapipe
with LLVM 23.1.5 and four worker threads.
The values below apply to this Linux host only. They do not qualify
macOS, Windows, a minimum hardware configuration or an installed release.

| Window metric | Radeon X11 | Radeon Wayland | Software X11 | Software Wayland | Budget |
| --- | ---: | ---: | ---: | ---: | ---: |
| Fresh launch, ms | 653.17 | 1632.26 | 1111.12 | 1907.04 | ≤ 5000 |
| Restart p95, ms | 623.20 | 1610.22 | 944.36 | 1070.75 | ≤ 2000 |
| Typing, one line p95, ms | 31.67 | 31.77 | 36.00 | 36.43 | ≤ 100 |
| Typing, 3,001 lines p95, ms | 31.53 | 32.57 | 40.89 | 39.46 | ≤ 150 |
| Changed scroll frames | 144 | 150 | 91 | 117 | ≥ 90 |
| Changed frame interval p95, ms | 21.57 | 32.71 | 70.39 | 43.04 | ≤ 75 |
| First visible result p95, ms | 43.51 | 67.38 | 380.15 | 403.59 | ≤ 1000 |
| Completion and autosave p95, ms | 967.08 | 899.33 | 1224.44 | 2135.74 | ≤ 5000 |
| Peak sustained RSS, MiB | 404.94 | 408.79 | 449.56 | 466.58 | < 1024 |
| Max live spill, MiB | 79.09 | 77.62 | 76.19 | 72.62 | > 0 and < 300 |

The engine probe in the Radeon run opened in 388.58 ms, returned 128 rows in
29.76 ms, finished collecting 5,000,000 rows in 420.96 ms, and sought
the last five rows in 192.40 ms. Reading stored results by row number
has since brought the last page to about 2 ms, with a ceiling of 100 ms.
The other ceilings are 1,000, 1,000 and 10,000 ms. Cancellation p95 was 2.91 ms against a 250 ms
ceiling. Peak RSS measured 175.68 MiB and allocated spill 95.06 MiB
against limits of 600 and 300 MiB.

The probe also browses a DuckDB file of 2,000,000 rows and eight columns
with two threads and 64 MB. On this host the first page took 30 ms, the last
4 ms, a sorted page 8 ms, a page in the middle of that sort 90 ms, a column
total 3 ms, a search 480 ms and a total of what it found 4 ms.

The host was shared with other builds. These are complete passing runs,
with limited headroom for software rendering. The software run began
at a one-minute load average of 77.39. Its slowest Wayland query took
1,860.12 ms to first result. Other runs missed budgets.
During concurrent browser capture one GPU restart took 2,215.63 ms.
One software run had a one-line typing p95 of 102.43 ms. Others recorded
55 changed scroll frames or a 77.69 ms p95 interval. Record the workload
and reproduce on an idle host before attributing a regression to a change.
