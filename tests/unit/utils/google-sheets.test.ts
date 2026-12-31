import { afterEach, describe, expect, it, jest } from '@jest/globals';
import {
  downloadGoogleSheet,
  getGoogleSheetUrl,
  getTitleFromHeader,
  parseGoogleSheetLink,
} from '@utils/google-sheets';
import { describeGoogleSheetResult } from '@utils/google-sheets-messages';
import { isSheetWithoutTable } from '@utils/xlsx';

const ID = '1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms';
const PUBLISHED_ID = '2PACX-1vQabcdefghijklmnopqrstuvwxyz_0123456789';
const link = { spreadsheetId: ID, isPublished: false };

describe('links to Google Sheets', () => {
  it.each([
    `https://docs.google.com/spreadsheets/d/${ID}/edit?usp=sharing`,
    `https://docs.google.com/spreadsheets/d/${ID}/edit#gid=0`,
    `https://docs.google.com/spreadsheets/d/${ID}`,
    `https://docs.google.com/spreadsheets/u/1/d/${ID}/edit`,
    `https://docs.google.com/a/example.com/spreadsheets/d/${ID}/edit`,
    `  docs.google.com/spreadsheets/d/${ID}/htmlview  `,
  ])('reads %j', (text) => expect(parseGoogleSheetLink(text)).toEqual(link));

  it('reads a link from "Publish to web", which has another ID', () => {
    const published = { spreadsheetId: PUBLISHED_ID, isPublished: true };
    const text = `https://docs.google.com/spreadsheets/d/e/${PUBLISHED_ID}/pubhtml`;
    expect(parseGoogleSheetLink(text)).toEqual(published);
    expect(getGoogleSheetUrl(published)).toBe(text);
  });

  it.each([
    '',
    ID,
    `https://docs.google.com/document/d/${ID}/edit`,
    `https://docs.google.com.example.com/spreadsheets/d/${ID}/edit`,
    `https://example.com/?u=https://docs.google.com/spreadsheets/d/${ID}/edit`,
    'https://docs.google.com/spreadsheets/d/short/edit',
    `https://docs.google.com/spreadsheets/d/${ID}%2F..%2Fx/edit`,
  ])('refuses %j', (text) => expect(parseGoogleSheetLink(text)).toBeNull());
});

describe('the title of a sheet', () => {
  it.each([
    [
      `attachment; filename="Budget.xlsx"; filename*=UTF-8''Budget%202026%20%E2%82%AC.xlsx`,
      'Budget 2026 €',
    ],
    ['attachment; filename="Plain.xlsx"', 'Plain'],
    [`attachment; filename="x.xlsx"; filename*=UTF-8''a%2Fb%3A%20..%5Cc.xlsx`, 'a b .. c'],
    [`attachment; filename="Fallback.xlsx"; filename*=UTF-8''%E2%82.xlsx`, 'Fallback'],
    [`attachment; filename*=UTF-8''.xlsx`, 'Google Sheet'],
    [null, 'Google Sheet'],
  ])('takes it from %j', (header, title) => expect(getTitleFromHeader(header)).toBe(title));

  it('is not too long for a file', () => {
    expect(getTitleFromHeader(`attachment; filename="${'a'.repeat(300)}.xlsx"`)).toHaveLength(100);
  });
});

describe('the download', () => {
  const answer = (status: number, body: string, headers = {}) =>
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body, { status, headers }));
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('returns the file, and sends no cookies', async () => {
    const fetchMock = answer(200, 'PK\u0003\u0004', {
      'content-disposition': 'attachment; filename="Budget.xlsx"',
    });
    const { title, bytes } = await downloadGoogleSheet(link);
    expect([title, bytes.length]).toEqual(['Budget', 4]);
    expect(fetchMock.mock.calls[0]).toEqual([
      `https://docs.google.com/spreadsheets/d/${ID}/export?format=xlsx`,
      expect.objectContaining({ credentials: 'omit' }),
    ]);
  });

  it.each([
    [404, 'gone', /cannot find/],
    [401, 'login', /Anyone with the link/],
    [200, '<html>', /Anyone with the link/],
    [429, '', /in a few minutes/],
    [500, '', /in a few minutes/],
  ])('explains the answer %s %j', async (status, body, message) => {
    answer(status, body);
    await expect(downloadGoogleSheet(link)).rejects.toThrow(message);
  });

  it('explains a request that the browser blocks, as for a private sheet', async () => {
    jest.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('Failed to fetch'));
    await expect(downloadGoogleSheet(link)).rejects.toThrow(/Anyone with the link/);
  });
});

it('knows tabs without a table', () => {
  // As DuckDB 2.0.1 writes it, for an empty tab and for one with only a chart.
  expect(isSheetWithoutTable(new Error('Binder Error: No rows found in xlsx file'))).toBe(true);
  expect(
    isSheetWithoutTable(
      new Error('Binder Error: Sheet "Chart\n1" not found in xlsx file "a.xlsx"'),
    ),
  ).toBe(true);
  expect(isSheetWithoutTable(new Error('IO Error: Cannot open file "a.xlsx"'))).toBe(false);
});

it('says what was added', () => {
  expect(describeGoogleSheetResult({ tableCount: 1, skippedTabs: [] })).toBe('1 table.');
  expect(describeGoogleSheetResult({ tableCount: 3, skippedTabs: ['Chart'] })).toBe(
    '3 tables. Tabs without data were left out: Chart.',
  );
});
