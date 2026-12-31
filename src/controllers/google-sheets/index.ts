import { persistDeleteDataSource } from '@controllers/data-source/persist';
import {
  createXlsxSheetView,
  dropViewAndUnregisterFile,
  registerFileHandle,
} from '@controllers/db/data-source';
import { getDatabaseModel, getViews } from '@controllers/db/duckdb-meta';
import { addLocalFileOrFolders } from '@controllers/file-system';
import { persistAddLocalEntry } from '@controllers/file-system/persist';
import { deleteTabByDataSourceId } from '@controllers/tab';
import type { XlsxSheetView } from '@models/data-source';
import { PERSISTENT_DB_NAME } from '@models/db-persistence';
import type { DataSourceLocalFile, LocalEntryId } from '@models/file-system';
import type { AsyncDuckDBConnectionPool } from '@services/duckdb-pool/duckdb-connection-pool';
import { useAppStore } from '@store/app-store';
import { addXlsxSheetDataSource } from '@utils/data-source';
import { markDataChanged } from '@utils/data-version';
import { downloadGoogleSheet, GoogleSheetError, GoogleSheetLink } from '@utils/google-sheets';
import {
  openGoogleSheetFile,
  removeGoogleSheetFile,
  writeGoogleSheetFile,
} from '@utils/google-sheets-storage';
import { quote } from '@utils/helpers';
import { getXlsxSheetNames, isSheetWithoutTable } from '@utils/xlsx';

/** The name of the entry, and the tabs that have no table in them. */
export type GoogleSheetResult = { name: string; tableCount: number; skippedTabs: string[] };

const running = new Map<string, Promise<GoogleSheetResult>>();

/** Two downloads of one sheet would write to the same file. */
function runOnce(
  { spreadsheetId }: GoogleSheetLink,
  task: () => Promise<GoogleSheetResult>,
): Promise<GoogleSheetResult> {
  const current = running.get(spreadsheetId);
  if (current) return current;
  const promise = task().finally(() => running.delete(spreadsheetId));
  running.set(spreadsheetId, promise);
  return promise;
}

const findEntry = ({ spreadsheetId }: GoogleSheetLink): DataSourceLocalFile | undefined =>
  Array.from(useAppStore.getState().localEntries.values()).find(
    (entry): entry is DataSourceLocalFile =>
      entry.kind === 'file' &&
      entry.fileType === 'data-source' &&
      entry.googleSheet?.spreadsheetId === spreadsheetId,
  );

/** Looks into a download before it replaces anything. */
async function findTables(
  conn: AsyncDuckDBConnectionPool,
  bytes: Uint8Array<ArrayBuffer>,
): Promise<{ tabs: string[]; skippedTabs: string[] }> {
  const names = await getXlsxSheetNames(new File([bytes], 'sheet.xlsx'));
  const fileName = `__google_sheet_${crypto.randomUUID()}.xlsx`;
  const tabs: string[] = [];
  const skippedTabs: string[] = [];
  await conn.query('LOAD excel');
  // DuckDB takes the bytes away, so it gets a copy.
  await conn.bindings.registerFileBuffer(fileName, bytes.slice());
  try {
    for (const name of names) {
      try {
        await conn.query(
          `DESCRIBE SELECT * FROM read_xlsx(${quote(fileName, { single: true })}, sheet=${quote(name, { single: true })}, ignore_errors=true)`,
        );
        tabs.push(name);
      } catch (error) {
        if (!isSheetWithoutTable(error)) throw error;
        skippedTabs.push(name);
      }
    }
  } finally {
    await conn.bindings.dropFile(fileName).catch(console.warn);
  }
  if (tabs.length === 0) throw new GoogleSheetError('This sheet has no data in any tab.');
  return { tabs, skippedTabs };
}

async function refresh(
  conn: AsyncDuckDBConnectionPool,
  entry: DataSourceLocalFile,
  link: GoogleSheetLink,
): Promise<GoogleSheetResult> {
  const { bytes } = await downloadGoogleSheet(link);
  const { tabs, skippedTabs } = await findTables(conn, bytes);

  await writeGoogleSheetFile(entry.handle, bytes);
  const fileName = `${entry.uniqueAlias}.${entry.ext}`;
  const file = await registerFileHandle(conn, entry.handle, fileName, true);

  const sources = Array.from(useAppStore.getState().dataSources.values()).filter(
    (source): source is XlsxSheetView =>
      source.type === 'xlsx-sheet' && source.fileSourceId === entry.id,
  );
  const removed = sources.filter(({ sheetName }) => !tabs.includes(sheetName));
  const kept = sources.filter(({ sheetName }) => tabs.includes(sheetName));

  const reservedViews = new Set((await getViews(conn, PERSISTENT_DB_NAME, 'main')) ?? []);
  const added = tabs
    .filter((name) => !kept.some(({ sheetName }) => sheetName === name))
    .map((name) => {
      const source = addXlsxSheetDataSource(entry, name, reservedViews) as XlsxSheetView;
      reservedViews.add(source.viewName);
      return source;
    });

  // Also the views that stay, as the columns can be others now.
  for (const { sheetName, viewName } of [...kept, ...added]) {
    await createXlsxSheetView(conn, fileName, sheetName, viewName);
  }
  for (const { id, viewName } of removed) {
    deleteTabByDataSourceId(id);
    await dropViewAndUnregisterFile(conn, viewName, undefined);
  }

  const metadata = await getDatabaseModel(conn, [PERSISTENT_DB_NAME], ['main']);
  const { _iDbConn, dataSources, databaseMetadata, localEntries, registeredFiles } =
    useAppStore.getState();
  const updatedEntry: DataSourceLocalFile = {
    ...entry,
    googleSheet: { ...link, updatedAt: Date.now() },
  };
  const newDataSources = new Map(dataSources);
  removed.forEach(({ id }) => newDataSources.delete(id));
  added.forEach((source) => newDataSources.set(source.id, source));
  useAppStore.setState(
    {
      dataSources: newDataSources,
      databaseMetadata: new Map([...databaseMetadata, ...metadata]),
      // Open tabs read again, as their entry is another object now.
      localEntries: new Map(localEntries).set(entry.id, updatedEntry),
      registeredFiles: new Map(registeredFiles).set(entry.id, file),
    },
    undefined,
    'AppStore/refreshGoogleSheet',
  );
  if (_iDbConn) {
    if (removed.length > 0) {
      await persistDeleteDataSource(
        _iDbConn,
        removed.map(({ id }) => id),
        [],
      );
    }
    await persistAddLocalEntry(
      _iDbConn,
      [[entry.id, updatedEntry]],
      added.map((source) => [source.id, source]),
    );
  }
  markDataChanged();
  return { name: entry.uniqueAlias, tableCount: tabs.length, skippedTabs };
}

async function add(
  conn: AsyncDuckDBConnectionPool,
  link: GoogleSheetLink,
): Promise<GoogleSheetResult> {
  const { title, bytes } = await downloadGoogleSheet(link);
  const { tabs, skippedTabs } = await findTables(conn, bytes);
  const handle = await openGoogleSheetFile(link, title);
  try {
    await writeGoogleSheetFile(handle, bytes);
    const { newEntries, errors } = await addLocalFileOrFolders(conn, [handle], {
      ...link,
      updatedAt: Date.now(),
    });
    const [, entry] = newEntries[0] ?? [];
    if (!entry) throw new Error(errors[0] ?? 'The sheet could not be added.');
    markDataChanged();
    return { name: entry.uniqueAlias, tableCount: tabs.length, skippedTabs };
  } catch (error) {
    await removeGoogleSheetFile(link);
    throw error;
  }
}

/**
 * Adds a shared spreadsheet, with a table for each tab. It becomes an Excel file
 * in the storage of the browser, so it also works without a connection. If it is
 * there already, it is refreshed.
 */
export const addGoogleSheet = (
  conn: AsyncDuckDBConnectionPool,
  link: GoogleSheetLink,
): Promise<GoogleSheetResult> =>
  runOnce(link, () => {
    const entry = findEntry(link);
    return entry ? refresh(conn, entry, link) : add(conn, link);
  });

/** Downloads the spreadsheet again. If that fails, the data stays as it was. */
export async function refreshGoogleSheet(
  conn: AsyncDuckDBConnectionPool,
  entryId: LocalEntryId,
): Promise<GoogleSheetResult> {
  const entry = useAppStore.getState().localEntries.get(entryId);
  if (entry?.kind !== 'file' || entry.fileType !== 'data-source' || !entry.googleSheet) {
    throw new Error('This is not a Google Sheet.');
  }
  const { spreadsheetId, isPublished } = entry.googleSheet;
  const link = { spreadsheetId, isPublished };
  return runOnce(link, () => refresh(conn, entry, link));
}
