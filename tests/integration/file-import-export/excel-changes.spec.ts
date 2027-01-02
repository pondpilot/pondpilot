import { expect, mergeTests } from '@playwright/test';
import * as XLSX from 'xlsx';

import { test as dataViewTest } from '../fixtures/data-view';
import { test as filePickerTest } from '../fixtures/file-picker';
import { test as fileSystemExplorerTest } from '../fixtures/file-system-explorer';
import { test as baseTest } from '../fixtures/page';
import { test as scriptEditorTest } from '../fixtures/script-editor';
import { test as scriptExplorerTest } from '../fixtures/script-explorer';
import { test as storageTest } from '../fixtures/storage';
import { test as testTmpTest } from '../fixtures/test-tmp';

const test = mergeTests(
  baseTest,
  dataViewTest,
  filePickerTest,
  fileSystemExplorerTest,
  scriptEditorTest,
  scriptExplorerTest,
  storageTest,
  testTmpTest,
);

test.use({ isolated: true });

const QUERY = 'SELECT max(B1) AS result FROM "book_Data"';

test('shows the new content of an Excel file after it was saved', async ({
  page,
  testTmp,
  storage,
  filePicker,
  addFile,
  clickFileByName,
  openFileFromExplorer,
  createScriptAndSwitchToItsTab,
  fillScript,
  runScript,
}) => {
  const path = testTmp.join('book.xlsx');
  // Both have the same size, so only the content can tell.
  const save = async (value: number | string, ...more: string[]) => {
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(
      workbook,
      XLSX.utils.aoa_to_sheet([
        ['x', value, ...more],
        ['y', 1, ...more],
      ]),
      'Data',
    );
    XLSX.writeFile(workbook, path);
    await storage.uploadFile(path, 'book.xlsx');
  };
  const table = page.getByTestId('data-table').filter({ visible: true });

  await save(1111);
  await filePicker.selectFiles(['book.xlsx']);
  await addFile();
  await clickFileByName('book');
  await openFileFromExplorer('Data');
  await expect(table.getByText('1,111')).toBeVisible();

  await createScriptAndSwitchToItsTab();
  await fillScript(QUERY);
  await runScript();
  await expect(table.getByText('1,111')).toBeVisible();

  await save(2222);
  await runScript();
  await expect(table.getByText('2,222')).toBeVisible();

  // Another column, which the view does not know.
  await save(2323, 'extra');
  await fillScript('SELECT B1, C1 FROM "book_Data"');
  await runScript();
  await expect(table.getByText('extra').first()).toBeVisible();
  // A column with another type.
  await save('words', 'more');
  await runScript();
  await expect(table.getByText('words')).toBeVisible();

  await save(3333);
  await openFileFromExplorer('Data');
  await table.getByTestId('data-table-header-cell-sort-B1').click();
  await expect(table.getByText('3,333')).toBeVisible();
});
