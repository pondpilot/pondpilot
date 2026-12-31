import { expect, mergeTests } from '@playwright/test';

import { test as dataViewTest } from '../fixtures/data-view';
import { test as baseTest } from '../fixtures/page';
import { test as scriptEditorTest } from '../fixtures/script-editor';
import { test as scriptExplorerTest } from '../fixtures/script-explorer';
import { test as spotlightTest } from '../fixtures/spotlight';
import { test as tabTest } from '../fixtures/tab';

type QueriesFixtures = {
  goTo: (line: string) => Promise<void>;
};

const test = mergeTests(
  baseTest,
  scriptExplorerTest,
  scriptEditorTest,
  dataViewTest,
  spotlightTest,
  tabTest,
).extend<QueriesFixtures>({
  /** Puts the cursor at the end of the last line with this text. */
  goTo: async ({ scriptEditorContent, page }, use) => {
    await use(async (line) => {
      await scriptEditorContent.locator('.view-line', { hasText: line }).last().click();
      await page.keyboard.press('End');
    });
  },
});

const SETUP = `CREATE TABLE orders AS SELECT * FROM (VALUES (1, 'north', 10), (2, 'south', 200), (1, 'north', 300)) t(customer_id, region, amount);
CREATE TABLE customers AS SELECT * FROM (VALUES (1, 'Ann'), (2, 'Bob')) t(customer_id, name);`;

const TWO_QUERIES = `from orders
filter region == "north"
take 1

from orders
join customers (==customer_id)
group customers.name (aggregate {total = sum orders.amount})
sort name`;

const TOTALS = {
  data: [
    ['Ann', 310],
    ['Bob', 200],
  ],
  columnNames: ['name', 'total'],
};
const FIRST_ORDER = {
  data: [[1, 'north', 10]],
  columnNames: ['customer_id', 'region', 'amount'],
};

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

test('the table follows the cursor from query to query, and each has its counts', async ({
  fillScript,
  goTo,
  assertDataTableMatches,
  activeScriptEditor,
  scriptEditorContent,
}) => {
  await fillScript(TWO_QUERIES);
  await expect(activeScriptEditor.getByText('Live: all steps')).toBeVisible();
  await assertDataTableMatches(TOTALS);
  await expect(activeScriptEditor.locator('.squiggly-error')).toBeHidden();
  await expect(scriptEditorContent.getByText('2 → 1 row', { exact: true })).toBeVisible();
  await expect(scriptEditorContent.getByText('3 → 2 rows')).toHaveCount(2);

  await goTo('take 1');
  await expect(activeScriptEditor.getByText('Live: all steps')).toBeVisible();
  await assertDataTableMatches(FIRST_ORDER);
  await goTo('filter');
  await expect(activeScriptEditor.getByText('Live: after line 2')).toBeVisible();
});

test('running a script shows the result of its last query', async ({
  fillScript,
  goTo,
  assertDataTableMatches,
  activeScriptEditor,
  page,
}) => {
  await fillScript(TWO_QUERIES.replace('take 1', 'take 1;'));
  await goTo('take 1');
  await expect(activeScriptEditor.getByText('Live: all steps')).toBeVisible();
  await page.keyboard.press('ControlOrMeta+Enter');
  await expect(activeScriptEditor.getByText('Query ran successfully')).toBeVisible();
  await assertDataTableMatches(TOTALS);
});

test('only the selected query runs, with the definitions that it uses', async ({
  fillScript,
  goTo,
  assertDataTableMatches,
  activeScriptEditor,
  page,
}) => {
  await fillScript(`let north = (from orders | filter region == "north")

from north
take 1

from customers`);
  await goTo('from north');
  await page.keyboard.press('Shift+ArrowDown');
  await page.keyboard.press('ControlOrMeta+Shift+Enter');
  await expect(activeScriptEditor.getByText('Showing the data after line 4')).toBeVisible();
  await assertDataTableMatches(FIRST_ORDER);
});

test('an error in one query leaves the others alone', async ({
  fillScript,
  goTo,
  assertDataTableMatches,
  activeScriptEditor,
  scriptEditorContent,
  page,
}) => {
  await fillScript(TWO_QUERIES.replace('filter region', 'filter regoin'));
  await expect(activeScriptEditor.getByText('Live: all steps')).toBeVisible();
  await assertDataTableMatches(TOTALS);
  await expect(activeScriptEditor.locator('.squiggly-error')).toHaveCount(1);
  await expect(scriptEditorContent.getByText('3 → 2 rows')).toHaveCount(1);

  await goTo('filter');
  await expect(activeScriptEditor.getByText(/^Last result\. Line 2: .*regoin/)).toBeVisible();
  await goTo('sort name');
  await expect(activeScriptEditor.getByText('Live: all steps')).toBeVisible();

  // A run is about the whole script, so it says which query is wrong.
  await activeScriptEditor.getByTestId('run-query-button').click();
  await expect(page.getByText(/^Line 2: .*regoin/)).toBeVisible();

  await goTo('filter');
  await page.keyboard.press('ControlOrMeta+.');
  await expect(page.getByText('Replace with region')).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(activeScriptEditor.locator('.squiggly-error')).toBeHidden();
});

test('a query that has no end yet leaves the one below alone', async ({
  fillScript,
  goTo,
  activeScriptEditor,
  scriptEditorContent,
  page,
}) => {
  await fillScript('from orders\ntake 2\n\nfrom customers\ntake 1');
  await expect(scriptEditorContent.getByText('2 → 1 row', { exact: true })).toBeVisible();
  await goTo('take 2');
  await page.keyboard.insertText('\nfilter (amount > 1');
  await expect(activeScriptEditor.getByText(/^Last result/)).toBeVisible();
  await expect(scriptEditorContent.getByText('2 → 1 row', { exact: true })).toBeVisible();
  await goTo('take 1');
  await expect(activeScriptEditor.getByText('Live: all steps')).toBeVisible();
});

test('one query waits for a click, and the others go on', async ({
  fillScript,
  goTo,
  activeScriptEditor,
  scriptEditorContent,
  page,
}) => {
  await fillScript(
    'from s"SELECT * FROM \'https://example.invalid/a.parquet\'"\ntake 1\n\nfrom customers\ntake 1',
  );
  await expect(activeScriptEditor.getByText('Live: all steps')).toBeVisible();
  await expect(scriptEditorContent.getByText('2 → 1 row', { exact: true })).toBeVisible();

  await goTo('from s');
  await activeScriptEditor.getByTestId('prql-live-button').hover();
  await expect(page.getByText('Live is paused, as this query reads remote data')).toBeVisible();
  await goTo('from customers');
  await expect(activeScriptEditor.getByText('Live: after line 4')).toBeVisible();
});

test('a click in the result adds a step to the query that it belongs to', async ({
  fillScript,
  goTo,
  activeScriptEditor,
  scriptEditorContent,
  assertDataTableMatches,
  page,
}) => {
  await fillScript('from orders;\n\nfrom customers\ntake 1');
  await expect(activeScriptEditor.getByText('Live: all steps')).toBeVisible();
  await goTo('from orders');
  await expect(page.getByTestId('data-table').getByText('south')).toBeVisible();
  await page
    .getByTestId('data-table')
    .getByTestId(/^data-table-cell-container-\d+_region-1$/)
    .first()
    .click({ button: 'right' });
  await page.getByTestId('prql-result-menu').getByRole('menuitem').first().click();
  const added = scriptEditorContent.locator('.view-line', { hasText: 'filter' });
  await expect(added).toContainText('region');
  await expect(added).toContainText(';');
  await assertDataTableMatches({
    data: [[2, 'south', 200]],
    columnNames: ['customer_id', 'region', 'amount'],
  });
});

test('the generated SQL has every query', async ({ fillScript, activeScriptEditor, page }) => {
  await fillScript('from orders\ntake 1\n\nfrom customers');
  await activeScriptEditor.getByTestId('show-sql-button').click();
  const sql = page.getByTestId('generated-sql');
  await expect(sql).toContainText(/orders[\s\S]*;[\s\S]*customers/);
});

test('no query of a script can write, and then none runs', async ({
  fillScript,
  activeScriptEditor,
  page,
}) => {
  await fillScript('from orders\n\nfrom s"SELECT 1 AS n; DELETE FROM orders"\n\nfrom orders');
  await activeScriptEditor.getByTestId('run-query-button').click();
  await expect(page.getByText(/A PRQL query can only read data/)).toBeVisible();
  await fillScript('from orders');
  await expect(activeScriptEditor.getByText('3 rows', { exact: true }).first()).toBeVisible();
});
