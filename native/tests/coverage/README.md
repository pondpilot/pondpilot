# Installed parity evidence

Run from `native/` with the locked web dependencies installed at the repository root, Node 24 or newer, Git, uv, Python 3.11 or newer and a disk-backed `TMPDIR`. The complete `just parity` recipe also uses the native setup for the script exchange checks.

`bash native/tests/verifiers.sh` runs the verifier tests as CI does, against the web revision in `native/tests/web-revision`. A new web feature does not affect them. Move the revision when the desktop app and its procedures have caught up.

## Inventory and drift

```sh
just parity
node tests/parity.mjs --list > "$TMPDIR/inventory.json"
```

These development checks discover and validate the inventory. They award zero installed passes. The listing is schema 1 JSON. Every case starts with `status: "untested"` and empty `evidence`. Apply every row to every entry in the top-level `platforms` array.

Each case has a stable `id`, task numbers, `origin`, source reference, fixture, steps, expected outcome, side effects to check and a revision digest. The `state` describes the scenario, including empty, error, denied, interrupted and restored paths. A denied operation can pass when the app refuses it correctly. The `regression` names a related Blood test or designates a manual procedure. `nativeTest` and `bridgeTests` point to supporting regressions. None can substitute for the installed procedure.

| Input | Review responsibility |
| --- | --- |
| `../web-cases.tsv` | Playwright file and full title, expanded generated cases, runtime and conditional skips, and source contracts. The listed web skips still require full native execution. |
| `controls.tsv`, `menus.tsv`, `surfaces.tsv` | Layout, operations, errors and recovery, platform and release checks, actions, flags, providers and hotkeys. |
| `statements.tsv`, `matrix.mjs`, `connectors.mjs` | Executable SQL classifier expectations, formats, conversions, charts, local libraries and real connector fixtures. |
| `editor-actions.tsv`, `editor.mjs` | Conditions and outcomes for each registered binding, SQL overrides and pinned FlowScope and formatter fixtures. |
| `suites.tsv`, `bridge.tsv`, `native.tsv`, `gallery.tsv` | Related web suites, native bridge routines called by their test executables, host-specific runners and visual references. `nativeChecks` distinguishes development, installed and Wine checks. Wine cannot qualify a Windows installation. |
| `duckdb.tsv`, `branch-links.tsv` | Separate DuckDB 2.0.1 deltas through `13fe37d`, including the additional OPFS persistence test. Every changed in-scope file maps directly to a procedure or through `branchSources`. |
| `references.json` | Frozen baseline `b493fea`, reviewed web revision, source and procedure digests, DuckDB branch object identities and inventory groups. |

Discovery runs Playwright in list mode. Changing a spec body, shared fixture, web source, relevant configuration, asset or registered behavior requires review even when titles do not change. The source snapshot includes shared trees conservatively. Excluded AI, Polly and credential-management changes may trigger review but add no execution requirement. Session-only connector authentication, revocation and redaction remain in scope.

Review the shipping web diff against the frozen baseline and `chore/duckdb-2.0`, resolve affected procedures, update the plan index if files changed and inspect a proposed lock outside the checkout. For a new reviewed web revision, supply its full commit as `--propose "$WEB"`. Without an argument this keeps the existing `reviewedWeb` pin. The actual checkout must match that revision's web sources.

```sh
node tests/parity.mjs --propose > "$TMPDIR/references.proposed.json"
diff -u tests/coverage/references.json "$TMPDIR/references.proposed.json"
```

Keep the first 16 hexadecimal characters of the web source SHA-256 in `digest`. Playwright IDs use the same short hash of spec path relative to `tests/integration/`, newline and full title joined by ` / `. Contract IDs use the source path and behavior. Keep descriptive IDs stable when revising a fixture. Accept only reviewed lock changes, then rerun `just parity`. Never refresh the lock automatically. Shallow development checkouts can use the recorded DuckDB objects. Qualification and proposing branch updates require both pinned commits locally. A moved local branch needs explicit reconciliation.

## Executing the procedures

Use isolated workspaces and disposable copies of the specified data. Run both the pinned reference and the installed candidate where the reference applies. Compare typed values, duplicate labels, ordering where guaranteed, file digests, visible and persisted state, cleanup and other tabs. Capture real keyboard, pointer, IME or accessibility input and rendered output for UI work. Preserve independent output readers, event traces, diagnostics and before/after measurements with the case.

Desktop equivalents preserve the user outcome. Use a managed writable database plus checkpoint and restart for OPFS, a single-writer handoff for browser tab takeover, offline installed launch for PWA startup and a reviewed OS open request for a shared link or invalid launch route. Check unsupported mobile targets against the advertised package matrix and resize a supported desktop. Reproduce first launch, release announcements and dismissals with fresh and upgraded state. Test the corresponding host behavior when a flag changes the web engine, proxy, reporting endpoint or asset route.

A registered editor command may have a guard or a higher-priority PondPilot binding. Exercise the recorded focus and provider conditions. Capture both reference and native dispatch for an unavailable web action and verify that other shortcuts still work. A missing native feature alone cannot close a row. In particular, reconcile Ctrl+D and the labeled remote action, disabled Keyboard Shortcuts, documented comparison join choices and public HTTP refusal versus the explicit loopback exception. Record unresolved differences as gaps.

Run connectors only against real local protocol fixtures or authorized test services. An absent account, unsupported library, missing host, unresolved signing policy or absent performance baseline is a blocker with an owner. Keep secrets, private data and sensitive SQL out of logs, screenshots, metadata and exports. Never use a browser profile as a transfer fixture.

## Development runs

```sh
just test-installed-dev "$ARCHIVE" "$OUT"            # everything affected by the latest changes
just test-installed-dev "$ARCHIVE" "$OUT" remote     # one suite
just test-installed-dev "$ARCHIVE" "$OUT" --plan     # list what would run
```

A passing case is reused until the installed files, its procedure or any test file its suite can reach changes. Test edits need no new package. Changed application sources do. Rebuilding an unchanged application keeps earlier results because the version and the bundled source archive are left out of the comparison. An application change affects every case, so name the relevant suites or case IDs while developing.

`remote`, `sql` and `readers` run on X11 only unless `--display both` is given. All other suites use both displays. `--workers` defaults to two. Each run uses its own copy of the sources, so editing the checkout is safe while it is in progress. Keep `OUT` on disk between runs. It holds `receipts.json` and the evidence.

These results are not release evidence and the recorder does not read them. For a release candidate use `just record-installed "$E" "$OUT" "$OPERATOR"`. It runs every suite on both displays and never reuses a result.

## Candidate layout

Choose a persistent evidence directory outside the checkout. Use these exact package aliases for unchanged copies of the original archives. A partial package set supports development. Both Linux sessions must use the same Linux archive.

```text
E/
  packages/
    linux-x86_64.tar.gz
    macos-arm64.zip
    windows-x64.zip
  candidate.json
  linux-wayland.json
  linux-x11.json
  macos-arm64.json
  windows-x64.json
  installed-linux/               optional Ledger, interrupted export and crash recovery results
    linux-x11.json
    linux-wayland.json
    artifacts/<platform>/<case-id>/
  installed-sql/                 same layout for SQL execution
  installed-session/             connection leases and isolation
  installed-formats/             exports and conversions
  installed-<suite>/             additional workflows in procedures.mjs
  artifacts/<platform>/<case-id>/
    input.log
    frame.png
  gallery/                       optional React references
```

The candidate binds the oracle, current source build, full shipping web commit, frozen references and each package's version, archive, binary and embedded source digests. Use a verified full 40-character shipping commit in `WEB`. Its web tree must agree with the reviewed checkout. The package check reads the archive without executing it, verifies the member checksums, required resources, extension pins, executable architecture and exact embedded source files. The three source snapshots legitimately have different contents and versions. Rebuilding, editing the checked inputs or changing the oracle can invalidate evidence. Keep a separate evidence directory per candidate.

```sh
node tests/parity.mjs --candidate "$E" "$WEB" > "$TMPDIR/candidate.json" &&
  mv "$TMPDIR/candidate.json" "$E/candidate.json"
P=linux-x11
node tests/parity.mjs --draft "$E" "$P" > "$TMPDIR/$P.draft.json"
```

Keep drafts outside `E`. Unknown top-level JSON files fail qualification. Fill in `run` with the run identifier and `operator` with the accountable runner. Hash the executable actually launched from the installation and supply that value as `installedSha256`. Record the OS and version in `host.os` beginning with Linux, macOS or Windows, followed by a space and the version. Preserve the draft's `arch` and `display` and supply the actual CPU, GPU and renderer. After execution set `completedAt` to a UTC timestamp ending in `Z`.

Use a native Windows host for `windows-x64`. Cases with `physicalGpu: true` require actual hardware graphics. Keep these blocked on a software-only host. The checker rejects known software-renderer names on those rows. Reviewers must confirm the driver and device from the captured run.

## Recording the installed Linux workflows

After creating `candidate.json`, use the Linux package test prerequisites in `../../packaging/README.md`, plus `grim` and Pillow with XCB support. Set `VK_DRIVER_FILES` to the Mesa lavapipe ICD if needed. Each command installs the trusted candidate in a disposable home and uses isolated X11 and Wayland sessions. The application can reach only the private loopback network. Cache the format reader dependencies before an offline run.

Choose one suite by name or run the complete list below. Set `OPERATOR` to the accountable runner. Keep the same package, source tree and reviewed web revision throughout. The recorder refuses to overwrite a completed suite. An observed failure produces a nonzero exit and a report. An interrupted harness can exit without producing a report. Inspect each failure before deciding whether to rerun.

```sh
node tests/parity.mjs --installed-navigation "$E" "$OPERATOR"

# For a new directory with no recorded suites
node --input-type=module -e '
  import {installedSuites} from "./tests/coverage/procedures.mjs";
  console.log(Object.keys(installedSuites).join("\n"));
' > "$TMPDIR/installed-suites.txt"
while read -r suite; do
  node tests/parity.mjs "--$suite" "$E" "$OPERATOR" || exit 1
done < "$TMPDIR/installed-suites.txt"
node tests/parity.mjs --status "$E"
```

The suite registry in [procedures.mjs](procedures.mjs) owns the case IDs, input generators, batch sizes and host verifiers. Each command uses `just test-installed`, except `installed-formats`, which uses `just test-formats`. The recorder checks the running executable against the package binary. Both displays must finish each batch, uninstall and file-preservation check before the results are recorded. A session records real events and observations. Expected outcomes stay in the host verifier.

| Suite suffix | What to inspect |
| --- | --- |
| `linux` | Ledger import, joins, rollback, chart, comparison, versions, manual reconnect and restart. Cancelled overwrite and process death have independent recovery runs. |
| `sql` | Classifiers, statement and selection boundaries, neighboring writes, transaction rollback, errors, permissions and the resulting catalogs and files. |
| `formats` | Seven export formats, four Parquet codecs, all 91 conversion choices, retries, options and saved previews. Independent readers open the output. |
| `grid` | Typed cells, duplicate columns, range transitions, sorting, filtering, paging, copy and result lifetimes. |
| `sources` | File, folder, workbook and database selection, registration, conflict resolution and refresh. |
| `readers` | Signed and bundled library provenance, missing libraries, recovery and actual reads. |
| `session` | Connection reuse, tab defaults, pending streams, cancellation and failed session replacement. A test-only preload rejects one marked replacement and records lease lifetimes. |
| `library` | Script selection, imports, archives, versions, history and transfers. |
| `workspace` | Startup, handoff, storage faults, interrupted publication, migration, reset and recovery. |
| `access` | Local approvals, path resolution, restricted reads and revocation. |
| `remote` | Service requests to private loopback fixtures, retries, TLS, proxy decisions, redaction, session cleanup and library provenance. |
| `editor` | Editing, multi-selection, SQL analysis, navigation, clipboard, formatting and large documents. |
| `bindings` | Individual keyboard commands, focus guards, precedence and resulting editor state. |
| `chart` | Data, labels, marks, tooltips, layouts, persistence and independent PNG inspection. |
| `clipboard` | Real owners, file transfers, input methods, shaped text and recovery. |
| `navigation` | Spotlight, shortcuts, drag, resize, focus, real portal selection and denial, announcements and screen reader output. |
| `schema` | Catalog scope, keys, links, layouts, refresh and restored graph state. |
| `compare` | Algorithm choice, keys, differences, counts, filters, export, interruption and restart. |
| `settings` | Preferences, themes, onboarding, release notes and the consent and delivery flow against private report fixtures. |

Use the system Python with the AT-SPI typelibs. The portal scenarios require an operational GTK portal backend and private D-Bus. Clipboard and editor scenarios use Fcitx 5 with the requested input methods. Navigation needs Orca and a functioning speech test driver. Set `POND_NAVIGATION_ORCA_ROOT` to the absolute root of an extracted distribution with its `usr/` tree when Orca is supplied privately. FUSE, fuse2fs and mkfs.ext4 are required for the real disk-full cases. Prepare the pinned reader dependencies in the uv cache. Use the DuckDB 2.0.1 CLI for current fixtures and retain the pinned 1.5.2 binary and Quack artifacts for the legacy probe. Only the isolated remote fixture namespace receives its local CA.

The status report groups successful and failed IDs by suite. Reopening a report checks all evidence hashes and recomputes automated outcomes. Keep automated cases `untested` or omitted in separate manual Linux reports. The private software displays cannot qualify physical GPU behavior. Use the [hardware benchmark](../performance.md) for separate GPU evidence. Live MotherDuck cases, physical display changes, clean builds, release verification and other manual rows still require independent evidence.

## Recording a manual run

In `artifacts/<platform>/<case-id>/` provide `input.log` and `frame.png` for each visual procedure. For cases whose `required` is `["log"]` provide `run.log` with commands, actual output and exit status instead. Use nonempty regular files with simple filenames, no links or subdirectories. The frame must be a complete nonblank 8-bit, noninterlaced RGB or RGBA PNG. Add other files for intermediate states, independent readers, accessibility, timings, signatures, measurements and generated artifacts as the procedure requires.

The first line of the required log is one UTF-8 JSON object followed by a newline. The runner can call `traceHeader(report, row)` from `./tests/coverage/evidence.mjs` before capturing the actual event or command trace. It returns the following fields.

```js
{
  id: row.id,
  revision: row.revision,
  platform: report.platform,
  run: report.run,
  installedSha256: report.installedSha256,
  packageSha256: report.package.sha256
}
```

Record the actual, case-specific trace **after** the header. Include timings and the executed input sequence, the observed target and relevant results. A repeated log body is rejected even if its header changes. Never reuse a gallery image as a native frame.

In the working draft leave unrun cases `untested`. Set `failed`, `partial`, `skipped` or `blocked` with a substantive `reason` including reproduction details. A blocked row also needs `owner`. Set `passed` only after checking the complete outcome and side effects against the installed candidate. Supply `observed` and `effects` with concrete results in your own words. Do not copy expected text or supply an `evidence` field. Keep this editable draft for subsequent recordings. The recorder validates it and adds SHA-256 digests of the actual files.

```sh
node tests/parity.mjs --record "$E" "$P" < "$TMPDIR/$P.draft.json" > "$TMPDIR/$P.recorded.json" &&
  mv "$TMPDIR/$P.recorded.json" "$E/$P.json"
node tests/parity.mjs --status "$E"
node tests/parity.mjs --release "$E"
```

`--status` checks existing records and reports gaps, including omitted cases and missing targets. Invalid or stale evidence is an error even in development. `--release` additionally requires all four installed target reports and zero gaps. It never publishes anything. A successful validation proves the supplied records are complete and internally consistent. An independent reviewer must still inspect the execution, signatures, measurements, trace and image contents and confirm the observations.

### Linux installation and upgrade evidence

Use two distinct trusted archives with adjacent `.sha256` files. Point `ARCHIVE` at the original candidate archive and `PREVIOUS` at an earlier release that supports saved comparisons. Keep these sidecar files outside the evidence directory, where only the archive itself belongs in `packages/`. Prepare one draft per display as above. Use the same run ID for every manual case within a platform report. Set `DRAFTS` to the directory holding the two drafts and `OUT` to a fresh absolute directory on persistent storage.

```sh
mkdir "$OUT"
node --input-type=module - "$DRAFTS" > "$OUT/request.json" <<'JS'
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { traceHeader } from './tests/coverage/evidence.mjs';
const ids = ['fresh', 'rejected', 'association', 'prototype', 'upgrade', 'rollback', 'uninstall'];
const request = {};
for (const mode of ['x11', 'wayland']) {
  const draft = JSON.parse(readFileSync(join(process.argv[2], 'linux-' + mode + '.draft.json')));
  if (!draft.run) throw Error('Assign a run ID to the draft');
  draft.installedSha256 = draft.package.binary;
  request[mode] = Object.fromEntries(ids.map(name => {
    const id = 'release.' + name;
    return [id, traceHeader(draft, draft.cases.find(row => row.id === id))];
  }));
}
console.log(JSON.stringify(request));
JS
just --tempdir "$TMPDIR" test-lifecycle "$ARCHIVE" "$PREVIOUS" "$OUT"
```

The test validates the installed binary against the requested hash. It runs in disposable offline desktops and interrupts activation both before and after the atomic rename. Check the reported binaries at both restart boundaries, the data and export hashes, migrated script bindings, comparison snapshots, desktop defaults and removal results. Review the raw logs and frames in `$OUT/{x11,wayland}/` before copying each case to its platform's manual evidence directory. Apply the recording procedure above to supply the verdicts. Keep the complete terminal output alongside the drafts.

## Supporting visual references

The full React capture command runs the reference browser suite and needs a fresh destination.

```sh
just reference "$E/gallery"
node tests/parity.mjs --gallery "$E/gallery"
```

`--gallery` reads existing PNG and JSON pairs without launching a browser. It checks the recorded controls, traces and values against `gallery/web.json` and their case mappings. A supplied `capture.json` must contain the current `webDigest()` value in `sources` and the exact flat filename-to-SHA-256 map in `files`. A legacy directory without a manifest reports `capture: null` and has no verified source pin.

The supported viewport sizes are 850×550, 1180×768 and 1440×900 in light and dark themes. The result lists missing captures and shared frame hashes with `supportingOnly: true`. When these references are in `E/gallery/`, the candidate checks also reject matching web frame digests as native proof. A scene may show a control before submission or only one state of a procedure. Even the complete web gallery cannot qualify any installed target.
