import { expect, mergeTests } from '@playwright/test';

import { test as dataViewTest } from '../fixtures/data-view';
import { test as baseTest } from '../fixtures/page';
import { test as scriptEditorTest } from '../fixtures/script-editor';
import { test as scriptExplorerTest } from '../fixtures/script-explorer';
import { test as spotlightTest } from '../fixtures/spotlight';

const test = mergeTests(
  baseTest,
  scriptExplorerTest,
  scriptEditorTest,
  dataViewTest,
  spotlightTest,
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
