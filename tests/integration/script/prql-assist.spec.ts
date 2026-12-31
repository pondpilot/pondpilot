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

const SETUP = `CREATE TABLE orders AS SELECT * FROM (VALUES (1, 'north west', 10), (2, 'south', 200), (1, 'north west', 300), (3, NULL, 5)) t(customer_id, region, amount);
CREATE TABLE customers AS SELECT * FROM (VALUES (1, 'Ann'), (2, 'Bob')) t(customer_id, name);`;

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

test('an empty query offers the tables', async ({
  page,
  activeScriptEditor,
  scriptEditorContent,
}) => {
  await page.getByTestId('prql-start').getByRole('button', { name: 'orders' }).click();
  await expect(scriptEditorContent).toContainText('from orders');
  await expect(activeScriptEditor.getByText('Live: all steps')).toBeVisible();
  await expect(page.getByText('3 columns, 4 rows', { exact: true })).toBeVisible();
  await expect(page.getByTestId('prql-start')).toBeHidden();
});

test('suggests the values of a column, the most frequent first', async ({
  page,
  fillScript,
  scriptEditorContent,
  assertDataTableMatches,
}) => {
  await fillScript('from orders\nfilter region == ');
  await page.keyboard.type('"');
  const suggestions = page.locator('.suggest-widget.visible .monaco-list-row');
  await expect(suggestions.first()).toContainText('north west');
  await expect(suggestions.first()).toContainText('2 rows');
  await page.keyboard.type('sou');
  await expect(suggestions).toHaveCount(1);
  await page.keyboard.press('Enter');
  await page.keyboard.type(' && amount > 1');
  await expect(scriptEditorContent).toContainText('filter region == "south" && amount > 1');
  await assertDataTableMatches({
    data: [[2, 'south', 200]],
    columnNames: ['customer_id', 'region', 'amount'],
  });
});

test('a complete step leaves the Enter key alone, and a list on several lines has columns', async ({
  page,
  fillScript,
  scriptEditorContent,
  assertDataTableMatches,
}) => {
  await fillScript('from orders\nfilter region == ');
  await page.keyboard.type('"south');
  await page.keyboard.press('Escape');
  await page.keyboard.type('"');
  await assertDataTableMatches({
    data: [[2, 'south', 200]],
    columnNames: ['customer_id', 'region', 'amount'],
  });
  // With a list open, Enter would insert the first suggestion.
  await page.keyboard.press('Enter');
  await page.keyboard.type('select {', { delay: 50 });
  const suggestions = page.locator('.suggest-widget.visible .monaco-list-row');
  await expect(suggestions.first()).toContainText('customer_id');
  await page.keyboard.press('Enter');
  await page.keyboard.type('region, ');
  await expect(suggestions.first()).toContainText('customer_id');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(scriptEditorContent).toContainText('region, amount');
  await page.keyboard.press('Shift+Home');
  await page.keyboard.type('amo');
  await expect(suggestions.first()).toContainText('amount');
  await page.keyboard.press('Tab');
  await expect(scriptEditorContent).toContainText('filter region == "south"');
  await assertDataTableMatches({ data: [[200]], columnNames: ['amount'] });
});

test('a chosen step goes on with its columns', async ({
  page,
  fillScript,
  scriptEditorContent,
}) => {
  await fillScript('from orders\n');
  await page.keyboard.type('fil', { delay: 50 });
  const suggestions = page.locator('.suggest-widget.visible .monaco-list-row');
  await expect(suggestions.first()).toContainText('filter');
  await page.keyboard.press('Tab');
  await expect(suggestions.first()).toContainText('customer_id');
  await page.keyboard.type('reg', { delay: 50 });
  await expect(suggestions.first()).toContainText('region');
  await page.keyboard.press('Tab');
  await expect(scriptEditorContent).toContainText('filter region');
});

test('replaces the whole text with a suggested value', async ({
  page,
  fillScript,
  scriptEditorContent,
}) => {
  await fillScript('from orders\nfilter region == "north" && amount > 1');
  await scriptEditorContent.locator('.view-line', { hasText: 'filter' }).click();
  await page.keyboard.press('Home');
  // Into the text, behind `no`.
  for (let index = 0; index < 'filter region == "no'.length; index += 1) {
    await page.keyboard.press('ArrowRight');
  }
  await page.keyboard.press('Control+Space');
  await expect(page.locator('.suggest-widget.visible .monaco-list-row').first()).toContainText(
    'north west',
  );
  await page.keyboard.press('Enter');
  await expect(scriptEditorContent).toContainText('filter region == "north west" && amount > 1');
});

test('knows which table of a join has a column', async ({
  page,
  fillScript,
  scriptEditorContent,
}) => {
  await fillScript('from orders\njoin customers (==customer_id)\nfilter name == "Bob"');
  await expect(scriptEditorContent.locator('.squiggly-error')).toBeVisible();
  const menu = page.locator('.action-widget');
  await expect(async () => {
    await page.keyboard.press('Escape');
    await page.keyboard.press('ControlOrMeta+.');
    await expect(menu).toContainText('Replace with customers.name', { timeout: 1000 });
    await expect(menu).not.toContainText('orders.name', { timeout: 100 });
  }).toPass();
  await page.keyboard.press('Enter');
  await expect(scriptEditorContent.locator('.view-lines')).toContainText('customers.name');
});

test('suggests a join with its condition', async ({ page, fillScript, scriptEditorContent }) => {
  await fillScript('from orders\njoin ');
  await page.keyboard.press('Control+Space');
  const suggestions = page.locator('.suggest-widget.visible .monaco-list-row');
  await expect(suggestions.first()).toContainText('customers (==customer_id)');
  await page.keyboard.press('Enter');
  await expect(scriptEditorContent).toContainText('join customers (==customer_id)');
  await expect(page.getByText('5 columns, 3 rows', { exact: true })).toBeVisible();
});

test('explains columns, steps and functions', async ({
  page,
  fillScript,
  activeScriptEditor,
  scriptEditorContent,
}) => {
  await fillScript(
    'from orders\nderive {net = amount * 0.8}\nderive {rounded = math.round 0 net}\nfilter rounded > 5',
  );
  await expect(activeScriptEditor.getByText('Live: all steps')).toBeVisible();
  // The counts move the text, which closes an open tooltip.
  await expect(scriptEditorContent.getByText('4 → 3 rows')).toBeVisible();
  const hover = page.locator('.monaco-hover:visible');
  const word = (line: string, text: string) =>
    scriptEditorContent
      .locator('.view-line', { hasText: line })
      .locator('span > span', { hasText: text })
      .first();

  await word('filter', 'rounded').hover();
  await expect(hover).toContainText('rounded DECIMAL');
  await expect(hover).toContainText('rounded = math.round 0 net');
  await expect(hover).toContainText('net = amount * 0.8');
  await expect(hover).toContainText('4 different');

  await page.mouse.move(0, 0);
  await expect(hover).toBeHidden();
  await word('filter', 'filter').hover();
  await expect(hover).toContainText('Keeps the rows for which the condition is true.');
});

test('shows the parameters of a function', async ({ page, fillScript }) => {
  await fillScript('from orders\nderive x = math.round');
  await page.keyboard.press('Escape');
  await page.keyboard.type(' ');
  await expect(page.locator('.parameter-hints-widget.visible')).toContainText(
    'math.round digits column',
  );
});

test('formats a query with comments', async ({ page, fillScript, scriptEditorContent }) => {
  await fillScript('from   orders # all of them\nfilter amount>100 | take   5');
  await page.keyboard.press('ControlOrMeta+Shift+F');
  await expect(scriptEditorContent).toContainText('from orders # all of them');
  await expect(scriptEditorContent).toContainText('filter amount > 100');
  await expect(scriptEditorContent.locator('.view-line', { hasText: /^take/ })).toBeVisible();
});

test('says when the table shows an older result', async ({
  page,
  fillScript,
  activeScriptEditor,
}) => {
  await fillScript('from orders\ntake 2');
  await expect(activeScriptEditor.getByText('Live: all steps')).toBeVisible();
  await page.keyboard.type('\nfilter amount >');
  await expect(
    activeScriptEditor.getByText(/^Last result\. Line 3: Something is missing/),
  ).toBeVisible();
  await page.keyboard.type(' 5');
  await expect(activeScriptEditor.getByText('Live: all steps')).toBeVisible();
});

test('an explanation cannot load anything from the web', async ({
  page,
  fillScript,
  activeScriptEditor,
  scriptEditorContent,
}) => {
  const requests: string[] = [];
  page.on('request', (request) => requests.push(request.url()));
  const image = '![x](http://localhost:6173/leak.png)';
  await fillScript(
    [
      'let hidden = (from orders | derive b = "```")',
      `from s"""SELECT from_json('{{}}', '{{"\`${image}\`":"INTEGER"}}') AS shape"""`,
      `derive again = """\`\`\` ${image}"""`,
      'filter again != "" && shape != null',
    ].join('\n'),
  );
  await expect(activeScriptEditor.getByText('Live: all steps')).toBeVisible();
  const hover = page.locator('.monaco-hover:visible');
  const word = (text: string) =>
    scriptEditorContent
      .locator('.view-line', { hasText: 'filter' })
      .locator('span > span', { hasText: text })
      .first();
  await word('shape').hover();
  await expect(hover).toContainText('shape STRUCT');
  await page.mouse.move(0, 0);
  await expect(hover).toBeHidden();
  await word('again').hover();
  await expect(hover).toContainText('again VARCHAR');
  expect(requests.filter((url) => url.includes('leak'))).toEqual([]);
});
