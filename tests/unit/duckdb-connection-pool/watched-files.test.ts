import * as duckdb from '@duckdb/duckdb-wasm';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { DuckDBWithWatchedFiles } from '@services/duckdb-pool/duckdb-with-watched-files';

const MB = 1024 * 1024;

/** A file on the disk. After a change, the browser refuses to read what it gave before. */
function makeFile(size = 4) {
  let version = 0;
  let isMissing = false;
  const handle = {
    getFile: async () => {
      if (isMissing) throw new DOMException('gone', 'NotFoundError');
      const own = version;
      const read = async () => {
        if (own !== version || isMissing) throw new DOMException('changed', 'NotReadableError');
        return new Uint8Array([own]).buffer;
      };
      return { size, arrayBuffer: read, slice: () => ({ arrayBuffer: read }) };
    },
  } as unknown as FileSystemFileHandle;
  return {
    handle,
    change: () => {
      version += 1;
    },
    setMissing: (value: boolean) => {
      isMissing = value;
    },
  };
}

describe('files that DuckDB reads from memory', () => {
  const calls: string[] = [];
  let db: DuckDBWithWatchedFiles;

  beforeEach(() => {
    calls.length = 0;
    const record = (method: keyof duckdb.AsyncDuckDB, describeCall: (...args: any[]) => string) =>
      jest.spyOn(duckdb.AsyncDuckDB.prototype, method as any).mockImplementation((async (
        ...args: any[]
      ) => {
        calls.push(describeCall(...args));
      }) as any);
    record('registerFileBuffer', (name, bytes) => `memory ${name} ${bytes[0]}`);
    record('registerFileHandle', (name) => `disk ${name}`);
    record('dropFile', (name) => `drop ${name}`);
    record('runQuery', (_, sql) => sql);
    record('startPendingQuery', (_, sql) => sql);
    db = new DuckDBWithWatchedFiles(new duckdb.VoidLogger(), null);
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('keeps using the memory while nothing changes', async () => {
    await db.registerWatchedFile('a.xlsx', makeFile().handle);
    await db.runQuery(1, 'one');
    await db.startPendingQuery(1, 'two');
    expect(calls).toEqual(['drop a.xlsx', 'memory a.xlsx 0', 'one', 'two']);
  });

  it('loads a changed file once, before the queries that wait for it', async () => {
    const changed = makeFile();
    await db.registerWatchedFile('a.xlsx', changed.handle);
    await db.registerWatchedFile('b.xlsx', makeFile().handle);
    changed.change();
    calls.length = 0;
    await Promise.all([db.runQuery(1, 'one'), db.runQuery(2, 'two')]);
    await db.runQuery(1, 'three');
    expect(calls).toEqual(['drop a.xlsx', 'memory a.xlsx 1', 'one', 'two', 'three']);
  });

  it('keeps the old content while the file is gone, and tries again', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const saved = makeFile();
    await db.registerWatchedFile('a.xlsx', saved.handle);
    saved.change();
    saved.setMissing(true);
    calls.length = 0;
    await db.runQuery(1, 'one');
    expect(calls).toEqual(['one']);
    expect(warn).toHaveBeenCalledTimes(1);
    saved.setMissing(false);
    await db.runQuery(1, 'two');
    expect(calls).toEqual(['one', 'drop a.xlsx', 'memory a.xlsx 1', 'two']);
  });

  it('forgets files that were dropped', async () => {
    const dropped = makeFile();
    await db.registerWatchedFile('a.xlsx', dropped.handle);
    await db.dropFile('a.xlsx');
    dropped.change();
    calls.length = 0;
    await db.runQuery(1, 'one');
    expect(calls).toEqual(['one']);
  });

  it('leaves large files on the disk, and small ones if there are too many', async () => {
    await db.registerWatchedFile('large.xlsx', makeFile(17 * MB).handle);
    for (let index = 0; index < 16; index += 1) {
      await db.registerWatchedFile(`${index}.xlsx`, makeFile(16 * MB).handle);
    }
    await db.registerWatchedFile('late.xlsx', makeFile().handle);
    // The same file again does not count twice.
    await db.registerWatchedFile('0.xlsx', makeFile(16 * MB).handle);
    expect(calls.filter((call) => call.startsWith('disk'))).toEqual([
      'disk large.xlsx',
      'disk late.xlsx',
    ]);
    expect(calls.at(-1)).toBe('memory 0.xlsx 0');
  });

  it('counts files that are still loading, and lets a caller allow larger ones', async () => {
    const register = (name: string) =>
      db.registerWatchedFile(name, makeFile(100 * MB).handle, 256 * MB);
    await Promise.all(['a.sqlite', 'b.sqlite', 'c.sqlite'].map(register));
    expect(calls.filter((call) => call.startsWith('disk'))).toEqual(['disk c.sqlite']);

    await db.dropFile('a.sqlite');
    await register('c.sqlite');
    expect(calls.at(-1)).toBe('memory c.sqlite 0');
  });
});
