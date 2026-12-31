# PondPilot React gallery

Run from the repository root with Node 24 or newer and a disk-backed temporary directory.
Install the pinned web dependencies, browser and DuckDB modules once on a connected machine.

```sh
yarn install --immutable
yarn playwright install --only-shell chromium
yarn cache:test-modules
```

Capture the reference offline in a fresh output directory.

```sh
node scripts/cache-online-modules.mjs --offline
out=$(mktemp -d "${TMPDIR:?}/pondpilot-react.XXXXXXXX")
node native/gallery/reference.mjs --out "$out"
```

Use a subset while working on one feature.

```sh
node native/gallery/reference.mjs --out "$out" --scenes editor,results,query-error --widths 850,1180 --themes dark
```

The runner builds the React app in memory using the Vite integration-test configuration.
It uses isolated Chromium contexts. Playwright fulfills requests from that build, local public
assets and the checksum-verified module cache. The font stylesheet uses the same offline
fallback as the integration suite. The file-picker fixture returns real file handles from
origin-private storage. Each scene starts with an empty workspace.

## Reading the captures

[web.json](./web.json) lists each scene's ordered UI actions, required controls and expected
results. The runner reads the UI after replaying those actions and checks the observed evidence.
It fails on missing controls, fully clipped controls, incorrect results, uncaught page errors,
unmapped requests or a frame that fails to stabilize. Treat a failed run as incomplete.

Each successful scene produces a full viewport PNG at device scale 1 and a JSON record with
the same basename. The default matrix covers 1440 × 900, 1180 × 768 and 850 × 550 in light
and dark themes. Controls use the intersection of the rendered element and its scroll ports,
in CSS pixels. The role and label fields identify the equivalent desktop action. The rawRole
and rawLabel fields preserve the browser element's role and label or displayed text before
mapping. Some icon buttons have no accessible label in React. Text rendering varies with the
host fonts, and the comparison view shows the real elapsed query time.

- The start guide's add-data action opens the file picker. The add-data scene opens the full
  source wizard from the explorer.
- Settings uses Home to exit on compact screens. The chart's Table radio returns to the grid.
- The grid-filter case runs a SQL predicate on the regional sales fixture. Grid sorting and
  selection use header and row clicks.
- The selection case runs the first of two SQL statements with the keyboard. Autocomplete
  checks Monaco's suggestion for the imported table.
- Clipboard preview supplies the same CSV through a local clipboard reader. Remote source
  setup checks the proposed alias and read-only mode without connecting to a server.
- The export cases check format-specific fields and the proposed filename before saving.
  The confirmation cases for clearing data and history stop at the prompt.
- Comparison uses two temporary CSVs with a shared id key and checks the added, removed and
  modified counts. Filtering the table to one id verifies both versions of the changed cell.
  Schema uses two real tables and checks their foreign-key edge.
