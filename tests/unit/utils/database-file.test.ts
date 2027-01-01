import { describe, expect, it } from '@jest/globals';
import { LocalEntry } from '@models/file-system';
import {
  getSqliteTypeErrorMessage,
  mayMissSqliteChanges,
  readDatabaseFileInfo,
  resolveDatabaseEntry,
} from '@utils/database-file';

const sqliteHeader = (readVersion: number) =>
  new Uint8Array([...Buffer.from('SQLite format 3\0'), 0x10, 0, readVersion, readVersion]);
const duckdbHeader = new Uint8Array([...new Array(8).fill(1), ...Buffer.from('DUCK'), 64]);

const makeHandle = (name: string, bytes: Uint8Array) =>
  ({ kind: 'file', name, getFile: async () => new Blob([bytes as any]) }) as FileSystemFileHandle;
const makeEntry = (bytes: Uint8Array) =>
  ({ kind: 'file', ext: 'sqlite', handle: makeHandle('x.db', bytes) }) as LocalEntry;

describe('readDatabaseFileInfo', () => {
  it.each([
    ['SQLite', sqliteHeader(1), { ext: 'sqlite', usesWal: false }],
    ['SQLite with a write-ahead log', sqliteHeader(2), { ext: 'sqlite', usesWal: true }],
    ['DuckDB', duckdbHeader, { ext: 'duckdb', usesWal: false }],
    ['something else', new Uint8Array(100), { ext: null, usesWal: false }],
    ['nothing', new Uint8Array(0), { ext: null, usesWal: false }],
  ])('recognizes %s', async (_, bytes, expected) => {
    await expect(readDatabaseFileInfo(new Blob([bytes as any]))).resolves.toEqual(expected);
  });
});

describe('resolveDatabaseEntry', () => {
  it('goes by the content, not by the name', async () => {
    await expect(resolveDatabaseEntry(makeEntry(sqliteHeader(1)))).resolves.toMatchObject({
      ext: 'sqlite',
    });
    await expect(resolveDatabaseEntry(makeEntry(duckdbHeader))).resolves.toMatchObject({
      ext: 'duckdb',
    });
    await expect(resolveDatabaseEntry(makeEntry(new Uint8Array(100)))).resolves.toBeNull();
  });

  it('does not read other files', async () => {
    const entry = { kind: 'file', ext: 'csv', handle: null } as unknown as LocalEntry;
    await expect(resolveDatabaseEntry(entry)).resolves.toBe(entry);
  });
});

describe('mayMissSqliteChanges', () => {
  const makeFolder = (walSize: number | null) =>
    ({
      getFileHandle: async (name: string) => {
        if (name !== 'x.db-wal') throw new Error(`unexpected ${name}`);
        if (walSize === null) throw new DOMException('no such file', 'NotFoundError');
        return makeHandle(name, new Uint8Array(walSize));
      },
    }) as unknown as FileSystemDirectoryHandle;
  const wal = makeHandle('x.db', sqliteHeader(2));

  it('has nothing to say about databases without a write-ahead log', async () => {
    const handle = makeHandle('x.db', sqliteHeader(1));
    await expect(mayMissSqliteChanges(handle, null)).resolves.toBe(false);
  });

  it('cannot know for a file without its folder', async () => {
    await expect(mayMissSqliteChanges(wal, null)).resolves.toBe(true);
  });

  it.each([
    [4000, true],
    [0, false],
    [null, false],
  ])('looks for the log in the folder (%s bytes)', async (size, expected) => {
    await expect(mayMissSqliteChanges(wal, makeFolder(size))).resolves.toBe(expected);
  });
});

describe('getSqliteTypeErrorMessage', () => {
  const mismatch =
    'Mismatch Type Error: Invalid type in column "i": column was declared as integer, found "2.5" of type "float" instead.\n* SET sqlite_all_varchar=true to load all columns as VARCHAR';
  const conversion =
    'Conversion Error: invalid timestamp field format: "x", expected format is (Y)';

  it('names the column and the way out', () => {
    const message = getSqliteTypeErrorMessage(mismatch, true);
    expect(message).toContain('column "i"');
    expect(message).toContain('SET sqlite_all_varchar = true');
  });

  it('explains conversion errors only for SQLite files', () => {
    expect(getSqliteTypeErrorMessage(mismatch, false)).not.toBeNull();
    expect(getSqliteTypeErrorMessage(conversion, true)).toContain('invalid timestamp');
    expect(getSqliteTypeErrorMessage(conversion, false)).toBeNull();
    expect(getSqliteTypeErrorMessage('Out of Memory Error', true)).toBeNull();
    expect(getSqliteTypeErrorMessage(undefined, true)).toBeNull();
  });
});
