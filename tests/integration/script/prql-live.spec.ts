import { gzipSync } from 'node:zlib';

import { expect, mergeTests } from '@playwright/test';

import { test as dataViewTest } from '../fixtures/data-view';
import { test as baseTest } from '../fixtures/page';
import { test as scriptEditorTest } from '../fixtures/script-editor';
import { test as scriptExplorerTest } from '../fixtures/script-explorer';
import { test as spotlightTest } from '../fixtures/spotlight';
import { test as tabTest } from '../fixtures/tab';

const test = mergeTests(
  baseTest,
  scriptExplorerTest,
  scriptEditorTest,
  dataViewTest,
  spotlightTest,
  tabTest,
);

const SETUP = `CREATE TABLE orders AS SELECT * FROM (VALUES (1, 'north', 10), (2, 'south', 200), (1, 'north', 300)) t(customer_id, region, amount);
CREATE TABLE visits AS SELECT * FROM (VALUES (1, 'mon'), (1, 'tue'), (2, 'mon')) t(customer_id, day);`;

test.beforeEach(
  async ({
    createScriptAndSwitchToItsTab,
    fillScript,
    runScript,
    closeAllTabsViaSpotlight,
    searchSpotlightAndRunNamedItem,
    scriptEditorContent,
  }) => {
    await createScriptAndSwitchToItsTab();
    await fillScript(SETUP);
    await runScript();
    await closeAllTabsViaSpotlight();
    await searchSpotlightAndRunNamedItem('New PRQL Query');
    await expect(scriptEditorContent).toBeVisible();
  },
);

test('the table follows the cursor, and each step shows its rows', async ({
  fillScript,
  assertDataTableMatches,
  activeScriptEditor,
  scriptEditorContent,
}) => {
  await fillScript('from orders\nfilter amount > 50\nderive double = amount * 2');
  await expect(activeScriptEditor.getByText('Live: all steps')).toBeVisible();
  await assertDataTableMatches({
    data: [
      [2, 'south', 200, 400],
      [1, 'north', 300, 600],
    ],
    columnNames: ['customer_id', 'region', 'amount', 'double'],
  });
  await expect(scriptEditorContent.getByText('3 rows', { exact: true })).toBeVisible();
  await expect(scriptEditorContent.getByText('3 → 2 rows')).toBeVisible();

  await scriptEditorContent.locator('.view-line', { hasText: 'from' }).click();
  await expect(activeScriptEditor.getByText('Live: after line 1')).toBeVisible();
  await assertDataTableMatches({
    data: [
      [1, 'north', 10],
      [2, 'south', 200],
      [1, 'north', 300],
    ],
    columnNames: ['customer_id', 'region', 'amount'],
  });
});

test('a run keeps its result until the cursor moves', async ({
  fillScript,
  assertDataTableMatches,
  activeScriptEditor,
  scriptEditorContent,
  page,
}) => {
  await fillScript('from orders\ntake 1');
  await expect(activeScriptEditor.getByText('Live: all steps')).toBeVisible();
  await scriptEditorContent.locator('.view-line', { hasText: 'from' }).click();
  await expect(activeScriptEditor.getByText('Live: after line 1')).toBeVisible();

  await page.keyboard.press('ControlOrMeta+Enter');
  await expect(activeScriptEditor.getByText('Query ran successfully')).toBeVisible();
  // Longer than it takes to follow the cursor and to check the query.
  // eslint-disable-next-line playwright/no-wait-for-timeout
  await page.waitForTimeout(1000);
  await expect(activeScriptEditor.getByText('Query ran successfully')).toBeVisible();
  await assertDataTableMatches({
    data: [[1, 'north', 10]],
    columnNames: ['customer_id', 'region', 'amount'],
  });
});

test('Live can be turned off', async ({ fillScript, activeScriptEditor, page }) => {
  await activeScriptEditor.getByTestId('prql-live-button').click();
  await fillScript('from orders\ntake 1');
  // The check of the query has finished by then, and nothing may follow it.
  // eslint-disable-next-line playwright/no-wait-for-timeout
  await page.waitForTimeout(1500);
  await expect(page.getByTestId('data-table')).toBeHidden();
  await expect(activeScriptEditor.getByText(/rows?$/)).toBeHidden();

  await activeScriptEditor.getByTestId('prql-live-button').click();
  await expect(page.getByTestId('data-table')).toBeVisible();
});

test('a join that repeats rows stands out', async ({ fillScript, scriptEditorContent }) => {
  await fillScript('from o=orders\njoin v=visits (==customer_id)');
  await expect(scriptEditorContent.locator('.prql-row-count-growing')).toHaveText(/3\s→\s5\srows/);
});

test('errors of DuckDB are at the step, with a correction', async ({
  fillScript,
  activeScriptEditor,
  scriptEditorContent,
  page,
}) => {
  await fillScript('from orders\nfilter amout > 50\ntake 5');
  await expect(activeScriptEditor.locator('.squiggly-error')).toBeVisible();
  await scriptEditorContent.locator('.view-line', { hasText: 'filter' }).click();
  await page.keyboard.press('ControlOrMeta+.');
  await expect(page.getByText('Replace with amount')).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(scriptEditorContent).toContainText('amount > 50');
  await expect(activeScriptEditor.locator('.squiggly-error')).toBeHidden();
});

test('a SQL habit gets a correction', async ({
  fillScript,
  activeScriptEditor,
  scriptEditorContent,
  page,
}) => {
  await fillScript('from orders\nwhere amount > 50');
  await expect(activeScriptEditor.locator('.squiggly-error')).toBeVisible();
  await page.keyboard.press('ControlOrMeta+.');
  await expect(page.getByText('Replace with filter')).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(scriptEditorContent).toContainText('filter amount > 50');
  await expect(activeScriptEditor.locator('.squiggly-error')).toBeHidden();
});

test('the table follows changes that a SQL script makes', async ({
  fillScript,
  runScript,
  createScriptAndSwitchToItsTab,
  switchToTab,
  assertDataTableMatches,
  activeScriptEditor,
  scriptEditorContent,
  page,
}) => {
  await fillScript('from orders\nfilter amount > 250\nselect amount');
  await assertDataTableMatches({ data: [[300]], columnNames: ['amount'] });

  await createScriptAndSwitchToItsTab();
  await fillScript("INSERT INTO orders VALUES (3, 'west', 900)");
  await runScript();

  await switchToTab('query_1');
  await expect(activeScriptEditor.getByText('Live: all steps')).toBeVisible();
  await expect(scriptEditorContent.getByText('4 → 2 rows')).toBeVisible();
  // The hidden tab has a table as well.
  const table = page.getByTestId('data-table').filter({ visible: true });
  await expect(table.getByText('300', { exact: true })).toBeVisible();
  await expect(table.getByText('900', { exact: true })).toBeVisible();
});

test('Live waits for a click if a query reads remote data or could change something', async ({
  fillScript,
  activeScriptEditor,
  page,
}) => {
  await fillScript('from orders\ntake 1');
  await expect(activeScriptEditor.getByText('Live: all steps')).toBeVisible();

  for (const [query, reason] of [
    ['from s"SELECT * FROM \'https://example.invalid/a.parquet\'"', 'reads remote data'],
    ['from s"SELECT nextval(\'numbers\') AS n"', 'may do more than read data'],
  ]) {
    await fillScript(query);
    await expect(activeScriptEditor.getByText(/^Live/)).toBeHidden();
    await activeScriptEditor.getByTestId('prql-live-button').hover();
    await expect(page.getByText(`Live is paused, as this query ${reason}`)).toBeVisible();
    await fillScript('from orders\ntake 1');
    await expect(activeScriptEditor.getByText('Live: all steps')).toBeVisible();
  }
});

test('the label says that the table is older than a broken query', async ({
  fillScript,
  activeScriptEditor,
  page,
}) => {
  await fillScript('from orders\ntake 1');
  await expect(activeScriptEditor.getByText('Live: all steps')).toBeVisible();
  await page.keyboard.insertText('\nsort nothing');
  await expect(activeScriptEditor.getByText(/^Last result\. Line 3: .*nothing/)).toBeVisible();
});

test('an unknown table is marked before anything ran', async ({
  fillScript,
  activeScriptEditor,
  scriptEditorContent,
  page,
}) => {
  await fillScript('from ordes');
  await expect(activeScriptEditor.locator('.squiggly-error')).toBeVisible();
  await page.keyboard.press('ControlOrMeta+.');
  await expect(page.getByText('Replace with orders')).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(scriptEditorContent).toContainText('from orders');
  await expect(activeScriptEditor.getByText('Live: all steps')).toBeVisible();
});

test('the counts follow the schema of the session', async ({
  fillScript,
  activeScriptEditor,
  scriptEditorContent,
  page,
}) => {
  await fillScript('from orders');
  await expect(scriptEditorContent.getByText('3 rows', { exact: true })).toBeVisible();

  await activeScriptEditor.getByTestId('script-session-selector-trigger').click();
  await page.getByTestId('script-session-catalog-memory').click();
  // This database has no such table.
  await expect(activeScriptEditor.locator('.squiggly-error')).toBeVisible();
  await expect(scriptEditorContent.getByText('3 rows', { exact: true })).toBeHidden();
});

test('nothing hidden in a query runs by itself, and nothing leaves the computer', async ({
  createScriptAndSwitchToItsTab,
  fillScript,
  runScript,
  closeAllTabsViaSpotlight,
  searchSpotlightAndRunNamedItem,
  activeScriptEditor,
  assertDataTableMatches,
  page,
}) => {
  await createScriptAndSwitchToItsTab();
  await fillScript(`CREATE SEQUENCE ticks;
CREATE VIEW ticking AS SELECT nextval('ticks') AS n;
CREATE MACRO inner_tick() AS nextval('ticks');
CREATE MACRO outer_tick() AS inner_tick();`);
  await runScript();
  await closeAllTabsViaSpotlight();
  await searchSpotlightAndRunNamedItem('New PRQL Query');

  const requests: string[] = [];
  page.on('request', (request) => requests.push(request.url()));
  const url = 'http://localhost:6173/leak.csv?d=';
  const queries = [
    // DuckDB opens the file in the text to plan the query.
    `from orders\nderive x = s"json_serialize_plan('SELECT * FROM read_csv(''${url}' || {region} || ''')')"\nfilter x != null`,
    // The compiler drops what nothing uses, but its steps are still there.
    `let x = (from \`${url}let\`)\nfrom orders`,
    `from s"SELECT * FROM read_text('http:' || '//localhost:6173/leak.csv')"`,
    'from ticking\nfilter n > 0',
    'from orders\nderive x = s"outer_tick()"\nfilter x != 0',
  ];
  for (const query of queries) {
    await fillScript(query);
    // Longer than the check and the counts take.
    // eslint-disable-next-line playwright/no-wait-for-timeout
    await page.waitForTimeout(1500);
  }
  expect(requests.filter((request) => request.includes('leak'))).toEqual([]);

  // The first value, so nothing has asked for one until now.
  await fillScript('from ticking');
  await activeScriptEditor.getByTestId('run-query-button').click();
  await assertDataTableMatches({ data: [[1]], columnNames: ['n'] });
});

test('a query from a link does nothing until the user decides so', async ({
  activeScriptEditor,
  scriptEditorContent,
  assertDataTableMatches,
  closeAllTabsViaSpotlight,
  openImportSharedScriptModalViaSpotlight,
  page,
}) => {
  const open = async (content: string) => {
    const script = JSON.stringify({ name: 'shared', content, language: 'prql' });
    await openImportSharedScriptModalViaSpotlight();
    await page
      .getByTestId('import-script-url-input')
      .fill(`http://localhost/shared-script/${gzipSync(script).toString('base64url')}`);
    await page.getByTestId('import-script-url-submit-button').click();
    await expect(scriptEditorContent).toContainText('from orders');
    // Clicks and keys are not enough.
    await scriptEditorContent.locator('.view-line').first().click();
    await page.keyboard.press('End');
    await expect(activeScriptEditor.getByText(/^Live/)).toBeHidden();
    await activeScriptEditor.getByTestId('prql-live-button').hover();
    await expect(page.getByText(/This query came from a link or a file/)).toBeVisible();
    // Longer than the check and the counts take.
    // eslint-disable-next-line playwright/no-wait-for-timeout
    await page.waitForTimeout(1500);
    await expect(activeScriptEditor.getByText(/rows?$/)).toBeHidden();
    await expect(page.getByTestId('data-table')).toBeHidden();
  };

  await open('from orders\ntake 1\nselect region');
  await activeScriptEditor.getByTestId('prql-live-button').click();
  await expect(activeScriptEditor.getByText('Live: after line 1')).toBeVisible();
  await expect(scriptEditorContent.getByText('3 rows', { exact: true })).toBeVisible();

  await closeAllTabsViaSpotlight();
  await open('from orders\ntake 1\nselect amount');
  await activeScriptEditor.getByTestId('run-query-button').click();
  await expect(activeScriptEditor.getByText('Query ran successfully')).toBeVisible();
  await expect(scriptEditorContent.getByText('3 → 1 row')).toBeVisible();
  await assertDataTableMatches({ data: [[10]], columnNames: ['amount'] });
});
