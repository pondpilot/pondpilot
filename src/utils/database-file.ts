import { LocalDatabaseFileExt, LocalEntry } from '@models/file-system';

/** Where the first page of an SQLite file tells how to read it. */
const SQLITE_READ_VERSION_OFFSET = 19;
const SQLITE_READ_VERSION_WAL = 2;
const DUCKDB_MAGIC_OFFSET = 8;

export type DatabaseFileInfo = {
  /** What the content is, or null if it is no database that DuckDB can open. */
  ext: LocalDatabaseFileExt | null;
  /** If SQLite first writes changes to another file, next to the database. */
  usesWal: boolean;
};

/**
 * Looks at the content, as both DuckDB and SQLite use `.db`, and so do many others.
 */
export async function readDatabaseFileInfo(file: Blob): Promise<DatabaseFileInfo> {
  const header = new Uint8Array(await file.slice(0, 20).arrayBuffer());
  const text = String.fromCharCode(...header);
  if (text.startsWith('SQLite format 3\0')) {
    return {
      ext: 'sqlite',
      usesWal: header[SQLITE_READ_VERSION_OFFSET] === SQLITE_READ_VERSION_WAL,
    };
  }
  return { ext: text.startsWith('DUCK', DUCKDB_MAGIC_OFFSET) ? 'duckdb' : null, usesWal: false };
}

/**
 * Corrects the type of a file that was taken for an SQLite database by its name.
 *
 * @returns null if it is another kind of file.
 */
export async function resolveDatabaseEntry<T extends LocalEntry>(entry: T): Promise<T | null> {
  if (entry.kind !== 'file' || entry.ext !== 'sqlite') return entry;
  const { ext } = await readDatabaseFileInfo(await entry.handle.getFile());
  return ext && { ...entry, ext };
}

/**
 * If the newest changes of an SQLite database may be missing in its own file. They stay in a
 * `-wal` file until SQLite moves them over, normally when the last program closes the database.
 *
 * @param parent - The folder of the database, if we may look into it.
 */
export async function mayMissSqliteChanges(
  handle: FileSystemFileHandle,
  parent: FileSystemDirectoryHandle | null,
): Promise<boolean> {
  const { usesWal } = await readDatabaseFileInfo(await handle.getFile());
  if (!usesWal) return false;
  if (!parent) return true;
  try {
    const wal = await parent.getFileHandle(`${handle.name}-wal`);
    return (await wal.getFile()).size > 0;
  } catch (error) {
    return !(error instanceof DOMException && error.name === 'NotFoundError');
  }
}

/**
 * Explains why rows of an SQLite file cannot be read, if that is the reason. SQLite stores any value
 * in any column, but DuckDB needs one type for all of them.
 *
 * @param isSqliteTable - If the rows are known to come from an SQLite file.
 */
export function getSqliteTypeErrorMessage(
  message: string | undefined,
  isSqliteTable: boolean,
): string | null {
  const problem = /(Mismatch Type|Conversion) Error: invalid ([^\n]*)/i.exec(message ?? '');
  // Other sources fail to convert values as well, but only this extension has the other error.
  if (!problem || (problem[1] === 'Conversion' && !isSqliteTable)) return null;
  return `Some values in this SQLite table do not fit the type of their column: invalid ${problem[2].replace(/\.$/, '')}. To read every column as text, run this in a script: SET sqlite_all_varchar = true; SELECT * FROM ...`;
}
