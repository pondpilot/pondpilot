import { expect, mergeTests } from '@playwright/test';

import { test as baseTest } from '../fixtures/page';
import { test as scriptEditorTest } from '../fixtures/script-editor';
import { test as scriptExplorerTest } from '../fixtures/script-explorer';

const test = mergeTests(baseTest, scriptExplorerTest, scriptEditorTest);

test.beforeEach(async ({ page, reloadPage }) => {
  await page.evaluate(() =>
    localStorage.setItem('pondpilot-editor-preferences', JSON.stringify({ formatOnRun: true })),
  );
  await reloadPage();
});

test('Format on run formats the script', async ({
  createScriptAndSwitchToItsTab,
  fillScript,
  runScript,
  scriptEditorContent,
}) => {
  await createScriptAndSwitchToItsTab();
  await fillScript('select 1 as first_one');
  await runScript();
  await expect(scriptEditorContent).toContainText('SELECT');
  await expect(scriptEditorContent).toContainText('first_one');
});

test('Format on run keeps the rest of the script when running a selection', async ({
  createScriptAndSwitchToItsTab,
  fillScript,
  scriptEditorContent,
  page,
  reloadPage,
}) => {
  await createScriptAndSwitchToItsTab();
  await fillScript('select 1 as first_one;\nselect 2 as second_one;');
  await scriptEditorContent.locator('.view-line', { hasText: 'second_one' }).click();
  await page.keyboard.press('Home');
  await page.keyboard.press('Shift+End');
  await page.keyboard.press('ControlOrMeta+Shift+Enter');
  await expect(page.getByTestId('data-table')).toContainText('second_one');

  // The editor updates a moment after the run. Check what was saved.
  await reloadPage();
  await expect(scriptEditorContent).toContainText('second_one');
  await expect(scriptEditorContent).toContainText('first_one');
});
