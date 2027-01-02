import { expect, mergeTests } from '@playwright/test';

import { test as dataViewTest } from '../fixtures/data-view';
import { test as baseTest } from '../fixtures/page';
import { test as scriptEditorTest } from '../fixtures/script-editor';
import { test as scriptExplorerTest } from '../fixtures/script-explorer';
import { test as tabTest } from '../fixtures/tab';

const test = mergeTests(baseTest, scriptExplorerTest, scriptEditorTest, dataViewTest, tabTest);

test('Create and run simple script', async ({
  createScriptAndSwitchToItsTab,
  fillScript,
  runScript,
  assertDataTableMatches,
}) => {
  await createScriptAndSwitchToItsTab();
  await fillScript('select 1');
  await runScript();
  await assertDataTableMatches({
    data: [[1]],
    columnNames: ['1'],
  });
});

// Also a guard for a run that never ended: the editor of the other tab cancelled it.
test('Shortcuts belong to the editor that has the focus', async ({
  page,
  createScriptAndSwitchToItsTab,
  fillScript,
  switchToTab,
  runScriptWithHotkey,
  assertDataTableMatches,
  getScriptEditorContent,
}) => {
  await createScriptAndSwitchToItsTab();
  await fillScript('select 1 as first_tab');
  // Its editor stays on the page, and was added after the first one.
  await createScriptAndSwitchToItsTab();
  await fillScript('select 2 as second_tab');

  await switchToTab('query');
  await runScriptWithHotkey();
  await assertDataTableMatches({ data: [[1]], columnNames: ['first_tab'] });

  // Tab takes the suggestion of this editor.
  await fillScript('');
  await page.keyboard.type('sele', { delay: 50 });
  await expect(page.locator('.suggest-widget.visible .monaco-list-row').first()).toBeVisible();
  await page.keyboard.press('Tab');
  await expect(await getScriptEditorContent()).toContainText(/select/i);

  await switchToTab('query_1');
  await expect(await getScriptEditorContent()).toContainText('select 2 as second_tab');
});

test('Shortcuts of the SQL editor use the current values', async ({
  page,
  createScriptAndSwitchToItsTab,
  fillScript,
  scriptEditorContent,
}) => {
  await createScriptAndSwitchToItsTab();
  await fillScript('select 1');
  const getFontSize = () =>
    scriptEditorContent
      .locator('.view-lines')
      .evaluate((element) => parseFloat(getComputedStyle(element).fontSize));
  const before = await getFontSize();
  for (let index = 1; index <= 3; index += 1) {
    await page.keyboard.press('ControlOrMeta+=');
    await expect.poll(getFontSize).toBeCloseTo(before + index * 1.6, 1);
  }
});

test('Iceberg loads on first use from SQL', async ({
  createScriptAndSwitchToItsTab,
  fillScript,
  runScript,
  assertDataTableMatches,
}) => {
  await createScriptAndSwitchToItsTab();
  const status =
    "SELECT loaded::INT AS iceberg_loaded FROM duckdb_extensions() WHERE extension_name = 'iceberg'";
  await fillScript(status);
  await runScript();
  await assertDataTableMatches({ data: [[0]], columnNames: ['iceberg_loaded'] });

  await fillScript(`CREATE SECRET catalog_auth (TYPE iceberg, TOKEN 'test'); ${status}`);
  await runScript();
  await assertDataTableMatches({ data: [[1]], columnNames: ['iceberg_loaded'] });
});

test('HTTPFS loads for an S3 secret while read_stat stays unloaded', async ({
  createScriptAndSwitchToItsTab,
  fillScript,
  runScript,
  assertDataTableMatches,
}) => {
  await createScriptAndSwitchToItsTab();
  const status = `SELECT
    count(*) FILTER (WHERE extension_name = 'httpfs') AS httpfs_loaded,
    count(*) FILTER (WHERE extension_name = 'read_stat') AS read_stat_loaded
    FROM duckdb_extensions() WHERE loaded`;
  const columnNames = ['httpfs_loaded', 'read_stat_loaded'];
  await fillScript(`-- read_stat('example.sav')\n${status}`);
  await runScript();
  await assertDataTableMatches({ data: [[0, 0]], columnNames });

  await fillScript(`CREATE OR REPLACE SECRET cloud_auth
    (TYPE s3, KEY_ID 'test', SECRET 'test', REGION 'us-east-1'); ${status}`);
  await runScript();
  await assertDataTableMatches({ data: [[1, 0]], columnNames });
});

test('a script transaction can see read_stat before defining a table macro', async ({
  createScriptAndSwitchToItsTab,
  fillScript,
  runScript,
  assertDataTableMatches,
}) => {
  await createScriptAndSwitchToItsTab();
  await fillScript(`
    CREATE TEMP TABLE available AS
      SELECT count(*) AS readers FROM duckdb_functions() WHERE function_name = 'read_stat';
    CREATE TEMP MACRO "données"(filename) AS TABLE
      SELECT * FROM "read_stat" /* SPSS */ (filename, format='sav');
    SELECT readers FROM available;
  `);
  await runScript();
  await assertDataTableMatches({ data: [[1]], columnNames: ['readers'] });
});

test.describe('Multithreaded DuckDB', () => {
  test.use({ isolated: true });

  test('loads the threaded extensions on demand', async ({
    createScriptAndSwitchToItsTab,
    fillScript,
    runScript,
    assertDataTableMatches,
  }) => {
    await createScriptAndSwitchToItsTab();
    const status = `SELECT (current_setting('threads') > 1)::INT AS threaded,
      count(*) AS extensions FROM duckdb_extensions()
      WHERE loaded AND extension_name IN ('iceberg', 'httpfs', 'read_stat')`;
    const columnNames = ['threaded', 'extensions'];
    await fillScript(status);
    await runScript();
    await assertDataTableMatches({ data: [[1, 0]], columnNames });

    await fillScript(`CREATE SECRET cloud_auth (TYPE s3, KEY_ID 'test', SECRET 'test', REGION 'us-east-1');
      CREATE SECRET catalog_auth (TYPE iceberg, TOKEN 'test');
      CREATE TEMP MACRO read_sav(filename) AS TABLE SELECT * FROM read_stat(filename, format='sav');
      ${status}`);
    await runScript();
    await assertDataTableMatches({ data: [[1, 3]], columnNames });
  });
});
