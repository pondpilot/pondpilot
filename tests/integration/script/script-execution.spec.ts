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
