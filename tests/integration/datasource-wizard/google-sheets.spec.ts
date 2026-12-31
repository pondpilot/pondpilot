import { expect, mergeTests, Page } from '@playwright/test';
import * as XLSX from 'xlsx';

import { test as dataViewTest } from '../fixtures/data-view';
import { test as fileSystemExplorerTest } from '../fixtures/file-system-explorer';
import { test as baseTest } from '../fixtures/page';

const test = mergeTests(baseTest, dataViewTest, fileSystemExplorerTest);

const ID = '1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms';
const LINK = `https://docs.google.com/spreadsheets/d/${ID}/edit?usp=sharing`;

type Tabs = Record<string, unknown[][]>;

function makeWorkbook(tabs: Tabs): Buffer {
  const workbook = XLSX.utils.book_new();
  for (const [name, rows] of Object.entries(tabs)) {
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(rows), name);
  }
  return XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });
}

/** Answers like Google does. Returns a function that changes the answer. */
async function mockGoogle(page: Page, tabs: Tabs) {
  let answer: Tabs | 'private' | 'missing' = tabs;
  await page.route('https://docs.google.com/**', (route) => {
    expect(route.request().url()).toBe(
      `https://docs.google.com/spreadsheets/d/${ID}/export?format=xlsx`,
    );
    if (answer === 'private') return route.abort('failed');
    if (answer === 'missing') return route.fulfill({ status: 404, body: '<html>' });
    return route.fulfill({
      body: makeWorkbook(answer),
      headers: {
        'access-control-allow-origin': '*',
        'access-control-expose-headers': 'Content-Disposition',
        'content-disposition': `attachment; filename="Shop.xlsx"; filename*=UTF-8''Shop%202026.xlsx`,
      },
    });
  });
  return (next: typeof answer) => {
    answer = next;
  };
}

const ORDERS = [
  ['region', 'amount'],
  ['north', 10],
  ['south', 20],
];

async function addSheet(page: Page, link = LINK) {
  await page.getByTestId('navbar-add-datasource-button').click();
  await page.getByTestId('datasource-modal-add-google-sheets-card').click();
  await page.getByTestId('google-sheets-link-input').fill(link);
  await page.getByTestId('google-sheets-link-input').press('Enter');
}

const openTable = (page: Page) => page.getByTestId('data-table').filter({ visible: true });

test('a shared sheet becomes tables that stay after a reload', async ({
  page,
  reloadPage,
  clickFileByName,
  assertFileExplorerItems,
  openFileFromExplorer,
}) => {
  const setAnswer = await mockGoogle(page, {
    Orders: ORDERS,
    Empty: [[]],
    "It's 1": [['a'], ['x']],
  });
  await addSheet(page);
  await expect(page.getByText('Added Shop 2026')).toBeVisible();
  await expect(page.getByText('2 tables. Tabs without data were left out: Empty.')).toBeVisible();

  // Without Google, as the data is in the browser.
  setAnswer('private');
  await reloadPage();
  await assertFileExplorerItems(['Shop 2026']);
  await clickFileByName('Shop 2026');
  await assertFileExplorerItems(['Shop 2026', "It's 1", 'Orders']);
  await openFileFromExplorer('Orders');
  await expect(openTable(page).getByText('south')).toBeVisible();
});

test('a refresh brings new rows, tabs and columns, and removes old tabs', async ({
  page,
  reloadPage,
  clickFileByName,
  clickFileMenuItemByName,
  assertFileExplorerItems,
  openFileFromExplorer,
}) => {
  const setAnswer = await mockGoogle(page, { Orders: ORDERS, Old: [['a'], ['x']] });
  await addSheet(page);
  await clickFileByName('Shop 2026');
  await openFileFromExplorer('Orders');
  await expect(openTable(page).getByText('south')).toBeVisible();

  setAnswer({
    Orders: [...ORDERS.map((row) => [...row, 'more']), ['west', 5, 'more']],
    New: [['b'], ['y']],
  });
  await clickFileMenuItemByName('Shop 2026', 'Refresh from Google');
  await expect(page.getByText('Refreshed Shop 2026')).toBeVisible();

  // The open tab reads again.
  await expect(openTable(page).getByText('west')).toBeVisible();
  await expect(openTable(page).getByText('more').first()).toBeVisible();
  await assertFileExplorerItems(['Shop 2026', 'New', 'Orders']);

  await reloadPage();
  await clickFileByName('Shop 2026');
  await assertFileExplorerItems(['Shop 2026', 'New', 'Orders']);
  await openFileFromExplorer('Orders');
  await expect(openTable(page).getByText('west')).toBeVisible();
});

test('a failed refresh keeps the data', async ({
  page,
  clickFileByName,
  clickFileMenuItemByName,
  openFileFromExplorer,
}) => {
  const setAnswer = await mockGoogle(page, { Orders: ORDERS });
  await addSheet(page);
  await clickFileByName('Shop 2026');
  await openFileFromExplorer('Orders');
  await expect(openTable(page).getByText('south')).toBeVisible();

  const failures: [Parameters<typeof setAnswer>[0], RegExp][] = [
    ['private', /Anyone with the link/],
    ['missing', /cannot find this sheet/],
    [{ Orders: [[]] }, /no data in any tab/],
  ];
  for (const [answer, message] of failures) {
    setAnswer(answer);
    await clickFileMenuItemByName('Shop 2026', 'Refresh from Google');
    await expect(page.getByText(message)).toBeVisible();
    await expect(openTable(page).getByText('south')).toBeVisible();
  }
});

test('adding a sheet again refreshes it, and a deleted one can be added again', async ({
  page,
  assertFileExplorerItems,
  clickFileMenuItemByName,
}) => {
  const setAnswer = await mockGoogle(page, { Orders: ORDERS });
  await addSheet(page);
  await assertFileExplorerItems(['Shop 2026']);

  setAnswer({ Orders: ORDERS, Second: [['a'], ['x']] });
  await addSheet(page);
  await expect(page.getByText('2 tables.')).toBeVisible();
  await assertFileExplorerItems(['Shop 2026']);

  await clickFileMenuItemByName('Shop 2026', 'Delete');
  await assertFileExplorerItems([]);
  const getStoredSheets = () =>
    page.evaluate(async () => {
      const root = await navigator.storage.getDirectory();
      const names: string[] = [];
      for await (const name of (await root.getDirectoryHandle('google-sheets')).keys()) {
        names.push(name);
      }
      return names;
    });
  await expect.poll(getStoredSheets).toEqual([]);

  await addSheet(page);
  await assertFileExplorerItems(['Shop 2026']);
  expect(await getStoredSheets()).toEqual([`shared-${ID}`]);
});

test('explains links that do not work, and keeps the form open', async ({ page }) => {
  const setAnswer = await mockGoogle(page, {});
  await addSheet(page, 'https://docs.google.com/document/d/abc/edit');
  await expect(page.getByText('This is not a link to a Google Sheet')).toBeVisible();

  setAnswer('private');
  await page.getByTestId('google-sheets-link-input').fill(LINK);
  await page.getByTestId('google-sheets-add-button').click();
  await expect(page.getByText(/Google did not let PondPilot read this sheet/)).toBeVisible();
  await expect(page.getByTestId('google-sheets-link-input')).toHaveValue(LINK);
});
