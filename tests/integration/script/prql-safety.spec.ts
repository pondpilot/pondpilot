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

/** Raw SQL that hides a second statement from a parser that does not know E''. */
const HIDDEN_DROP = String.raw`from s"SELECT E'\\'') SELECT 1; DROP TABLE kept --'"`;

const WRITES: [name: string, query: string][] = [
  ['a hidden statement', HIDDEN_DROP],
  ['a delete behind WITH', 'from s"SELECT 1 AS id) DELETE FROM kept --"'],
  ['a second statement', 'from s"SELECT 1) t; DROP TABLE kept; --"'],
];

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
    await fillScript('CREATE TABLE kept AS SELECT 1 AS id');
    await runScript();
    await closeAllTabsViaSpotlight();
    await searchSpotlightAndRunNamedItem('New PRQL Query');
    await expect(scriptEditorContent).toBeVisible();
  },
);

for (const [name, query] of WRITES) {
  test(`PRQL cannot change data with ${name}`, async ({
    fillScript,
    runScriptButton,
    activeScriptEditor,
    assertDataTableMatches,
    page,
  }) => {
    // Completion asks DuckDB about the steps before the cursor.
    await fillScript(`${query}\nfilter `);
    await page.keyboard.press('Control+Space');
    await expect(page.locator('.suggest-widget.visible .monaco-list-row').first()).toBeVisible();

    await fillScript(query);
    await runScriptButton.click();
    await expect(page.getByText('A PRQL query can only read data.')).toBeVisible();
    await expect(activeScriptEditor.getByText('Error running query')).toBeVisible();

    await fillScript('from kept');
    await runScriptButton.click();
    await assertDataTableMatches({ data: [[1]], columnNames: ['id'] });
  });
}

test('PRQL does not run what only looks like a statement', async ({
  fillScript,
  runScriptButton,
  assertDataTableMatches,
}) => {
  // One string for DuckDB, but the end of a string and a statement for others.
  await fillScript(String.raw`from s"SELECT E'\\'; DROP TABLE kept --' AS text"`);
  await runScriptButton.click();
  await fillScript(String.raw`from s"SELECT E'\'; DROP TABLE kept --' AS text"`);
  await runScriptButton.click();
  await assertDataTableMatches({
    data: [["'; DROP TABLE kept --"]],
    columnNames: ['text'],
  });

  await fillScript('from kept');
  await runScriptButton.click();
  await assertDataTableMatches({ data: [[1]], columnNames: ['id'] });
});
