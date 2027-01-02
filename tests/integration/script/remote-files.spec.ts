import { execFileSync } from 'child_process';
import { readFileSync } from 'fs';
import path from 'path';

import { expect, mergeTests, type Page } from '@playwright/test';

import { test as dataViewTest } from '../fixtures/data-view';
import { test as baseTest } from '../fixtures/page';
import { test as scriptEditorTest } from '../fixtures/script-editor';
import { test as scriptExplorerTest } from '../fixtures/script-explorer';
import { test as spotlightTest } from '../fixtures/spotlight';
import { test as testTmpTest } from '../fixtures/test-tmp';

const test = mergeTests(
  baseTest,
  scriptExplorerTest,
  scriptEditorTest,
  dataViewTest,
  testTmpTest,
  spotlightTest,
);

async function serveFile(page: Page, url: string, file: Buffer) {
  const reads: { probe?: string; range?: string }[] = [];
  await page.route(url, async (route) => {
    const request = route.request();
    const headers = { 'Accept-Ranges': 'bytes', 'Content-Length': String(file.length) };
    if (request.method() === 'HEAD') return route.fulfill({ headers });
    const { range, 'x-probe': probe } = request.headers();
    reads.push({ probe, range });
    const match = range?.match(/^bytes=(\d+)-(\d*)$/);
    if (!match) return route.fulfill({ headers, body: file });
    const start = Number(match[1]);
    const end = Math.min(Number(match[2] || file.length - 1), file.length - 1);
    return route.fulfill({
      status: 206,
      headers: {
        ...headers,
        'Content-Length': String(end - start + 1),
        'Content-Range': `bytes ${start}-${end}/${file.length}`,
      },
      body: file.subarray(start, end + 1),
    });
  });
  return reads;
}

for (const isolated of [false, true]) {
  test.describe(`${isolated ? 'Threaded' : 'Base'} DuckDB`, () => {
    test.use({ isolated });

    test('first HTTP read uses byte ranges and custom headers', async ({
      page,
      testTmp,
      createScriptAndSwitchToItsTab,
      fillScript,
      runScript,
      assertDataTableMatches,
    }) => {
      const file = testTmp.join('data.parquet');
      execFileSync('duckdb', [
        '-c',
        `COPY (SELECT i, md5(i::VARCHAR) AS payload FROM range(100000) t(i)) TO '${file}' (FORMAT PARQUET)`,
      ]);
      const url = new URL('/data.parquet', page.url()).href;
      const reads = await serveFile(page, url, readFileSync(file));
      await createScriptAndSwitchToItsTab();
      await fillScript(`CREATE SECRET probe (TYPE http, EXTRA_HTTP_HEADERS MAP {'X-Probe': 'sent'});
        SELECT count(*) AS rows_read FROM read_parquet('${url}')`);
      await runScript();
      await assertDataTableMatches({ data: [['100,000']], columnNames: ['rows_read'] });
      expect(reads.length).toBeGreaterThan(0);
      for (const read of reads) {
        expect(read.probe).toBe('sent');
        expect(read.range).toMatch(/^bytes=/);
      }
    });
  });
}

async function serveSurvey(page: Page) {
  const url = new URL('/sample.sav', page.url()).href;
  await serveFile(
    page,
    url,
    readFileSync(path.resolve(__dirname, '../../fixtures/readstat/sample.sav')),
  );
  return url;
}

test('loads read_stat from the compiled SQL of a PRQL query', async ({
  page,
  searchSpotlightAndRunNamedItem,
  fillScript,
  runScript,
  assertDataTableMatches,
}) => {
  const url = await serveSurvey(page);
  await searchSpotlightAndRunNamedItem('New PRQL Query');
  await fillScript(`from s"SELECT count(*) AS responses FROM read_stat('${url}', format='sav')"`);
  await runScript();
  await assertDataTableMatches({ data: [[3]], columnNames: ['responses'] });
});

for (const [kind, source] of [
  ['VIEW', 'responses'],
  ['MACRO', 'survey()'],
]) {
  test(`a saved ${kind} still reads SPSS files after a reload`, async ({
    page,
    createScriptAndSwitchToItsTab,
    fillScript,
    runScript,
    reloadPage,
    assertDataTableMatches,
  }) => {
    const url = await serveSurvey(page);
    await createScriptAndSwitchToItsTab();
    await fillScript(`CREATE ${kind} ${source} AS ${kind === 'MACRO' ? 'TABLE' : ''}
      SELECT * FROM read_stat('${url}', format='sav');
      SELECT count(*) AS initial_rows FROM ${source}`);
    await runScript();
    await assertDataTableMatches({ data: [[3]], columnNames: ['initial_rows'] });
    // Keep the restored script result independent of the saved object.
    await fillScript('SELECT 1 AS ready');
    await runScript();
    await assertDataTableMatches({ data: [[1]], columnNames: ['ready'] });
    await reloadPage();
    await fillScript(`SELECT count(*) AS restored_rows FROM ${source}`);
    await runScript();
    await assertDataTableMatches({ data: [[3]], columnNames: ['restored_rows'] });
  });
}
