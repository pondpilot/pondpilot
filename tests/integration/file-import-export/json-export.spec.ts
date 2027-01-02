import { execFileSync } from 'child_process';
import { readFileSync } from 'fs';
import path from 'path';

import { expect, mergeTests } from '@playwright/test';

import { createFile } from '../../utils';
import { test as dataViewTest } from '../fixtures/data-view';
import { test as filePickerTest } from '../fixtures/file-picker';
import { test as fileSystemExplorerTest } from '../fixtures/file-system-explorer';
import { test as baseTest } from '../fixtures/page';
import { test as scriptEditorTest } from '../fixtures/script-editor';
import { test as scriptExplorerTest } from '../fixtures/script-explorer';
import { test as storageTest } from '../fixtures/storage';
import { test as testTmpTest } from '../fixtures/test-tmp';

const test = mergeTests(
  baseTest,
  storageTest,
  filePickerTest,
  testTmpTest,
  fileSystemExplorerTest,
  dataViewTest,
  scriptEditorTest,
  scriptExplorerTest,
);

test.use({ isolated: true });

/** Reads a JSON array export; fails the test if the file is not valid JSON. */
function readJsonArray(filePath: string): unknown[] {
  const parsed = JSON.parse(readFileSync(filePath, 'utf-8'));
  expect(Array.isArray(parsed)).toBe(true);
  return parsed;
}

/** Reads an NDJSON export; every non-empty line must be a valid JSON object. */
function readNdjson(filePath: string): unknown[] {
  const content = readFileSync(filePath, 'utf-8');
  return content
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line));
}

const EXPLORER_FILE_NODES =
  '[data-testid^="data-explorer-fs-tree-node-"][data-testid$="-container"]';

const SAMPLE_ROWS = [
  { id: 1, name: 'Zoë 🦆', joined: '2026-01-02', amount: 12345678901234.56 },
  { id: 2, name: null, joined: null, amount: null },
];

test.describe('JSON and NDJSON export', () => {
  test('exports a CSV file to JSON and NDJSON', async ({
    page,
    addFile,
    storage,
    filePicker,
    testTmp,
    openFileFromExplorer,
    assertFileExplorerItems,
    exportTableToJsonAdvanced,
  }) => {
    const csvPath = testTmp.join('people.csv');
    createFile(csvPath, 'id,name,joined,amount\n1,Zoë 🦆,2026-01-02,12345678901234.56\n2,,,\n');
    await storage.uploadFile(csvPath, 'people.csv');
    await filePicker.selectFiles(['people.csv']);
    await addFile();
    await expect(page.locator(EXPLORER_FILE_NODES).first()).toBeVisible({ timeout: 5000 });
    await assertFileExplorerItems(['people']);
    await openFileFromExplorer('people');
    await expect(page.getByTestId('data-table')).toBeVisible();

    const jsonPath = testTmp.join('people.json');
    await exportTableToJsonAdvanced({ path: jsonPath, format: 'json', filename: 'people.json' });
    expect(readJsonArray(jsonPath)).toEqual(SAMPLE_ROWS);
    expect(readFileSync(jsonPath, 'utf-8')).toContain('"amount":12345678901234.56');

    const ndjsonPath = testTmp.join('people.ndjson');
    await exportTableToJsonAdvanced({
      path: ndjsonPath,
      format: 'ndjson',
      filename: 'people.ndjson',
    });
    expect(readNdjson(ndjsonPath)).toEqual(SAMPLE_ROWS);
  });

  test('exports a Parquet file to JSON and NDJSON with exact decimals', async ({
    page,
    addFile,
    storage,
    filePicker,
    testTmp,
    openFileFromExplorer,
    assertFileExplorerItems,
    exportTableToJsonAdvanced,
  }) => {
    const parquetPath = testTmp.join('people.parquet');
    execFileSync('duckdb', [
      '-c',
      `COPY (SELECT * FROM (VALUES
         (1, 'Zoë 🦆', DATE '2026-01-02', 12345678901234.56::DECIMAL(18,2)),
         (2, NULL, NULL, NULL)
       ) t(id, name, joined, amount)) TO '${parquetPath}' (FORMAT PARQUET)`,
    ]);
    await storage.uploadFile(parquetPath, 'people.parquet');
    await filePicker.selectFiles(['people.parquet']);
    await addFile();
    await expect(page.locator(EXPLORER_FILE_NODES).first()).toBeVisible({ timeout: 5000 });
    await assertFileExplorerItems(['people']);
    await openFileFromExplorer('people');
    await expect(page.getByTestId('data-table')).toBeVisible();

    const jsonPath = testTmp.join('people.json');
    await exportTableToJsonAdvanced({ path: jsonPath, format: 'json', filename: 'people.json' });
    expect(readJsonArray(jsonPath)).toEqual(SAMPLE_ROWS);
    // DECIMAL(18,2) keeps its exact digits in the file.
    expect(readFileSync(jsonPath, 'utf-8')).toContain('"amount":12345678901234.56');

    const ndjsonPath = testTmp.join('people.ndjson');
    await exportTableToJsonAdvanced({
      path: ndjsonPath,
      format: 'ndjson',
      filename: 'people.ndjson',
    });
    const ndjsonText = readFileSync(ndjsonPath, 'utf-8');
    expect(ndjsonText.trimEnd().split('\n')).toEqual([
      '{"id":1,"name":"Zoë 🦆","joined":"2026-01-02","amount":12345678901234.56}',
      '{"id":2,"name":null,"joined":null,"amount":null}',
    ]);
  });

  test('exports a Stata file to JSON and NDJSON', async ({
    page,
    addFile,
    storage,
    filePicker,
    testTmp,
    openFileFromExplorer,
    assertFileExplorerItems,
    exportTableToJsonAdvanced,
  }) => {
    const fixturePath = path.resolve(__dirname, '../../fixtures/readstat/sample.dta');
    await storage.uploadFile(fixturePath, 'sample.dta');
    await filePicker.selectFiles(['sample.dta']);
    await addFile();
    await expect(page.locator(EXPLORER_FILE_NODES).first()).toBeVisible({ timeout: 10000 });
    await assertFileExplorerItems(['sample']);
    await openFileFromExplorer('sample');
    await expect(page.getByTestId('data-table')).toBeVisible();

    const expectedFirst = {
      mychar: 'a',
      mynum: 1.1,
      mydate: '2018-05-06',
      dtime: '2018-05-06 10:10:10',
      mylabl: 1,
      myord: 1,
      mytime: '10:10:10',
    };

    const jsonPath = testTmp.join('sample.json');
    await exportTableToJsonAdvanced({ path: jsonPath, format: 'json', filename: 'sample.json' });
    const rows = readJsonArray(jsonPath) as Record<string, unknown>[];
    expect(rows).toHaveLength(5);
    expect(rows[0]).toEqual(expectedFirst);
    expect(rows[4]).toEqual({
      mychar: 'e',
      mynum: 1000.3,
      mydate: null,
      dtime: null,
      mylabl: 1,
      myord: 1,
      mytime: null,
    });

    const ndjsonPath = testTmp.join('sample.ndjson');
    await exportTableToJsonAdvanced({
      path: ndjsonPath,
      format: 'ndjson',
      filename: 'sample.ndjson',
    });
    const lines = readNdjson(ndjsonPath);
    expect(lines).toEqual(rows);
  });

  test('keeps every type valid JSON when exporting a query result', async ({
    testTmp,
    createScriptAndSwitchToItsTab,
    fillScript,
    runScript,
    exportTableToJsonAdvanced,
  }) => {
    await createScriptAndSwitchToItsTab();
    await fillScript(`SELECT
  DATE '2026-01-02' d,
  12345678901234.56::DECIMAL(18,2) AS dec,
  '\\x00\\xFF'::BLOB b,
  NULL n,
  [1,2] l,
  {'k': 'v'} s,
  'Cé "q"' t,
  'nan'::DOUBLE f,
  'inf'::DOUBLE fi,
  TIMESTAMP '2026-01-02 03:04:05' ts,
  TIMESTAMPTZ '2026-01-02 03:04:05+02' tz,
  TIME '12:34:56' tm,
  INTERVAL 90 MINUTE iv,
  170141183460469231731687303715884105727::HUGEINT h,
  18446744073709551615::UBIGINT u,
  MAP {'a': 1} m,
  '{"x": 1}'::JSON j,
  'back\\slash' || chr(10) || '🦆' esc`);
    await runScript();

    const jsonPath = testTmp.join('types.json');
    await exportTableToJsonAdvanced({ path: jsonPath, format: 'json', filename: 'types.json' });
    const jsonText = readFileSync(jsonPath, 'utf-8');
    const [row] = readJsonArray(jsonPath) as Record<string, unknown>[];

    expect(row).toEqual({
      d: '2026-01-02',
      dec: 12345678901234.56,
      b: 'AP8=',
      n: null,
      l: [1, 2],
      s: { k: 'v' },
      t: 'Cé "q"',
      f: null,
      fi: null,
      ts: '2026-01-02 03:04:05',
      tz: expect.stringMatching(/^2026-01-02 \d\d:04:05[+-]\d\d(:\d\d)?$/),
      tm: '12:34:56',
      iv: '01:30:00',
      h: expect.any(Number),
      u: expect.any(Number),
      m: { a: 1 },
      j: { x: 1 },
      esc: 'back\\slash\n🦆',
    });
    // Exact digits survive in the file even where JS numbers would round them.
    expect(jsonText).toContain('"dec":12345678901234.56');
    expect(jsonText).toContain('"h":170141183460469231731687303715884105727');
    expect(jsonText).toContain('"u":18446744073709551615');
    expect(jsonText).not.toMatch(/NaN|Infinity/);

    const ndjsonPath = testTmp.join('types.ndjson');
    await exportTableToJsonAdvanced({
      path: ndjsonPath,
      format: 'ndjson',
      filename: 'types.ndjson',
    });
    expect(readNdjson(ndjsonPath)).toEqual([row]);
  });

  test('Base64-encodes nested BLOBs and nulls nested NaN in STRUCT, LIST and MAP values', async ({
    testTmp,
    createScriptAndSwitchToItsTab,
    fillScript,
    runScript,
    exportTableToJsonAdvanced,
  }) => {
    await createScriptAndSwitchToItsTab();
    await fillScript(`SELECT * FROM (VALUES
  (1,
   {'outer': {'bin': '\\x00\\xFF'::BLOB, 'f': 'nan'::DOUBLE, 'bins': ['\\x01'::BLOB, NULL]}, 'g': 'inf'::DOUBLE},
   [{'b': '\\x02'::BLOB}, NULL],
   MAP {'k': {'b': '\\x03'::BLOB}},
   [['nan'::DOUBLE, 1.5]]),
  (2, NULL, NULL, NULL, NULL)
) v(id, s, ls, m, dl)`);
    await runScript();

    const expected = [
      {
        id: 1,
        s: { outer: { bin: 'AP8=', f: null, bins: ['AQ==', null] }, g: null },
        ls: [{ b: 'Ag==' }, null],
        m: { k: { b: 'Aw==' } },
        dl: [[null, 1.5]],
      },
      { id: 2, s: null, ls: null, m: null, dl: null },
    ];

    const jsonPath = testTmp.join('nested.json');
    await exportTableToJsonAdvanced({ path: jsonPath, format: 'json', filename: 'nested.json' });
    expect(readJsonArray(jsonPath)).toEqual(expected);
    expect(readFileSync(jsonPath, 'utf-8')).not.toMatch(/NaN|Infinity|\\\\x/);

    const ndjsonPath = testTmp.join('nested.ndjson');
    await exportTableToJsonAdvanced({
      path: ndjsonPath,
      format: 'ndjson',
      filename: 'nested.ndjson',
    });
    expect(readNdjson(ndjsonPath)).toEqual(expected);
  });

  test('nulls NaN and Infinity inside JSON-typed values without touching strings', async ({
    testTmp,
    createScriptAndSwitchToItsTab,
    fillScript,
    runScript,
    exportTableToJsonAdvanced,
  }) => {
    await createScriptAndSwitchToItsTab();
    await fillScript(
      `SELECT '{"n": NaN, "s": "NaN", "d": 0.5, "l": [1, -Infinity, inf]}'::JSON AS j, 'NaN' AS t`,
    );
    await runScript();

    const expected = [{ j: { n: null, s: 'NaN', d: 0.5, l: [1, null, null] }, t: 'NaN' }];

    const jsonPath = testTmp.join('json-col.json');
    await exportTableToJsonAdvanced({ path: jsonPath, format: 'json', filename: 'json-col.json' });
    expect(readJsonArray(jsonPath)).toEqual(expected);

    const ndjsonPath = testTmp.join('json-col.ndjson');
    await exportTableToJsonAdvanced({
      path: ndjsonPath,
      format: 'ndjson',
      filename: 'json-col.ndjson',
    });
    expect(readNdjson(ndjsonPath)).toEqual(expected);
  });

  test('exports a query that ends with a line comment', async ({
    testTmp,
    createScriptAndSwitchToItsTab,
    fillScript,
    runScript,
    exportTableToJsonAdvanced,
  }) => {
    await createScriptAndSwitchToItsTab();
    // The BLOB column makes the export add its REPLACE wrapper around the query too.
    await fillScript(`SELECT 1 AS n, '\\x00'::BLOB AS b -- trailing note`);
    await runScript();

    const jsonPath = testTmp.join('comment.json');
    await exportTableToJsonAdvanced({ path: jsonPath, format: 'json', filename: 'comment.json' });
    expect(readJsonArray(jsonPath)).toEqual([{ n: 1, b: 'AA==' }]);

    const ndjsonPath = testTmp.join('comment.ndjson');
    await exportTableToJsonAdvanced({
      path: ndjsonPath,
      format: 'ndjson',
      filename: 'comment.ndjson',
    });
    expect(readNdjson(ndjsonPath)).toEqual([{ n: 1, b: 'AA==' }]);
  });

  test('keeps duplicate column names as distinct keys', async ({
    testTmp,
    createScriptAndSwitchToItsTab,
    fillScript,
    runScript,
    exportTableToJsonAdvanced,
  }) => {
    await createScriptAndSwitchToItsTab();
    await fillScript('SELECT 1 AS a, 2 AS a, 3 AS a_1');
    await runScript();

    const ndjsonPath = testTmp.join('dupes.ndjson');
    await exportTableToJsonAdvanced({
      path: ndjsonPath,
      format: 'ndjson',
      filename: 'dupes.ndjson',
    });
    expect(readFileSync(ndjsonPath, 'utf-8').trimEnd()).toBe('{"a":1,"a_1":2,"a_1_1":3}');
  });
});
