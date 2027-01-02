import { mergeTests } from '@playwright/test';

import { test as dataViewTest } from '../fixtures/data-view';
import { test as pageTest } from '../fixtures/page';
import { test as scriptEditorTest } from '../fixtures/script-editor';
import { test as scriptExplorerTest } from '../fixtures/script-explorer';

const test = mergeTests(pageTest, scriptExplorerTest, scriptEditorTest, dataViewTest);

test.use({ isolated: true });

test('reopens checkpointed data from a fresh OPFS database', async ({
  createScriptAndSwitchToItsTab,
  fillScript,
  runScript,
  reloadPage,
  assertDataTableMatches,
}) => {
  await createScriptAndSwitchToItsTab();
  await fillScript('CREATE TABLE persisted_probe AS SELECT 42 AS answer;');
  await runScript();
  await fillScript('CHECKPOINT pondpilot;');
  await runScript();

  await reloadPage();
  await fillScript('SELECT answer FROM persisted_probe;');
  await runScript();

  await assertDataTableMatches({ columnNames: ['answer'], data: [[42]] });
});
