import { expect, mergeTests, type Page } from '@playwright/test';

import { test as dataViewTest } from '../fixtures/data-view';
import { test as fileSystemExplorerTest } from '../fixtures/file-system-explorer';
import { test as baseTest } from '../fixtures/page';
import { test as scriptEditorTest } from '../fixtures/script-editor';
import { test as scriptExplorerTest } from '../fixtures/script-explorer';

const test = mergeTests(
  baseTest,
  fileSystemExplorerTest,
  scriptExplorerTest,
  scriptEditorTest,
  dataViewTest,
);

test.use({ isolated: true });

test('warns once before reloading with files that cannot persist', async ({
  page,
  reloadPage,
  addFile,
  assertFileExplorerItems,
  openDatasourceWizard,
}) => {
  await page.addInitScript(() => {
    Reflect.deleteProperty(window, 'showSaveFilePicker');
  });
  await reloadPage();
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), addFile()]);
  await chooser.setFiles({
    name: 'example.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from('id\n1\n'),
  });
  await assertFileExplorerItems(['example']);
  await openDatasourceWizard();
  await page.getByTestId('datasource-modal-add-motherduck-card').click();
  await expect(page.getByText(/reselect any local files/)).toBeVisible();
  const prompts: string[] = [];
  page.on('dialog', async (dialog) => {
    prompts.push(dialog.type());
    await dialog.dismiss();
  });
  await page.getByRole('button', { name: 'Reload and continue' }).click();
  await expect(page.getByTestId('motherduck-token-input')).toBeVisible({ timeout: 15000 });
  expect(prompts).toEqual([]);
});

test('MotherDuck asks before switching engines and preserves the local database', async ({
  page,
  reloadPage,
  openDatasourceWizard,
  createScriptAndSwitchToItsTab,
  fillScript,
  runScript,
  getScriptEditorContent,
  assertDataTableMatches,
}) => {
  await createScriptAndSwitchToItsTab();
  await fillScript(`CREATE TABLE saved AS SELECT 42 AS answer;
    SELECT (current_setting('threads') > 1)::INT AS threaded FROM saved`);
  await runScript();
  await assertDataTableMatches({ data: [[1]], columnNames: ['threaded'] });

  await fillScript('SELECT answer FROM saved');
  await openDatasourceWizard();
  const card = page.getByTestId('datasource-modal-add-motherduck-card');
  const token = page.getByTestId('motherduck-token-input');
  await card.click();
  await expect(page.getByText(/MotherDuck requires single-threaded DuckDB/)).toBeVisible();
  await expect(token).toHaveCount(0);
  await page.getByRole('button', { name: 'Cancel' }).click();
  await card.click();
  await page.getByRole('button', { name: 'Reload and continue' }).click();
  await expect(token).toBeVisible({ timeout: 15000 });
  await expect(token).toHaveValue('');
  await page.keyboard.press('Escape');
  await expect(await getScriptEditorContent()).toContainText('SELECT answer FROM saved');

  await fillScript("SELECT current_setting('threads') AS threads, answer FROM saved");
  await runScript();
  await assertDataTableMatches({ data: [[1, 42]], columnNames: ['threads', 'answer'] });

  await reloadPage();
  await expect(token).toHaveCount(0);
  await fillScript("SELECT (current_setting('threads') > 1)::INT AS threaded_again FROM saved");
  await runScript();
  await assertDataTableMatches({ data: [[1]], columnNames: ['threaded_again'] });
});

async function setSavedConnection(page: Page, saved: boolean) {
  await page.evaluate(async (save) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('app-data');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const tx = db.transaction('data-source', 'readwrite');
    const store = tx.objectStore('data-source');
    const id = 'saved-motherduck';
    if (save) {
      store.put(
        { id, type: 'motherduck', connectionState: 'credentials-required', attachedAt: Date.now() },
        id,
      );
    } else {
      store.delete(id);
    }
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });
    db.close();
  }, saved);
}

test('saved MotherDuck connections select the base build until removed', async ({
  page,
  reloadPage,
}) => {
  const modules: string[] = [];
  page.on('request', (request) => {
    const name = new URL(request.url()).pathname.split('/').pop();
    if (name === 'duckdb-base.wasm' || name === 'duckdb-threads.wasm') modules.push(name);
  });
  await setSavedConnection(page, true);
  await reloadPage();
  expect(modules).toEqual(['duckdb-base.wasm']);
  await expect(page.getByTestId('motherduck-token-input')).toHaveCount(0);

  await setSavedConnection(page, false);
  await reloadPage();
  expect(modules).toEqual(['duckdb-base.wasm', 'duckdb-threads.wasm']);
});

test('a failed threaded worker download falls back without asking for another reload', async ({
  page,
  reloadPage,
  openDatasourceWizard,
}) => {
  let attempted = false;
  await page.route('**/duckdb-browser-threads.worker.js', (route) => {
    attempted = true;
    return route.abort();
  });
  await reloadPage();
  expect(attempted).toBe(true);
  await openDatasourceWizard();
  await page.getByTestId('datasource-modal-add-motherduck-card').click();
  await expect(page.getByTestId('motherduck-token-input')).toBeVisible();
});
