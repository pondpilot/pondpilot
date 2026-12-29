# Reviewing PondPilot UI states

Start with the mosaic. Select a screen to inspect the native frame, its
input targets and the matching React view where one exists. Filter by
screen, theme or failure, scrub the sequence, or play it at 1, 4 or 10
views per second. Each step is a separate captured state. Playback speed
does not measure rendering latency.

## Capture

Run from `native/` with the [desktop toolchain](../README.md), a working
offscreen GPU backend, system Python with Pillow, uv, Node 24 and the
repository's locked web dependencies. Use disk-backed temporary storage
with several GiB free. Choose new directories for each capture and report.

```sh
out=$(mktemp -d "${TMPDIR:?}/pondpilot-states.XXXXXXXX")
just --tempdir "$TMPDIR" test-states
just --tempdir "$TMPDIR" gallery "$out/native" --inputs
uv run --offline --no-project --python /usr/bin/python python -B \
    gallery/check.py "$out/native" --report "$out/review"
```

Open `review/index.html` locally. Keep the report directory together when
moving it. The viewer needs no server or network connection. Omit
`--inputs` for a smaller set of full frames and control observations.
With it, the viewer can also show the actual rest, hover, pointer-down
and keyboard-focus pixels for each applicable control. Each sample covers
192 × 48 pixels around the tested point. For wide, single-line controls,
the viewer also shows the visible row from the original frame at rest.
This keeps left-aligned labels and switches visible when the pointer
lands in the middle of the row.

## Compare

Follow the [React reference setup](web.md) to populate the offline cache.
The default matrix uses 850 × 550, 1180 × 768 and 1440 × 900 in both themes.

```sh
just --tempdir "$TMPDIR" reference "$out/web"
just --tempdir "$TMPDIR" compare-states "$out/native" "$out/web" "$out/paired"
```

To compare against an earlier reviewed capture, set `baseline` to that
capture directory. Use the original data, including its manifest and input
tiles. A second capture of unchanged code checks reproducibility. An older
build checks for regressions across changes.

```sh
uv run --offline --no-project --python /usr/bin/python python -B \
    gallery/check.py "$out/native" --web "$out/web" --baseline "$baseline" \
    --report "$out/compared"
node gallery/review.test.mjs "$out/compared"
```

## Every state of a screen

The gallery shows chosen states. To look for the ones nobody thought of,
list the properties of a screen in [states.json](states.json), such as the
number of rows, the kind of selection or the width of the window. The
[generator](states.mjs) combines them so that every pair of values occurs at
least once. `--full` takes every combination of the named screens.

```sh
just ui-states "$out/before" --web
# change the UI of either app
just ui-states "$out/after" --web --baseline "$out/before"
```

Open `after/index.html`. It lists the states that break a rule first, then
the changed ones with both pictures and the difference. States that both
apps know stand side by side. Add a screen such as `history` to draw only
that one. Leave out `--web` for the native app alone, or use `--only-web`
for a change to the React app.

The [native half](../app/state_matrix_tests.blood) checks in every state that
the texts of a bar take one line, do not overlap and end inside it, and runs
Blood's own layout and contrast checks. The [React half](web-states.mjs)
reports page errors and controls outside of the window. The `both` states
set the same properties in the two apps, not the same texts.

## What the checks establish

- With `--inputs`, a button or switch that gains keyboard focus must show
  a change at the control or its focus ring. The checker ignores changes
  elsewhere in the sample and controls that already had focus at rest.
- In both schema layouts, the checker finds the two table cards by their
  accessible descriptions and checks that each column has a visible divider.
  Fractional zoom can place thin lines between pixel centers.
- [Blood scene tests](../app/state_gallery_tests.blood) draw the real view
  with deterministic workspace fixtures. They probe hit testing, focus and
  cancellation without running the actions behind destructive controls.
  After the workers finish, the fixtures give elapsed-time labels, the
  comparison timestamp and the history clock stable values. Use the
  [installed benchmark](../tests/performance.md) for real timings.
- [Scene contracts](contracts.py) name required controls and semantic
  states. The checker rejects missing frames, broken geometry, changed
  manifests, stale source and unexpected input routing. A desktop-only
  screen has no implied browser comparison.
- [The checker](check.py) compares React counterparts by role, label and
  state. Pixel differences between platforms help with visual review.
  Against an earlier native capture, the checker also enforces geometry,
  appearance, interaction and full-frame tolerances.
- The installed [desktop workflows](../tests/coverage/README.md) verify
  real input, persistence, rendering and OS services separately. A gallery
  capture contributes no installed passes.

When adding a screen, include the fixture, the relevant contracts in
both themes and any real web counterpart. Inspect the first failing
frame and input target before accepting a new baseline.
