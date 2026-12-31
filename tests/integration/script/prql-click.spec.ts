import { expect, mergeTests } from '@playwright/test';

import { test as dataViewTest } from '../fixtures/data-view';
import { test as baseTest } from '../fixtures/page';
import { test as scriptEditorTest } from '../fixtures/script-editor';
import { test as scriptExplorerTest } from '../fixtures/script-explorer';
import { test as spotlightTest } from '../fixtures/spotlight';

type ClickFixtures = {
  startPrqlWith: (setup: string, query: string) => Promise<void>;
  /** Opens the menu of a value, or of a column without a row, and picks an item. */
  pick: (item: string | RegExp, column: string, row?: number) => Promise<void>;
  expectQuery: (query: string) => Promise<void>;
};

const test = mergeTests(
  baseTest,
  scriptExplorerTest,
  scriptEditorTest,
  dataViewTest,
  spotlightTest,
).extend<ClickFixtures>({
  startPrqlWith: async (
    {
      createScriptAndSwitchToItsTab,
      fillScript,
      runScript,
      closeAllTabsViaSpotlight,
      searchSpotlightAndRunNamedItem,
      scriptEditorContent,
      activeScriptEditor,
    },
    use,
  ) => {
    await use(async (setup, query) => {
      await createScriptAndSwitchToItsTab();
      await fillScript(setup);
      await runScript();
      await closeAllTabsViaSpotlight();
      await searchSpotlightAndRunNamedItem('New PRQL Query');
      await expect(scriptEditorContent).toBeVisible();
      await fillScript(query);
      await expect(activeScriptEditor.getByText('Live: all steps')).toBeVisible();
    });
  },

  pick: async ({ page }, use) => {
    await use(async (item, column, row) => {
      const table = page.getByTestId('data-table');
      const target =
        row === undefined
          ? table.getByTestId(new RegExp(`^data-table-header-cell-container-\\d+_${column}$`))
          : table.getByTestId(new RegExp(`^data-table-cell-container-\\d+_${column}-${row}$`));
      await target.first().click({ button: 'right' });
      await page
        .getByTestId('prql-result-menu')
        .getByRole('menuitem', { name: item })
        .first()
        .click();
    });
  },

  expectQuery: async ({ page }, use) => {
    await use(async (query) => {
      await expect
        .poll(async () => {
          const lines = page.locator('[data-active-editor="true"] .view-line');
          const texts = await lines.evaluateAll((elements) =>
            elements
              .map((element) => ({
                top: element.getBoundingClientRect().top,
                // Without the row counts, which are not a part of the text.
                text: [...element.querySelectorAll('span > span')]
                  .filter((part) => !part.className.includes('prql-row-count'))
                  .map((part) => part.textContent)
                  .join('')
                  .replaceAll('\u00a0', ' '),
              }))
              .sort((left, right) => left.top - right.top)
              .map(({ text }) => text.trimEnd()),
          );
          return texts.join('\n');
        })
        .toBe(query);
    });
  },
});

const ORDERS = `CREATE TABLE orders AS SELECT * FROM (VALUES (1, 'north', 10), (2, 'south', 200), (1, 'north', 300), (3, NULL, 5)) t(customer_id, region, amount);
CREATE TABLE customers AS SELECT * FROM (VALUES (1, 'Ann'), (2, 'Bob'), (3, 'Cy')) t(customer_id, name);`;

test('builds a query with clicks', async ({
  startPrqlWith,
  pick,
  expectQuery,
  assertDataTableMatches,
  page,
}) => {
  await startPrqlWith(ORDERS, 'from orders');
  await expect(page.getByText('Right-click a value or a column to add a step')).toBeVisible();

  await pick('Keep only "north"', 'region', 0);
  await expectQuery('from orders\nfilter region == "north"');
  await assertDataTableMatches({
    data: [
      [1, 'north', 10],
      [1, 'north', 300],
    ],
    columnNames: ['customer_id', 'region', 'amount'],
  });
  await expect(page.getByText('Right-click a value or a column to add a step')).toBeHidden();

  await pick('Sort descending', 'amount');
  await pick('Remove column', 'region');
  await pick('Remove column', 'customer_id');
  await expectQuery(
    'from orders\nfilter region == "north"\nsort {-amount}\nselect !{region, customer_id}',
  );
  await assertDataTableMatches({ data: [[300], [10]], columnNames: ['amount'] });

  await page.keyboard.press('ControlOrMeta+z');
  await expectQuery('from orders\nfilter region == "north"\nsort {-amount}\nselect !{region}');
});

test('adds a step behind the one that the table shows', async ({
  startPrqlWith,
  pick,
  expectQuery,
  activeScriptEditor,
}) => {
  await startPrqlWith(ORDERS, 'from orders\ntake 3');
  await activeScriptEditor.locator('.view-line', { hasText: 'from' }).click();
  await expect(activeScriptEditor.getByText('Live: after line 1')).toBeVisible();
  await pick('Count rows per value', 'region');
  await expectQuery(
    'from orders\ngroup {region} (\n  aggregate {rows = count this}\n)\nsort {-rows}\ntake 3',
  );
  await expect(activeScriptEditor.getByText('Live: after line 5')).toBeVisible();
});

test('goes behind the visible rows when the last step has an error', async ({
  page,
  startPrqlWith,
  activeScriptEditor,
  pick,
  expectQuery,
}) => {
  await startPrqlWith(ORDERS, 'from orders');
  await page.keyboard.press('Enter');
  await page.keyboard.type('filter nothing == 1', { delay: 20 });
  await expect(activeScriptEditor.getByText('as this step has an error')).toBeVisible();
  await pick('Sort descending', 'amount');
  await expectQuery('from orders\nsort {-amount}\nfilter nothing == 1');
});

test('removing a value keeps empty ones', async ({
  startPrqlWith,
  pick,
  expectQuery,
  assertDataTableMatches,
}) => {
  await startPrqlWith(ORDERS, 'from orders\nselect {region}');
  await pick('Remove "north"', 'region', 0);
  await expectQuery('from orders\nselect {region}\nfilter region != "north" || region == null');
  await assertDataTableMatches({ data: [['south'], ['NULL']], columnNames: ['region'] });
});

test('offers no step for a name that PRQL cannot write', async ({ page, startPrqlWith, pick }) => {
  await startPrqlWith(
    'CREATE TABLE odd AS SELECT 1 AS "a`b", 2 AS "ab", 3 AS "q""q"',
    'from odd\nselect {`q"q`, `ab`}',
  );
  await pick('Summarize', 'q"q');
  await expect(page.getByTestId('data-table')).toContainText('filled');
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('from odd');
  const header = page
    .getByTestId('data-table')
    .getByTestId(/^data-table-header-cell-container-\d+_a`b$/);
  await header.click({ button: 'right' });
  await expect(page.getByTestId('prql-result-menu').getByRole('menuitem')).toHaveText([
    'Copy name',
  ]);
});

test('names the table of a column after a join', async ({
  startPrqlWith,
  pick,
  expectQuery,
  assertDataTableMatches,
  page,
}) => {
  const query = 'from o=orders\njoin c=customers (==customer_id)\nsort {c.name, o.amount}';
  await startPrqlWith(ORDERS, query);
  await pick('Keep only "Bob"', 'name', 2);
  await expectQuery(`${query}\nfilter c.name == "Bob"`);
  await expect(page.getByText('5 columns, 1 row', { exact: true })).toBeVisible();
  await pick('Keep 200 and more', 'amount', 0);
  await expectQuery(`${query}\nfilter c.name == "Bob"\nfilter o.amount >= 200`);
  await assertDataTableMatches({
    data: [[2, 'south', 200, 2, 'Bob']],
    columnNames: ['customer_id', 'region', 'amount', 'customer_id', 'name'],
  });
});

test('works while Live is off', async ({
  startPrqlWith,
  pick,
  expectQuery,
  activeScriptEditor,
  assertDataTableMatches,
}) => {
  await startPrqlWith(ORDERS, 'from orders\nselect {amount}');
  await activeScriptEditor.getByTestId('prql-live-button').click();
  await pick('Keep only 200', 'amount', 1);
  await expectQuery('from orders\nselect {amount}\nfilter amount == 200');
  await assertDataTableMatches({ data: [[200]], columnNames: ['amount'] });
});

const VALUES: [name: string, sql: string, item: RegExp][] = [
  ['tiny', '1::TINYINT', /^Keep only/],
  ['big', '9007199254740993::BIGINT', /^Keep only/],
  ['negative', '-5', /^Keep only/],
  ['money', '1234.56::DECIMAL(12,2)', /^Keep only/],
  ['precise', '0.1::DOUBLE + 0.2::DOUBLE', /^Keep only/],
  ['single', '0.1::FLOAT', /^Keep only/],
  ['small', '1e-9::DOUBLE', /^Keep only/],
  ['yes', 'true', /^Keep only/],
  ['quotes', `'it''s "so" {x} \\ é😀'`, /^Keep only/],
  ['lines', "'a' || chr(10) || 'b' || chr(9) || 'c'", /^Keep only/],
  ['empty', "''", /^Keep only/],
  ['none', 'NULL::INTEGER', /^Keep only empty/],
  ['day', "DATE '2026-02-28'", /^Keep only/],
  ['old', "DATE '0999-01-02'", /^Keep only/],
  ['moment', "TIMESTAMP '2026-01-02 03:04:05.678901'", /^Keep from/],
  ['Größe (cm)', '5', /^Keep only/],
];

test('finds the row again for every type of value', async ({
  startPrqlWith,
  pick,
  page,
  activeScriptEditor,
}) => {
  test.setTimeout(120_000);
  const columns = VALUES.map(([name, sql]) => `${sql} AS "${name}"`).join(', ');
  await startPrqlWith(
    `CREATE TABLE things AS SELECT ${columns} UNION ALL SELECT ${VALUES.map(() => 'NULL').join(', ')}`,
    'from things\ntake 1',
  );

  for (const [name, , item] of VALUES) {
    await test.step(name, async () => {
      // Each value is far enough to the right that the table has to scroll.
      await pick(item, name.replace(/[()]/g, '\\$&'), 0);
      await expect(activeScriptEditor.getByText('Live: all steps')).toBeVisible();
      await expect(activeScriptEditor.locator('.view-line', { hasText: 'filter' })).toHaveCount(1);
      await expect(page.getByText('16 columns, 1 row', { exact: true })).toBeVisible();
      await expect(activeScriptEditor.locator('.squiggly-error')).toBeHidden();
      await page.keyboard.press('ControlOrMeta+z');
      await expect(activeScriptEditor.locator('.view-line', { hasText: 'filter' })).toHaveCount(0);
    });
  }
});

test('the bar with the column summary is visible in a query tab', async ({
  createScriptAndSwitchToItsTab,
  fillScript,
  runScript,
  page,
}) => {
  await createScriptAndSwitchToItsTab();
  await fillScript('SELECT i AS amount FROM range(500) t(i)');
  await runScript();
  await page.getByTestId('data-table-header-cell-container-0_amount').click();
  await expect(page.getByText('SUM: 124,750')).toBeInViewport({ ratio: 1 });
});

test('goes behind the right step after a reload', async ({
  startPrqlWith,
  pick,
  expectQuery,
  activeScriptEditor,
  reloadPage,
  page,
}) => {
  await startPrqlWith(ORDERS, 'from orders\ntake 3');
  await activeScriptEditor.locator('.view-line', { hasText: 'from' }).click();
  await expect(activeScriptEditor.getByText('Live: after line 1')).toBeVisible();

  await reloadPage();
  await expect(page.getByTestId('data-table')).toBeVisible();
  await pick('Sort ascending', 'region');
  await expectQuery('from orders\nsort {region}\ntake 3');
});

test('adds nothing if the result belongs to another query', async ({
  startPrqlWith,
  pick,
  expectQuery,
  fillScript,
  activeScriptEditor,
  page,
}) => {
  await startPrqlWith(ORDERS, 'from orders\ntake 3');
  await activeScriptEditor.getByTestId('prql-live-button').click();
  await fillScript('from customers');
  await expect(activeScriptEditor.locator('.squiggly-error')).toBeHidden();
  await pick('Sort ascending', 'region');
  await expect(page.getByText('The query has changed since this result.')).toBeVisible();
  await expectQuery('from customers');
});

test('a value of the data cannot run anything', async ({
  startPrqlWith,
  pick,
  expectQuery,
  assertDataTableMatches,
  page,
}) => {
  const value = String.raw`\'||nextval(chr(115)) --`;
  await startPrqlWith(
    "CREATE SEQUENCE s; CREATE TABLE notes AS SELECT chr(92) || '''||nextval(chr(115)) --' AS note, 1 AS id",
    'from notes',
  );
  // PRQL cannot write this text, so the menu only has the actions of the column.
  await page
    .getByTestId('data-table')
    .getByTestId(/^data-table-cell-container-\d+_note-0$/)
    .click({ button: 'right' });
  const menu = page.getByTestId('prql-result-menu');
  await expect(menu.getByRole('menuitem', { name: 'Sort ascending' })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: /^Keep only "/ })).toBeHidden();
  await page.keyboard.press('Escape');
  await pick('Keep only 1', 'id', 0);
  await expectQuery('from notes\nfilter id == 1');
  await assertDataTableMatches({ data: [[value, 1]], columnNames: ['note', 'id'] });
});
