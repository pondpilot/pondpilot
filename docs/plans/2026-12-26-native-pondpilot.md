# Plan: Full PondPilot parity in Blood UI

Ship one native desktop product with every supported PondPilot workflow. Use Blood for the application and Blood UI for all surfaces, including the editor, charts and diagrams. Keep native DuckDB and FlowScope. Keep the web product operational and use it as the behavioral reference throughout the port.

**Scope amendment** Task 17, Polly, external AI providers and credential management are excluded. Remote data sources remain in scope with ephemeral authentication. Original task numbers are retained for traceability.

**Release rule** Every user-visible behavior has a native implementation and passing evidence on every target. Missing features, partial implementations, skipped cases, unavailable extensions and untested platforms block parity. Task order describes dependencies only. There is no reduced-scope release.

## Verification status

The [coverage inventory](../../native/tests/coverage/README.md) tracks 1,164 behaviors per target. The 19 installed Linux suites cover 1,133 distinct IDs per display. The remaining 31 require additional hardware, integration or release evidence. A registered procedure earns a pass only after its recorded observations and side effects match the contract. Use `node tests/parity.mjs --status "$E"` for the actual counts and `--release "$E"` for the zero-gap check.

The [UI state gallery](../../native/gallery/README.md) exercises 95 native scenes across three window sizes and both themes. The 53 scenes with React counterparts also have web reference frames. Run the desktop workflows separately for input, persistence, platform services and rendered outputs.

All current validation runs on Linux. A Windows cross-build under Wine supplies diagnostic evidence only. Native Windows hardware and Apple Silicon with Metal require separate qualification. Keep macOS testing deferred. The Linux package uses protocol 3 for Quack. Servers on protocol 1 (DuckDB 1.5.x) are out of scope by decision of 2026-12-28. `just test-motherduck` checks the MotherDuck connector against the real service. The offline installed suites cannot run its cases, so they still need separate evidence.

## Reference and decisions

- Start from web commit `b493fea` in this worktree. Track the DuckDB 2.0.1 changes through `13fe37d` on `chore/duckdb-2.0` separately, including managed views, MotherDuck, streaming and persistence. Reconcile against the shipping web commit before declaring parity. Keep fixes and features added during the port in scope.
- Target Linux x86-64 on Wayland and X11, macOS on Apple Silicon and Windows x64. This is a proposed desktop support matrix. Confirm minimum OS, CPU and GPU requirements through actual installs. Blood 0.0.23 has experimental Windows support. On Linux, exercise both isolated software Vulkan sessions and a real GPU.
- Preserve product behavior, data fidelity, keyboard workflows, accessibility and visual hierarchy. Use desktop implementations of browser services. For example, an offline installation covers PWA offline startup and an OS lock and handoff cover browser tab takeover. Record and test the same user outcome for each substitution.
- Keep original files read-only. Allow writes in the managed PondPilot database and user-directed exports. Match the web contract for remote operations. Imported scripts and restored state never execute SQL automatically.
- Dependencies to resolve early include Blood host capabilities and toolchain stability, native extension availability and redistribution rights, authenticated test environments, desktop support for reporting endpoints, and signing identities. Record the owner and reproduction for each blocker. Fix upstream or supply a maintained native implementation where necessary.
- Open product decisions concern the supported hardware floor, package/update channels and whether to add a one-step browser workspace transfer. Existing SQL, ZIP, database and shared-link workflows are required regardless. Assume explicit user-driven transfer and credential re-entry. Never read browser profiles directly.

## Architecture and order

The original prototype stored one path per tab, used one active grid and opened a database for each query. Keep the prototype JSON migration test as a regression case for per-script file bindings and recovery.

Use one workspace owner, one shared DuckDB instance per open workspace, session connections per script tab, and separately scheduled background reads. Keep UI state and policy in Blood. Limit C to DuckDB resource ownership, worker synchronization and necessary platform bindings. Exchange owned values and opaque handles with explicit lifetimes. A tab, a script, a source and a result each need a distinct identity.

1. Establish evidence and prove the high-risk platform paths in Tasks 1–2.
2. Build persistence, access controls, session ownership and source registration in Tasks 3–6. Exercise two files and two tabs together before expanding SQL.
3. Complete execution, result handling, navigation, editing and script management in Tasks 7–11. Editor feasibility starts in Task 2.
4. Build all consumers of those contracts in Tasks 12–16. Probe connectors in Task 2 so an unavailable extension is discovered early.
5. Run the complete product qualification in Task 18. Apply the same checks incrementally as each workflow lands.

## Validation Commands

Run from the repository root with a disk-backed task `TMPDIR`. Use an isolated state directory and disposable copies of database fixtures. The commands below exist today. Add native UI, portability and parity checks to the native recipes as they become available.

- `(cd native && just test-duckdb)` runs focused C integration tests.
- `(cd native && just check)` runs bridge tests, Blood tests, checking, lint and build.
- `(cd native && XDG_STATE_HOME="$(mktemp -d "$TMPDIR/pondpilot-state.XXXXXXXX")" just run ../docs/sample-data/regional_sales_metrics_2024.csv)` starts a Linux interaction check. Remove the disposable state after closing.
- `yarn typecheck`, `yarn lint`, `yarn test:unit` and `yarn test:component` check the reference and any shared or web changes.
- `yarn build:test && yarn test:no-build tests/integration/script/per-tab-session.spec.ts` exercises a focused reference workflow. Substitute the relevant spec for other tasks.
- `yarn test:all` runs the full web baseline. Use the configured Playwright browser and the DuckDB CLI matching that revision's fixtures. The baseline at `b493fea` needs CLI 1.5.2 for compatible database files. Also exercise native 2.0.1 fixtures separately.
- `RUN_QUACK_E2E=true yarn test:e2e:quack:no-build` after the test build exercises the dedicated Quack cases with their server prerequisites. Confirm actual execution in the output.

The current reference has five expired skip reviews blocking `yarn lint`. Resolve each in the reference test process, retain the original assertions and cover the intended behaviors natively. A green web test proves only the reference side.

### Task 1: Establish the parity inventory and test oracle

Start with the coverage index below, `src/models`, `src/pages/settings-page/settings.config.ts`, menus, hotkeys, controllers, feature flags, release notes and the unit and component suites. Expand the 48 in-scope integration spec files into individual behaviors.

- [x] Add a versioned parity checklist under `native/tests`. Give each behavior a stable ID, web source and revision, fixture, steps, expected output and side effects, native test or manual procedure, platform, status and evidence. Include empty, error, permission, interrupted and restored states.
- [ ] Expand parameterized tests, skipped tests and controls without tests. Record browser-specific equivalents explicitly. Compare implementation and documented promises where they disagree and resolve each discrepancy before closing the row.
- [ ] Reuse sample data and deterministic SQL fixtures across both apps. Compare values, types, duplicate names, ordering where guaranteed, selected state, persisted state and generated files. Capture actual native input and rendering for UI behavior. Keep native automation independent of the browser DOM.
- [x] Add a check that detects new or changed web cases, feature registrations, missing evidence and stale revisions. Prove it rejects an unmapped case and a skipped native run. Track work in progress separately from the final zero-gap check.

### Task 2: Prove Blood UI, native libraries and distribution on each target

Use `native/setup.sh`, `native/app/package.blood`, `native/package.lock`, `native/justfile` and the actual pinned UI and FlowScope sources. Begin immediately alongside the inventory.

- [ ] Reproduce a clean build on each target. Replace host-specific compiler paths, Linux-only process and thread assumptions, Zenity dependency and relative sample paths with packaged resources and tested host bindings. Pin and verify all artifacts. Track the local UI manifest workaround against the upstream release.
- [ ] Exercise text shaping, grapheme hit testing, IME composition, clipboard text and images, drag and drop, native dialogs, accessibility, display scaling, focus and GPU rendering in the actual app. Prove a long editable document, wide grid, chart and draggable graph. Record missing host APIs and implement or upstream them.
- [ ] For each target load and query real fixtures through the required native libraries for JSON, Parquet, Excel, ReadStat, HTTP/S3, Iceberg, DuckLake, Quack and MotherDuck. Record version, ABI, license, signing, install method and offline availability. Verify desktop auth with the intended services prior to building complete dialogs.
- [ ] Measure cold and warm launch, typing latency, scroll frame times, first results, cancel latency, peak memory and spill on defined hardware and datasets. Record reproducible reference values and regression thresholds before optimizing. Recheck on actual GPUs and with a missing renderer.

### Task 3: Make workspace state durable and recoverable

Follow `src/models/persisted-store.ts`, `src/models/tab.ts`, `src/store/restore.ts` and `src/features/duckdb-persistence-context`. Build on Task 1.

- [ ] Separate app metadata from the user-queryable, writable PondPilot database. Version metadata, preserve stable IDs and migrate the prototype JSON with a backup. Preserve each old script's binding to `data` even when two scripts used different files.
- [ ] Persist scripts, versions, sources, session defaults, comparisons, recent access, preferences, layout, active/preview tab order, view state and bounded stale previews. Autosave atomically, flush on exit and reconcile unfinished operations on startup. Keep credentials outside this store.
- [ ] Implement single-writer locking, explicit takeover, safe handoff, stale-lock recovery, database size/status, checkpointing, clear database and clear app data with distinct confirmations. Preserve input files and unrelated workspaces.
- [ ] Kill the app during edit, save, migration and database commit. Test two instances, disk full, corrupt or newer metadata, unavailable paths and a clean restart. Recover acknowledged writes and preserve unreadable state without overwriting it.

### Task 4: Preserve file and network access boundaries

Use `native/app/duck.c`, `src/utils/editor/sql.ts`, `src/services/secret-store.ts` and Task 2 results.

- [ ] Prove how to add and revoke approved paths while live connections exist. The existing locked DuckDB configuration is per run. Test DuckDB's actual runtime controls and use a restricted native worker with OS enforcement where the engine cannot maintain the required limits. Do not unlock arbitrary filesystem or network access for user SQL.
- [ ] Separate user SQL from app-controlled attach, extension loading, export and network operations. Use read-only file handles and attachments, validated identifiers and bound values. Protect managed views and private state. Restrict extension loading to vetted artifacts.
- [ ] Use maintained TLS libraries. Keep connector authentication in memory for the current session only. Redact credential-bearing SQL, URLs, errors, history and reports. Surface any loss of replayability explicitly.
- [ ] Test grants, revocation, closed sources, invalid certificates, offline startup and denied operations with disposable files and test credentials. Verify source bytes remain identical and secrets stay out of metadata, logs and exports.

### Task 5: Give each tab a live session and cancellable work

Replace the global busy guard in `native/app/main.blood` and per-run ownership in `duck.c` and `grid.blood`. Follow `src/services/duckdb-pool` and `tests/integration/script/per-tab-session.spec.ts`. Requires Tasks 3–4.

- [ ] Keep one connection owner per live script session. Serialize work on it, reserve background capacity and coordinate shared catalog mutations. Address jobs by tab and generation. Cancel and release readers before reusing or closing connections. Discard late completions.
- [ ] Preserve temp objects, variables, catalog, schema and full search path across tab switches. Persist only replayable defaults. Implement catalog/schema selectors, safe eviction under pressure, the transient badge and recovery when a catalog disappears.
- [ ] Run different temp tables with the same name in two tabs. Cancel one running query while navigating the other, refresh metadata, rerun with a reader open, evict idle sessions and quit under load. Verify isolation, rollback, cleanup and no hung UI under sanitizers.

### Task 6: Complete the local source wizard and explorer

Use `src/models/file-system.ts`, `src/controllers/file-system`, `src/controllers/db`, `src/features/datasource-wizard` and `data-explorer`. Requires Tasks 4–5.

- [ ] Add files, folders, multi-select, drag and drop, clipboard CSV/JSON with preview and header choices, and command-line open. Match ignored directories, collision handling, aliasing, quoted names, hierarchy, filtering, column details, recency and context actions.
- [ ] Register CSV, TSV, JSON, Parquet, every XLSX sheet, DuckDB databases with schemas, tables and views, and ReadStat DTA, SAS7BDAT, XPT, SAV, ZSAV and POR. Retain prototype DB paths. Remove silent 1,024-object limits through lazy loading.
- [ ] Reconcile changes, moves, missing permissions, deletion and replacement, including sheet and schema changes. Match CSV diagnostics, long-line handling and repair options. Roll back failed attach, rename, detach or remove operations across engine and UI state.
- [ ] Open every format, join two files and a database, rename an alias, replace a source while a result is open, restart, relink and repeat. Compare metadata and row values against reference fixtures and verify no original changed.

### Task 7: Match script execution and failure semantics

Use `src/features/tab-view/views/script-tab-view.tsx`, `src/utils/editor/sql.ts` and `src/utils/editor/statement-parser.ts`. Requires Tasks 5–6.

- [ ] Execute the entire script, selection or statement under the caret. Use FlowScope for source spans and DuckDB for execution. Match allowed statements, rejected operations, managed-view protections, session variables, USE, SET, DDL, DML, ATTACH, DETACH and secret handling. Cover each entry of the actual statement classifications.
- [ ] Match transaction grouping, the commit boundary before USE, rollback on errors, validation of the final result statement, non-result completion, metadata refresh and session readback. Preserve statement number, line, selection offset, duration, error detail and cancellation state.
- [ ] Compare database side effects as well as outputs for successful, failed and interrupted batches, with quoted semicolons, comments, Unicode, invalid final statements and failures on both sides of USE. Prove result refresh cannot repeat mutations.

### Task 8: Deliver the complete typed result grid

Use `src/models/data-adapter.ts`, `src/components/table`, `src/features/tab-view` and `native/app/{grid,results}.blood`. Requires Task 7.

- [ ] Return typed chunks with stable column IDs and original display labels. Support bounded streaming, backpressure, cancellation, progress, estimated and exact counts, empty results, partial reads and stale previews. Allow first paint before a full count. Use disk-backed snapshots when stable replay is needed. Release them on replacement, failure and close.
- [ ] Virtualize both axes. Match paging, column resize and persistence, scrolling, truncation and tooltip behavior, typed multi-column sort, refresh, selection reset and summaries for count, sum, average, min and max. Preserve prototype filtering. Keep NULL distinct from empty strings and preserve decimals, wide integers, time zones, binary and nested values.
- [ ] Match keyboard and pointer selection of cells, rows, columns and ranges, modifier selection, selection aggregates and full-table copy with headers. Respect editor focus. Remove prototype limits on width, cell size and copied rows. Report real platform limits without truncating successful copies.
- [ ] Test duplicate headings, schema changes, multi-page copies, very wide data, long cells and million-row sources. Verify summaries, charts, export and cancellation leave the grid on the correct page and memory stays within the measured budget.

### Task 9: Complete navigation, settings and desktop interaction

Use `src/components/layout`, `src/components/spotlight`, `src/features/tabs-pane`, `src/pages/settings-page`, `native/app/view.blood` and `styles.blood`. Requires Tasks 2–3. Wire each feature as it lands.

- [ ] Implement the resizable explorer, editor and results layout, all four tab types, preview and permanent tabs, reorder, context menus, close variants, keyboard navigation, focus restoration, Spotlight actions and recent-item ranking. Reconcile shortcut conflicts with the web commands on each platform.
- [ ] Match light, dark and system appearance, all settings sections, start guide, onboarding, samples, release notes, notifications, progress, tab and app error recovery, bug reporting with review and consent, and help links. Preserve dismissal state and offline behavior.
- [ ] Test keyboard-only operation, scaling, high contrast, accessible names, screen reader announcements, IME and focus across popovers and dialogs. Compare representative layouts, text density, iconography and interaction states with the web app. Exercise invalid launch targets and supported window sizes.

### Task 10: Replace the prototype editor with a full Blood UI SQL editor

Start the text work after Task 2. Integrate Tasks 6–9. Use `native/app/editor.blood`, `sql_view.blood`, `src/features/editor`, `src/features/script-editor` and `src/store/editor-preferences.ts`.

- [ ] Inventory enabled Monaco commands and keybindings, including built-in actions. Implement a resizable virtualized document, precise shaped-text hit testing, selections and multiple cursors, undo groups, line numbers, indentation, comments, bracket matching, wrapping, folding, minimap, search/replace, navigation, font preferences and clipboard behavior.
- [ ] Integrate automatic and manual FlowScope suggestions, schema and alias context, functions, uppercase keywords, signature help, hover, highlighting, formatting and format-on-run. Update diagnostics asynchronously by document and catalog revision. Support severity, disabled rules, context actions, Fix and Fix All with undo.
- [ ] Compare the exact pinned native FlowScope revision with the web package on PondPilot SQL fixtures. Check completion edits, lint ranges and severity, malformed SQL, CTEs, quoted identifiers, non-ASCII offsets and stale requests. Exercise large pasted documents, composition, drag selection and all run modes using real input.

### Task 11: Preserve scripts, history, sharing and transfer

Use `src/controllers/{sql-script,script-version}`, `src/features/{script-explorer,script-import}`, `src/consts/version-history.ts` and the persisted store. Requires Tasks 3, 9 and 10.

- [ ] Match create, rename, duplicate, select, multi-select, delete, import, export and explorer actions. Keep scripts independent of open tabs. Implement debounced autosave, manual, named, automatic and run versions, metadata, retention, grouped history, diff view, restore and close behavior.
- [ ] Preserve SQL file encoding, all-query ZIP export and shared-script URLs in both directions. Match duplicate naming, malformed-input feedback and privacy notices. Implement approved workspace transfer with explicit file relinking if selected. Keep the source workspace intact.
- [ ] Test a web-to-native and native-to-web round trip using real script links, SQL files and exported queries. Restore a historical version, interrupt autosave, close a tab mid-diff and verify contents and history after restart.

### Task 12: Finish export and conversion

Follow `src/models/export-format-registry.ts`, `src/models/export-options.ts`, `src/utils/export-data.ts` and `src/features/tab-view/hooks`. Requires Tasks 6, 8 and 9.

- [ ] Implement quick export, the full options dialog and Convert To from files and database objects. Cover CSV and TSV headers and delimiters, XLSX sheets, SQL schema and type options, XML element names, Markdown styles and alignment, and all four Parquet compression choices.
- [ ] Export the full requested result with correct ordering, escaping, types, NULLs and filenames. Stream to a private temporary sibling, confirm replacements and finalize atomically. Avoid clobbering an input. Handle cancellation, disk exhaustion and format limits.
- [ ] Reopen outputs with independent readers, execute generated SQL in a disposable database and compare Markdown and XML against fixtures. Test data larger than the visible grid and a cancelled overwrite that leaves the previous file intact.

### Task 13: Deliver charts and image output

Use `src/models/chart.ts` and `src/features/chart-view`. Requires Tasks 8–9.

- [ ] Implement bar, horizontal bar, stacked bar, line, area, scatter and pie using Blood UI drawing. Match column suggestions, aggregation, grouping, X/Y sorting, labels, legends, colors, tooltips, pie grouping, data limits, synchronized small multiples, fullscreen and saved configuration.
- [ ] Aggregate against the full result. Copy and save PNGs with correct scale, labels and backgrounds. Compare series against reference values and inspect image output for every chart family, including empty, NULL-heavy and high-cardinality data. Switch back to a partially read table and continue paging.

### Task 14: Deliver schema exploration

Use `src/features/schema-browser` and `src/models/tab.ts`. Requires Tasks 6 and 9.

- [ ] Support all sources, folder, file, database, schema and selected-object scopes, including multi-database catalogs. Match keys, types, relationships, graph navigation, horizontal and vertical layout, pan, zoom, minimap, refresh, warnings and tab restoration.
- [ ] Compare nodes and edges for cycles, disconnected tables, identical names across catalogs and missing metadata. Navigate a large schema, update a source externally, refresh and verify the layout and selected scope.

### Task 15: Deliver data comparison

Use `src/models/comparison.ts`, `src/controllers/comparison` and `src/features/comparison/algorithms`. Requires Tasks 6–9.

- [ ] Support file, table and query inputs, key detection, compound keys, mapped and excluded columns, schema differences, common and independent filters, strict and coerced comparisons and difference-only views. Match the actual algorithm registry, including auto selection, join, hash buckets and sampling. Reconcile documented join choices with the exposed UI.
- [ ] Match counts, added, removed, modified and unchanged rows, side-by-side detail, progress, cancellation, refresh, export and saved configuration. Mark sampled results clearly. Recreate missing temporary results only through a safe user action.
- [ ] Compare known answers for NULLs, duplicates, skew, mismatched types, renamed columns and large inputs. Exercise each algorithm, interrupt a run and reopen a saved comparison. Verify cleanup and the integrity of source data.

### Task 16: Deliver every remote connection

Use `src/models/data-source.ts`, `src/features/datasource-wizard`, `src/utils/remote-database.ts`, `src/utils/quack.ts` and `src/utils/motherduck.ts`. Requires Tasks 2, 4–9. Apply Tasks 12–15 to remote sources as well.

- [ ] Implement wizard navigation, metadata, alias validation, connection tests, credential prompts and reconnection for HTTP/HTTPS, S3-compatible storage and custom endpoints. Preserve direct and configured proxy workflows, including automatic and manual behavior where applicable. Never silently forward credentials to a proxy.
- [ ] Implement Iceberg REST with anonymous, OAuth2, bearer and SigV4 modes, Glue and S3 Tables settings, DuckLake catalogs, Quack servers and MotherDuck tokens with multi-database browsing. Match SQL attach/detach, discovery, search, refresh, disconnect and session restoration.
- [ ] Run real local protocol servers or authorized service test accounts for each connector and auth mode on each target. Exercise joins, comparison, export, token refresh, denied access, timeout, cancel, offline restart and successful reconnect. Inspect the resulting catalog and error state. Missing service access leaves the case open.

### Task 18: Qualify the complete installed product

Requires all previous tasks. Use `native/justfile`, `native/README.md`, CI and the Task 1 checklist.

- [ ] Produce versioned desktop packages with verified dependencies, icons, associations, bundled samples, license notices and required signing or notarization. Exercise clean install without a compiler, offline startup, upgrade from the prototype and previous package, rollback, uninstall and preservation of user data.
- [ ] Run a complete workflow on each installed target. Import local files and a database, attach a remote catalog, join in isolated tabs, diagnose a failed batch, save a version, chart and compare results, export, restart, restore and reconnect. Check that original data and unrelated sessions remain intact.
- [ ] Re-run native and web gates, platform input and accessibility tests, sanitizer builds, sustained work under memory and disk pressure, crash recovery and performance comparisons against Task 2. Investigate every unexpected failure and regression.
- [ ] Diff the release web revision against Task 1, incorporate remaining changes and assemble the evidence alongside the release candidate for review. Require zero missing, partial, skipped, blocked, failed or stale behaviors on the target matrix. Keep release publication a separate decision.

## Reference coverage index

Each entry names a file under `tests/integration` at `b493fea` with the `.spec.ts` suffix omitted. The task owns the first native counterpart. Other tasks also use these scenarios for integration checks. Add `startup/opfs-persistence` from the DuckDB 2.0 branch to Task 3 when reconciling that revision.

| Task | Workflow | Reference specs |
| --- | --- | --- |
| 3 | Workspace ownership and startup | `startup/core-ready`, `tab-coordination/take-over` |
| 5 | Session isolation and restore | `script/per-tab-session` |
| 6 | Explorer and registration | `data-explorer/file-columns`, `data-explorer/filtering`, `data-explorer/startup-metadata`, `data-explorer/unified-explorer`, `db-explorer/db-explorer`, `file-explorer/drag-drop`, `file-explorer/file-explorer` |
| 6 | Import, repair and clipboard | `datasource-wizard/clipboard-import`, `file-import-export/add-files`, `file-import-export/csv-error-handling`, `file-import-export/csv-large-line`, `file-import-export/readstat`, `file-import-export/schema-change-fix` |
| 7 | Script execution | `script/script-execution`, `script/variable-support` |
| 8 | Grid and clipboard | `data-viewer/copy-data`, `data-viewer/data-display`, `data-viewer/pagination`, `data-viewer/table-layout` |
| 9 | Navigation and preferences | `content-view/tab-navigation`, `settings/settings`, `spotlight/spotlight`, `spotlight/tab-management` |
| 9 | First launch, updates and recovery | `bug-report-modal/bug-report-modal`, `error-fallback`, `onboarding/onboarding`, `start-guide/start-guide`, `whats-new-modal/whats-new-modal` |
| 9, 18 | Desktop support and invalid launch targets | `desktop-only/desktop-only`, `webkit/404` |
| 10 | Editor and diagnostics | `script/script-editor`, `settings/lint-settings` |
| 11 | Script library and history | `script/script-explorer`, `script/script-sharing`, `script/script-version-history`, `script/script-version-tab-close` |
| 12 | Export and conversion | `data-viewer/export`, `file-import-export/convert-to`, `file-import-export/export` |
| 13 | Charts | `data-viewer/chart-view` |
| 14 | Schema diagram | `schema-browser/schema-browser` |
| 15 | Comparison | `comparison/comparison` |
| 16 | Remote sources | `datasource-wizard/datasource-wizard`, `datasource-wizard/quack-local-duckdb`, `datasource-wizard/quack` |
