import { expect, mergeTests } from '@playwright/test';

import { test as dataViewTest } from '../fixtures/data-view';
import { test as baseTest } from '../fixtures/page';
import { test as scriptEditorTest } from '../fixtures/script-editor';
import { test as scriptExplorerTest } from '../fixtures/script-explorer';

type ConvertFixtures = {
  /** Uses the context menu of the editor, on a line. */
  convertInEditor: (line?: number) => Promise<void>;
};

const test = mergeTests(
  baseTest,
  scriptExplorerTest,
  scriptEditorTest,
  dataViewTest,
).extend<ConvertFixtures>({
  convertInEditor: async ({ page, scriptEditorContent }, use) => {
    await use(async (line = 0) => {
      await scriptEditorContent.locator('.view-line').nth(line).click({ button: 'right' });
      const item = page.getByRole('menuitem', { name: 'Convert to PRQL' });
      // Monaco ignores clicks right after a menu opened.
      await expect(async () => {
        await item.click({ timeout: 1000 });
        await expect(item).toBeHidden({ timeout: 300 });
      }).toPass();
    });
  },
});

const SETUP = `CREATE TABLE orders AS SELECT * FROM (VALUES (1, 'north', 10), (2, 'south', 200), (1, 'north', 300)) t(customer_id, region, amount);
CREATE TABLE customers AS SELECT * FROM (VALUES (1, 'Ann'), (2, 'Bob')) t(id, name);`;

test.beforeEach(async ({ createScriptAndSwitchToItsTab, fillScript, runScript }) => {
  await createScriptAndSwitchToItsTab();
  await fillScript(SETUP);
  await runScript();
});

test('a SQL query becomes a PRQL query with the same result', async ({
  fillScript,
  scriptEditorContent,
  runScriptButton,
  convertInEditor,
  page,
}) => {
  await fillScript(
    `-- Our best customers
SELECT c.name, sum(o.amount) AS total
FROM orders o JOIN customers c ON o.customer_id = c.id
WHERE o.amount > 5
GROUP BY c.name
HAVING sum(o.amount) > 100
ORDER BY total DESC
LIMIT 10;`,
  );
  await convertInEditor();

  await expect(page.getByText('Both queries return the same rows.')).toBeVisible();
  await expect(scriptEditorContent).toContainText('# Our best customers');
  await expect(scriptEditorContent).toContainText('join c=customers');
  await expect(scriptEditorContent).toContainText('filter total > 100');
  await expect(page.getByText(/^query.*\.prql$/)).toBeVisible();

  await runScriptButton.click();
  const table = page.getByTestId('data-table').filter({ visible: true });
  await expect(table.getByText('Ann')).toBeVisible();
  await expect(table.getByText('310', { exact: true })).toBeVisible();
});

test('only the statement at the cursor is converted', async ({
  fillScript,
  scriptEditorContent,
  convertInEditor,
}) => {
  await fillScript('SELECT region FROM orders;\nSELECT name FROM customers WHERE id = 1;');
  await convertInEditor(1);
  await expect(scriptEditorContent).toContainText('from customers');
  await expect(scriptEditorContent).toContainText('filter id == 1');
  await expect(scriptEditorContent).not.toContainText('orders');
});

test('a query that PRQL cannot express stays as it is', async ({
  fillScript,
  convertInEditor,
  page,
}) => {
  const convert = async (sql: string, message: string | RegExp) => {
    await fillScript(sql);
    await convertInEditor();
    await expect(page.getByText(message)).toBeVisible();
    await expect(page.getByText(/\.prql$/)).toBeHidden();
  };
  await convert('SELECT id FROM customers INTERSECT SELECT 1', /no equivalent for INTERSECT/);
  await convert('DELETE FROM customers', /Only one query that reads data/);
  await convert('SELECT FROM WHERE', /The SQL has an error/);
});

test('the list of queries converts too, but not PRQL again', async ({
  fillScript,
  scriptEditorContent,
  page,
}) => {
  await fillScript('SELECT DISTINCT region FROM orders ORDER BY region');
  const explorer = page.getByTestId('script-explorer');
  await explorer.getByText('query.sql').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Convert to PRQL' }).click();
  await expect(scriptEditorContent).toContainText('from orders');

  await explorer.getByText(/^query.*\.prql$/).click({ button: 'right' });
  await expect(page.getByRole('menuitem', { name: 'Export script' })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'Convert to PRQL' })).toBeHidden();
});

test('text with quotes and backslashes stays text', async ({
  fillScript,
  convertInEditor,
  runScriptButton,
  scriptEditorContent,
  page,
}) => {
  await fillScript(
    String.raw`SELECT id, '\''||nextval(chr(115)) --' AS note FROM customers -- it's`,
  );
  // The editor may close the last quote, which is in a comment.
  await convertInEditor();
  await expect(page.getByText('Both queries return the same rows.')).toBeVisible();
  await expect(scriptEditorContent).toContainText('from customers');
  await runScriptButton.click();
  const table = page.getByTestId('data-table').filter({ visible: true });
  await expect(table.getByText(String.raw`\'||nextval(chr(115)) --`).first()).toBeVisible();
});
