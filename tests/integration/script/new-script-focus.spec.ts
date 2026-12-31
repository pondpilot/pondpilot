import { expect, Locator, mergeTests } from '@playwright/test';

import { test as baseTest } from '../fixtures/page';
import { test as scriptEditorTest } from '../fixtures/script-editor';
import { test as scriptExplorerTest } from '../fixtures/script-explorer';
import { test as spotlightTest } from '../fixtures/spotlight';
import { test as tabTest } from '../fixtures/tab';

const test = mergeTests(baseTest, scriptExplorerTest, scriptEditorTest, spotlightTest, tabTest);

/** What has the focus while somebody types. */
const getInput = (editor: Locator) => editor.locator('.native-edit-context, textarea').first();

for (const [name, action, text] of [
  ['SQL', 'create-new-script', 'select 1'],
  ['PRQL', 'create-new-prql-script', 'from orders'],
]) {
  test(`a new ${name} script from the command palette is ready for typing`, async ({
    openSpotlight,
    scriptEditorContent,
    page,
  }) => {
    // The first one opens from the start page, the second one from another editor.
    for (const line of [text, `${text} + 1`]) {
      await openSpotlight({ trigger: 'hotkey' });
      await page.getByTestId('spotlight-search').fill('New');
      await page.getByTestId(`spotlight-action-${action}`).click();
      await expect(scriptEditorContent.locator('.view-line')).toHaveText('');
      await expect(getInput(scriptEditorContent)).toBeFocused();
      // The palette gives the focus back a moment after it has closed.
      // eslint-disable-next-line playwright/no-wait-for-timeout
      await page.waitForTimeout(400);
      await page.keyboard.type(line);
      await page.keyboard.press('Escape');
      await expect(scriptEditorContent).toContainText(line);
    }
  });
}

test('closing the command palette goes back to the editor', async ({
  createScriptAndSwitchToItsTab,
  fillScript,
  scriptEditorContent,
  page,
}) => {
  await createScriptAndSwitchToItsTab();
  await fillScript('select 1');
  await page.keyboard.press('ControlOrMeta+k');
  await expect(page.getByTestId('spotlight-search')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('spotlight-search')).toBeHidden();
  await expect(getInput(scriptEditorContent)).toBeFocused();
});

test('a script that was open before does not take the focus after a reload', async ({
  createScriptAndSwitchToItsTab,
  fillScript,
  runScript,
  scriptEditorContent,
  reloadPage,
}) => {
  await createScriptAndSwitchToItsTab();
  await fillScript('select 12345');
  await runScript();
  await reloadPage();
  await expect(scriptEditorContent).toContainText('12345');
  await expect(getInput(scriptEditorContent)).not.toBeFocused();
});
