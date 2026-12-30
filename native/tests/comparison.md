# Native data comparison checks

Run `just check` in `native` with a disk-backed `TMPDIR`. The Blood tests in
`app/comparison_tests.blood` and `app/comparison_integration_tests.blood`
cover the SQL, comparison state, native controls and real DuckDB worker.
The latter registers two temporary CSV files containing the rows from
`tests/integration/comparison/comparison.spec.ts`.

| Case in web-cases.tsv | Native procedure and expected result |
| --- | --- |
| 58cdc6052cd1ab88 | Select the two CSVs in the explorer and choose Compare. Verify both catalog names and the enabled Run Comparison button. |
| 1aa078c14bd241a6 | Verify the detected `id` key, three common columns, `legacy` only in A and `current` only in B. Open All types and search for each unique column. |
| fb09a7c8e5716093 | Pick Full outer join and confirm Run comparison without filters. Verify one addition (Eve), one removal (Dan) and two modifications (Bob to Bobby and Carol's score from 30 to 35). |
| 122719bec5165381 | Set the common filter to `id <= 3`. Validate and run. Verify two modified rows, zero added or removed, and no unfiltered-run prompt. |
| 75c10e2f6616625c | Clear filters, turn off Show only rows with differences, run and confirm. Verify four rows initially. Enable Unchanged and verify five rows including Alice. |
| 1cf87ebfa3777cbe | Close and reopen the workspace. Verify the summary, bounded saved preview and no automatic query. Refresh explicitly, then clear results and verify the configuration remains. |
| 89f4ce075e0dfb40 | Exercise mapped compound keys, excluded columns, independent filters, strict and coerced values, SQL inputs, early finish, cancellation, cleanup and report export using the integration cases below. |

## Extended checks

- Inspect a script with a renamed compound key, quoted identifiers and over
  128 columns. Confirm key and value mappings in the generated SQL. Compare
  two independently bound scripts that both read `data`.
- Run the two CSVs with Auto, Full outer join and Hash diff. Compare the
  same four changed rows. Random sampling selects keys from A, so the
  reference sample omits Eve and includes the two modifications and Dan.
  Check the sample warning in both the UI and exported HTML.
- On the million-row fixture, choose Hash diff and finish early during the first hash bucket.
  Verify a partial summary. Cancel a refresh and verify the prior partial
  result remains. Complete a refresh and verify 1,000 modified, one added
  and one removed. The worker tests also interrupt a completed bucket
  before the UI polls it and verify private temporary table cleanup.
- Filter the B name to Bobby, hide the score and check the report's visible
  row and full-result statistics. Check that literal markup stays plain
  text. Reset filters and open Table view to inspect the raw status columns.
- In both themes at 850, 1180 and 1440 points, compare the January and
  February sales fixtures. Expect three tinted rows. The modified row
  highlights revenue on both sides and leaves North at the row tint.
  South highlights A only and East highlights B only. The status badge,
  Change columns and active cell description also identify the differences.
- Check the paired headings for region (67%) and revenue (100%). Counts
  include additions and removals. Rates describe the current filtered page,
  up to 100 rows, or the bounded saved preview after a restart. Columns &
  filters and the report also show full-result rates. On a renamed column,
  check the A → B label and each side's own name in its filter.
- Enter `1` in the key filter. Escape discards a draft and Enter applies
  it across the comparison. Expect region at 0% and revenue at 100%. Pan
  to the right and remove the key filter from its chip. Hide a filtered
  column, apply and verify that it no longer limits the rows.
- Sort a pair by its heading (A), then sort either side independently using
  its grid heading. Move with the arrow keys, inspect with Enter and close
  with Escape. In Table view, check the raw column names and unformatted
  statuses. Switch back and verify that each view keeps its own sort, search
  and column widths. Confirm an explicit refresh retains the current display
  for unchanged schemas and drops positional filters after schema changes.
- Check the source bytes after changing, filtering, refreshing and clearing
  the comparison. Navigate to another tab during a run. Verify its focus,
  result and status remain unchanged while the parked comparison completes.

Run these interaction checks on each installed target and record observations
against its build and reference revisions. Headless scene tests exercise both
themes and control geometry. Installed-app qualification additionally covers
the explorer menu, desktop file picker, export destination and relaunch.
