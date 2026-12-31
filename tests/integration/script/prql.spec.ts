import { expect, mergeTests } from '@playwright/test';

import { test as dataViewTest } from '../fixtures/data-view';
import { test as notificationTest } from '../fixtures/notifications';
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
  notificationTest,
).extend<{ createPrqlScript: () => Promise<void> }>({
  createPrqlScript: async ({ searchSpotlightAndRunNamedItem, scriptEditorContent }, use) => {
    await use(async () => {
      await searchSpotlightAndRunNamedItem('New PRQL Query');
      await expect(scriptEditorContent).toBeVisible();
    });
  },
});

const SALES = `from s"SELECT * FROM (VALUES ('north', 10), ('south', 200), ('north', 300)) t(region, amount)"`;

test('runs a PRQL query, completely and up to the cursor', async ({
  createPrqlScript,
  fillScript,
  runScript,
  assertDataTableMatches,
  assertScriptExplorerItems,
  activeScriptEditor,
  page,
  reloadPage,
}) => {
  await createPrqlScript();
  await assertScriptExplorerItems(['query.prql']);

  await fillScript(
    `${SALES}\nfilter amount > 50\ngroup region (\n  aggregate {total = sum amount}\n)\nsort total`,
  );
  await runScript();
  await assertDataTableMatches({
    data: [
      ['south', 200],
      ['north', 300],
    ],
    columnNames: ['region', 'total'],
  });

  await activeScriptEditor.locator('.view-line', { hasText: 'filter' }).click();
  await page.keyboard.press('ControlOrMeta+Shift+Enter');
  await expect(activeScriptEditor.getByText('Showing the data after line 2')).toBeVisible();
  await assertDataTableMatches({
    data: [
      ['south', 200],
      ['north', 300],
    ],
    columnNames: ['region', 'amount'],
  });

  // The query and its result are still there after a reload.
  await reloadPage();
  await assertScriptExplorerItems(['query.prql']);
  await expect(activeScriptEditor.locator('.monaco-editor')).toContainText('aggregate');
  await assertDataTableMatches({
    data: [
      ['south', 200],
      ['north', 300],
    ],
    columnNames: ['region', 'amount'],
  });
});

test('explains errors and keeps working after them', async ({
  createPrqlScript,
  fillScript,
  runScriptButton,
  activeScriptEditor,
  assertDataTableMatches,
  page,
}) => {
  await createPrqlScript();

  await fillScript('from a\nselect {b}\nfilter c > 1');
  await expect(activeScriptEditor.locator('.squiggly-error')).toBeVisible();
  await runScriptButton.click();
  await expect(
    page.getByText('Line 3: There is no column "c" at this step. It has "b".'),
  ).toBeVisible();

  // An unfinished query with a special character crashes this compiler version.
  await fillScript('from é\nderive {b = 1');
  await runScriptButton.click();
  await expect(activeScriptEditor.getByText('Error running query')).toBeVisible();

  await fillScript('from s"SELECT 1 AS ü"\nfilter `ü` == 1');
  await runScriptButton.click();
  await assertDataTableMatches({ data: [[1]], columnNames: ['ü'] });
  await expect(activeScriptEditor.locator('.squiggly-error')).toBeHidden();
});

test('does not let raw SQL in a PRQL query change data', async ({
  closeAllTabsViaSpotlight,
  createPrqlScript,
  createScriptAndSwitchToItsTab,
  fillScript,
  runScript,
  runScriptButton,
  assertDataTableMatches,
  page,
}) => {
  await createScriptAndSwitchToItsTab();
  await fillScript('CREATE TABLE kept AS SELECT 1 AS id');
  await runScript();
  await closeAllTabsViaSpotlight();

  await createPrqlScript();
  await fillScript('from s"SELECT 1) t; DROP TABLE kept; --"');
  await runScriptButton.click();
  await expect(page.getByText('A PRQL query can only read data.')).toBeVisible();

  await fillScript('from kept');
  await runScriptButton.click();
  await assertDataTableMatches({ data: [[1]], columnNames: ['id'] });
});

test('shows the generated SQL and opens it as a SQL query', async ({
  createPrqlScript,
  fillScript,
  scriptEditorContent,
  assertScriptExplorerItems,
  page,
}) => {
  await createPrqlScript();
  await fillScript('from sales\ntake 5');
  await page.getByTestId('show-sql-button').click();
  await expect(page.getByTestId('generated-sql')).toContainText('sales');
  await expect(page.getByTestId('generated-sql')).toContainText('LIMIT');

  await page.getByRole('button', { name: 'Open as SQL Query' }).click();
  await expect(scriptEditorContent).toContainText('SELECT');
  await assertScriptExplorerItems(['query.prql', 'query_1.sql']);
});

test('suggests tables, and the columns of the step before', async ({
  closeAllTabsViaSpotlight,
  createPrqlScript,
  createScriptAndSwitchToItsTab,
  fillScript,
  runScript,
  page,
}) => {
  await createScriptAndSwitchToItsTab();
  await fillScript('CREATE TABLE orders AS SELECT 1 AS customer_id, 2.5 AS amount');
  await runScript();
  await closeAllTabsViaSpotlight();

  await createPrqlScript();
  const suggestions = page.locator('.suggest-widget.visible .monaco-list-row');

  await fillScript('from ord');
  await page.keyboard.press('Control+Space');
  await expect(suggestions.filter({ hasText: 'orders' })).toBeVisible();
  await page.keyboard.press('Escape');

  await fillScript('from orders\nderive {net_amount = amount * 0.8}\nfilter net');
  await page.keyboard.press('Control+Space');
  await expect(suggestions.filter({ hasText: 'net_amount' })).toBeVisible();
  await page.keyboard.press('Enter');
  await page.keyboard.insertText(' > 1');
  await runScript();
});

test('formats a query, unless that would remove comments', async ({
  createPrqlScript,
  fillScript,
  scriptEditorContent,
  page,
}) => {
  await createPrqlScript();
  await fillScript('from   sales | take    5');
  await page.keyboard.press('ControlOrMeta+Shift+F');
  await expect(scriptEditorContent).toContainText('take 5');

  await fillScript('from   sales # all of them');
  await page.keyboard.press('ControlOrMeta+Shift+F');
  await expect(page.getByText('would remove your comments')).toBeVisible();
  await expect(scriptEditorContent).toContainText('# all of them');
});
