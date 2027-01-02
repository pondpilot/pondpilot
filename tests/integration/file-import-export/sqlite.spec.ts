import { copyFileSync, writeFileSync } from 'fs';
import { DatabaseSync } from 'node:sqlite';

import { expect, mergeTests, Page } from '@playwright/test';

import { createSqliteFile } from '../../utils';
import { test as dataViewTest } from '../fixtures/data-view';
import { test as dbExplorerTest } from '../fixtures/db-explorer';
import { test as filePickerTest } from '../fixtures/file-picker';
import { test as fileSystemExplorerTest } from '../fixtures/file-system-explorer';
import { test as notificationsTest } from '../fixtures/notifications';
import { test as baseTest } from '../fixtures/page';
import { test as scriptEditorTest } from '../fixtures/script-editor';
import { test as scriptExplorerTest } from '../fixtures/script-explorer';
import { test as storageTest } from '../fixtures/storage';
import { test as testTmpTest } from '../fixtures/test-tmp';

const test = mergeTests(
  baseTest,
  dataViewTest,
  dbExplorerTest,
  filePickerTest,
  fileSystemExplorerTest,
  notificationsTest,
  scriptEditorTest,
  scriptExplorerTest,
  storageTest,
  testTmpTest,
);

test.use({ isolated: true });

const dismissNotifications = async (page: Page) => {
  const buttons = page.locator('.mantine-Notifications-notification .mantine-CloseButton-root');
  while ((await buttons.count()) > 0) {
    const count = await buttons.count();
    await buttons.first().click();
    await expect(buttons).not.toHaveCount(count);
  }
};

const SHOP = `
  CREATE TABLE customer (id INTEGER PRIMARY KEY, name TEXT);
  INSERT INTO customer VALUES (1, 'Ann'), (2, 'Bob');
  CREATE TABLE "order" (id INTEGER PRIMARY KEY, customer_id INTEGER, amount REAL);
  INSERT INTO "order" VALUES (1, 1, 10.5), (2, 1, 20), (3, 2, 5);
  CREATE VIEW totals AS
    SELECT name, sum(amount) AS total FROM customer JOIN "order" ON customer.id = customer_id
    GROUP BY name ORDER BY name;`;

test('opens SQLite files with their views, and keeps them after a reload', async ({
  page,
  testTmp,
  storage,
  filePicker,
  addFile,
  assertDBExplorerItems,
  clickDBByName,
  getDBNodeByName,
  assertDataTableMatches,
  createScriptAndSwitchToItsTab,
  fillScript,
  runScript,
  reloadPage,
  renameDBInExplorer,
  clickDBNodeMenuItemByName,
}) => {
  const names = ['shop.sqlite', 'other.db', 'third.sqlite3'];
  for (const name of names) {
    createSqliteFile(testTmp.join(name), SHOP);
    await storage.uploadFile(testTmp.join(name), name);
  }
  await filePicker.selectFiles(names);
  await addFile();
  await assertDBExplorerItems(['other', 'shop', 'third']);

  const openTotals = async () => {
    await clickDBByName('shop');
    await (await getDBNodeByName('main')).click();
    await (await getDBNodeByName('totals')).click();
    await assertDataTableMatches({
      columnNames: ['name', 'total'],
      data: [
        ['Ann', '30.5'],
        ['Bob', '5'],
      ],
    });
  };
  await openTotals();

  await createScriptAndSwitchToItsTab();
  await fillScript(
    'SELECT c.name, count(*) AS orders FROM shop.customer c JOIN other."order" o ON o.customer_id = c.id GROUP BY ALL ORDER BY ALL',
  );
  await runScript();
  const table = page.getByTestId('data-table').filter({ visible: true });
  await expect(table.getByText('Bob')).toBeVisible();
  await expect(table.getByText('orders')).toBeVisible();

  await reloadPage();
  await assertDBExplorerItems(['other', 'shop', 'third']);
  await expect(page.getByText('could not be accessed')).toBeHidden();
  await runScript();
  await expect(table.getByText('Ann')).toBeVisible();

  await renameDBInExplorer({
    oldName: 'shop',
    newName: 'store',
    expectedNameInExplorer: 'store (shop)',
  });
  await clickDBNodeMenuItemByName('third', 'Delete');
  await assertDBExplorerItems(['other', 'store (shop)']);
  await fillScript('SELECT total * 2 AS twice FROM store.totals');
  await runScript();
  await expect(table.getByText('61', { exact: true })).toBeVisible();
});

test('shows what another program changed in the file', async ({
  page,
  testTmp,
  storage,
  filePicker,
  addFile,
  createScriptAndSwitchToItsTab,
  fillScript,
  runScript,
}) => {
  const path = testTmp.join('live.sqlite');
  const table = page.getByTestId('data-table').filter({ visible: true });
  createSqliteFile(path, 'CREATE TABLE t (i INTEGER); INSERT INTO t VALUES (1111)');
  await storage.uploadFile(path, 'live.sqlite');
  await filePicker.selectFiles(['live.sqlite']);
  await addFile();
  await createScriptAndSwitchToItsTab();
  await fillScript('SELECT max(i) AS result FROM live.t');
  await runScript();
  await expect(table.getByText('1,111')).toBeVisible();

  createSqliteFile(path, 'INSERT INTO t VALUES (2222); CREATE TABLE added (j INTEGER)');
  await storage.uploadFile(path, 'live.sqlite');
  await runScript();
  await expect(table.getByText('2,222')).toBeVisible();
  await fillScript('SELECT count(*) + 3333 AS result FROM live.added');
  await runScript();
  await expect(table.getByText('3,333')).toBeVisible();
});

test('warns when the newest changes may be missing', async ({
  testTmp,
  storage,
  filePicker,
  addFile,
  addFolder,
  expectNotificationWithText,
  assertDBExplorerItems,
  reloadPage,
  page,
}) => {
  // While a program has the database open, its changes stay in the other file.
  const db = new DatabaseSync(testTmp.join('busy.db'));
  db.exec('PRAGMA journal_mode = WAL; CREATE TABLE t (i INTEGER)');
  db.exec('PRAGMA wal_checkpoint(TRUNCATE); INSERT INTO t VALUES (1)');
  copyFileSync(testTmp.join('busy.db'), testTmp.join('copy.db'));
  copyFileSync(testTmp.join('busy.db-wal'), testTmp.join('copy.db-wal'));
  db.close();
  await storage.uploadFile(testTmp.join('copy.db'), 'alone.db');
  await storage.uploadFile(testTmp.join('copy.db'), 'folder/pending.db');
  await storage.uploadFile(testTmp.join('copy.db-wal'), 'folder/pending.db-wal');
  await storage.uploadFile(testTmp.join('busy.db'), 'folder/closed.db');

  const title = 'Recent changes may be missing';
  await filePicker.selectFiles(['alone.db']);
  await addFile();
  await expectNotificationWithText(title, /alone\.db-wal/);
  await dismissNotifications(page);

  // In a folder, the app can look.
  await filePicker.selectDir('folder');
  await addFolder();
  await expectNotificationWithText(title, /pending\.db-wal/);
  await expect(page.getByText(/closed\.db-wal/)).toBeHidden();
  await assertDBExplorerItems(['alone', 'closed', 'pending']);

  // The app knows the files of a folder again, also those whose name says little.
  await reloadPage();
  await assertDBExplorerItems(['alone', 'closed', 'pending']);
});

test('tells apart what a .db file is, and refuses files that DuckDB cannot list', async ({
  page,
  testTmp,
  storage,
  filePicker,
  addFile,
  assertDBExplorerItems,
  createScriptAndSwitchToItsTab,
  fillScript,
  runScript,
  clickDBByName,
  getDBNodeByName,
}) => {
  createSqliteFile(testTmp.join('good.db'), SHOP);
  // One broken view must not hide the rest.
  createSqliteFile(
    testTmp.join('views.db'),
    'CREATE TABLE gone (i INTEGER); CREATE VIEW broken AS SELECT * FROM gone; CREATE VIEW fine AS SELECT 1 AS one; DROP TABLE gone; CREATE TABLE t (i INTEGER)',
  );
  writeFileSync(testTmp.join('thumbs.db'), Buffer.alloc(4096, 7));
  const damaged = Buffer.alloc(4096, 0xab);
  damaged.write('SQLite format 3\0');
  damaged.set([0x10, 0, 1, 1, 0, 64, 32, 32], 16);
  writeFileSync(testTmp.join('damaged.db'), damaged);

  const names = ['good.db', 'views.db', 'thumbs.db', 'damaged.db'];
  for (const name of names) await storage.uploadFile(testTmp.join(name), name);
  await filePicker.selectFiles(names);
  await addFile();

  await expect(page.getByText('1 files were not added because they are not')).toBeVisible();
  await expect(page.getByText(/Failed to import damaged/)).toBeVisible();
  await dismissNotifications(page);
  await assertDBExplorerItems(['good', 'views']);
  await clickDBByName('views');
  await (await getDBNodeByName('main')).click();
  await expect(await getDBNodeByName('fine')).toBeVisible();

  // The lists of all databases still work.
  await createScriptAndSwitchToItsTab();
  await fillScript("SELECT count(*) AS n FROM duckdb_columns WHERE database_name = 'good'");
  await runScript();
  await expect(page.getByTestId('data-table').getByText('5', { exact: true })).toBeVisible();
});

test('explains values of another type than their column', async ({
  page,
  testTmp,
  storage,
  filePicker,
  addFile,
  clickDBByName,
  getDBNodeByName,
  createScriptAndSwitchToItsTab,
  fillScript,
  runScript,
}) => {
  createSqliteFile(
    testTmp.join('mixed.sqlite'),
    "CREATE TABLE t (i INTEGER); INSERT INTO t VALUES (1), ('abc')",
  );
  await storage.uploadFile(testTmp.join('mixed.sqlite'), 'mixed.sqlite');
  await filePicker.selectFiles(['mixed.sqlite']);
  await addFile();
  await clickDBByName('mixed');
  await (await getDBNodeByName('main')).click();
  await (await getDBNodeByName('t')).click();
  await expect(page.getByText(/SET sqlite_all_varchar = true/).first()).toBeVisible();

  // What the message suggests has to work.
  await createScriptAndSwitchToItsTab();
  await fillScript('SET sqlite_all_varchar = true; SELECT * FROM mixed.t');
  await runScript();
  await expect(
    page.getByTestId('data-table').filter({ visible: true }).getByText('abc'),
  ).toBeVisible();
});
