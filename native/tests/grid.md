# Native result grid checks

Run `just check` from `native` with a disk-backed `TMPDIR`. The focused
suite in `app/grid_tests.blood` exercises DuckDB, the exporter, chart reads
and a Blood UI scene. Run the interaction checks below in a disposable
workspace on each installed target. Include the platform, build, reference
revision, case ID from `tests/web-cases.tsv` and observed result in the report.

Use the platform's primary modifier for Copy and additive selection.
Unless a case specifies a different query, run this fixture in a script tab.

```sql
SELECT i AS amount, (i % 5)::VARCHAR AS category, i * 1.23 AS amount,
       NULL AS missing, repeat('Long value ', 10) AS message, [i, 42] AS list
FROM range(5000) t(i);
```

## Selection and copying

| Case | Procedure and expected result |
| --- | --- |
| 41b62278711b490f | Click the third row's first cell and copy. Expect `2`. Copy the missing cell and expect literal `NULL`. Use Enter on the message to inspect and copy all 110 bytes. |
| 021daa8bdc528132 | Select a cell, then change the first expression to `i + 1 AS amount` and run again. Verify the highlight clears and Copy cannot return the previous value. |
| e8702b8be55e472c | Repeat the rerun with a row, a column and a range selected. Each rerun clears the selection and summary. |
| 5b019125b04950da | Select the first row number, then Shift-click the third. Copy three TSV records without headers, with an empty missing field. Repeat with the primary modifier and expect only rows one and three in result order. |
| 7b3852c46e70df36 | Select the first heading, then Shift-click the third. Expect three columns. Use the primary modifier instead and verify the copied header contains two independent `amount` fields. |
| 039b90d65d534ad0 | Copy the third column while viewing page two. Wait for clipboard completion and check 5,001 lines including the header, the first value `0.00` and the last value `6148.77`. |
| b652d077cc525538 | Select and copy a result cell, then focus the editor, select all and copy. Compare the clipboard byte-for-byte with the original SQL. |
| c3f161afd726a487 | Choose Copy table with a small range selected. Confirm all six original headings, all 5,000 rows and the empty missing fields. |

## Types, paging and layout

| Case | Procedure and expected result |
| --- | --- |
| a7adaa805c187933 | Run `SELECT -123.123::DECIMAL(10,2), 0.5, 9223372036854775807::BIGINT`. Verify `-123.12`, `0.5` and the full grouped integer at the default column width. Copy the integer and expect `9223372036854775807`. |
| a51534c7bbfce6ff | Verify both amount headings and sort each separately. The third column keeps its decimal scale. |
| 1a50bcd9f1fe4923 | Run the types fixture in the grid tests. Inspect the time-zone offset, fractional seconds, binary escapes, bits, nested values, Unicode and decimal scale. Also run `SELECT NULL, '', 'NULL'` and verify the three cells remain distinct. |
| 23b94bae581bd750 | Run `SELECT * FROM range(30)`. Expect 30 rows and no next page. |
| 4b0e9e44485578fc | Run `SELECT * FROM range(1,102)`. Check rows 1–100, then 2–101, then 1–100 when returning. A trailing plus appears only while the count is a lower bound. |
| ee9fa53c7a1d8f46 | Run `SELECT 1 AS n WHERE false`. Expect the typed heading, an empty state and 0 rows. |
| c9622736972ca1bb | On page two of the 5,000-row fixture select the first heading. Expect count 5,000, sum 12,497,500, average 2,499.5 and extrema 0 and 4,999. Click the summary and close it with Escape. Open the chart, return to Table and verify row 101 still contains `100`. |
| 2c4c21e1497f4aa9 | Run `SELECT 1 AS "a.b", 2 AS "5%", 3 AS "日本語"`. Resize each column and check headings, types and cell edges align. |
| 5c9a19732bc7686e | Append a column to the fixture. Rerun in the same tab and verify the new column starts at 200 points without changing existing widths. |
| 0c08f37cbd4ffaa3 | Run `SELECT repeat('Long value ',10) AS message`. Hover or use keyboard focus to show the full value. Widen by 750 points and verify the ellipsis and tooltip disappear. Shrink and repeat. |
| 01ca9aa29ffb9f44 | Resize to 850 × 550 and scroll on both axes. Check the pinned index, aligned headings, visible data and accurate copy from a selected row. |
| f6f788cff31e355c | Resize a column, expand the schema, then close and reopen the workspace. Check the saved preview has the same width. Double-click the divider to return to 200 points. |
| f20c7c7ce2601c8a | Resize only the second amount column to 320 points. Verify the first remains at 200 points after rerun and relaunch. |

## Adapter and lifecycle

For case `b6767b783ec05020`, repeat the fixture with a million rows.
Record time to first preview, peak resident memory and spill for the target
build. Jump to the last row. Check that Ctrl+End selects the last cell,
then use the arrows to navigate back across a page boundary. View a summary,
copy a range and export the filtered result. The page and selected values
must remain unchanged. Cancel a slow filter or sort. Check the interruption
notice, the previous applied filter and the last completed page.

Use the non-repeatable temporary-table query in the refresh test. Refresh
the live result, then sort with unsubmitted filter text. Confirm the
temporary table was created exactly once and the filter draft remains
unapplied. Restart and verify that a saved script preview requires an
explicit run. A saved comparison uses its own Refresh action.

Check the long-value test with 255 ASCII bytes followed by a four-byte
UTF-8 character. Inspect all 259 bytes. An embedded NUL must report an
error and leave the previous clipboard intact.

On Linux, test both sides of the host limit with an independent clipboard
reader. Run the following query in a disposable workspace.

```sql
SELECT repeat('q', 67108864) AS allowed, repeat('x', 67108865) AS over_limit;
```

Copy the first cell and verify all 67,108,864 bytes are `q`. Copy the
second cell, then the two-cell range. Each must report the 64 MiB limit
and preserve every byte of the previous clipboard.

For keyboard accessibility, run this query and inspect the focused grid
from a separate accessibility client while moving with the arrow keys.

```sql
SELECT i AS seq, NULL::VARCHAR AS missing,
       CASE WHEN i = 0 THEN '' ELSE '東京' END AS city,
       9223372036854775807 - i AS amount
FROM range(2) t(i);
```

Select the first missing value, then press Right, Down and Right.
Expect one focused, selectable, read-only result grid. Its description
should identify each row, column, heading and type, including SQL NULL,
the empty string, `東京` and the ungrouped integer `9223372036854775806`.
