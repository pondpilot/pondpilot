import { createExtensionLoader } from '@controllers/db/extension-loader';
import type { AsyncDuckDB } from '@duckdb/duckdb-wasm';
import { describe, expect, it, jest } from '@jest/globals';

const readStatSql = "SELECT * FROM read_stat('test.dta')";
const path = '/read_stat.duckdb_extension.wasm';

function setup(readStatPath = path, allowUnsigned = true, usesThreads = false) {
  const query = jest.fn<(sql: string) => Promise<void>>().mockResolvedValue(undefined);
  const close = jest.fn(async () => {});
  const connect = jest.fn(async () => ({ query, close }));
  // DuckDB token offsets for readStatSql, including the opening parenthesis.
  const tokenize = jest.fn(async () => ({
    offsets: [0, 7, 9, 14, 23, 24, 34],
    types: [4, 3, 4, 0, 3, 2, 3],
  }));
  const db = { connect, tokenize } as unknown as AsyncDuckDB;
  const onLoaded = jest.fn();
  const loader = createExtensionLoader(db, readStatPath, allowUnsigned, usesThreads, onLoaded);
  return { ensureForQuery: loader, query, close, connect, tokenize, onLoaded };
}

describe('DuckDB extension loading', () => {
  it('skips worker calls for ordinary queries and disabled read_stat', () => {
    const { ensureForQuery, connect, tokenize } = setup('');
    expect(ensureForQuery('SELECT 1')).toBeUndefined();
    expect(ensureForQuery(readStatSql)).toBeUndefined();
    expect(tokenize).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
  });

  it('shares a load across concurrent queries and skips later checks', async () => {
    const { ensureForQuery, query, close, onLoaded } = setup();
    await Promise.all([ensureForQuery(readStatSql), ensureForQuery(readStatSql)]);
    expect(ensureForQuery(readStatSql)).toBeUndefined();
    expect(query).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledWith(`LOAD 'http://localhost${path}'`);
    expect(close).toHaveBeenCalledTimes(1);
    expect(onLoaded).toHaveBeenCalledTimes(1);
  });

  it('loads httpfs before a plain HTTPS attach but skips extension URLs', async () => {
    const { ensureForQuery, query, tokenize } = setup();
    tokenize.mockResolvedValueOnce({ offsets: [0, 5], types: [4, 2] });
    await ensureForQuery("LOAD 'https://example.com/custom.duckdb_extension.wasm'");
    expect(query).not.toHaveBeenCalled();
    tokenize.mockResolvedValueOnce({ offsets: [0, 7], types: [4, 2] });
    await ensureForQuery("ATTACH 'https://example.com/data.duckdb'");
    expect(query).toHaveBeenCalledWith('LOAD httpfs');
  });

  it('preloads Iceberg for a threaded catalog before binding the query', async () => {
    const sql = "CREATE SECRET s (TYPE iceberg, TOKEN 'test')";
    expect(setup().ensureForQuery(sql)).toBeUndefined();
    const { ensureForQuery, tokenize, query } = setup('', false, true);
    tokenize.mockResolvedValueOnce({
      offsets: [0, 7, 14, 16, 17, 22, 29, 31, 37, 43],
      types: [4, 4, 0, 3, 4, 0, 3, 0, 2, 3],
    });
    await ensureForQuery(sql);
    expect(query).toHaveBeenCalledWith('LOAD iceberg');
    expect(ensureForQuery(sql)).toBeUndefined();
  });

  it('releases the connection after an error and allows a later retry', async () => {
    const { ensureForQuery, query, close } = setup();
    query.mockRejectedValueOnce(new Error('offline'));
    await expect(ensureForQuery(readStatSql)).rejects.toThrow('offline');
    await ensureForQuery(readStatSql);
    expect(query).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledTimes(2);
  });

  it('selects the threaded read_stat build and respects custom URLs', async () => {
    const bundled = setup(
      '/duckdb-extensions/read_stat/read_stat.duckdb_extension.wasm',
      true,
      true,
    );
    await bundled.ensureForQuery(readStatSql);
    expect(bundled.query).toHaveBeenCalledWith(
      "LOAD 'http://localhost/duckdb-extensions/read_stat/wasm_threads/read_stat.duckdb_extension.wasm'",
    );
    const custom = setup(path, true, true);
    await custom.ensureForQuery(readStatSql);
    expect(custom.query).toHaveBeenCalledWith(`LOAD 'http://localhost${path}'`);
  });

  it.each([
    [path, false],
    ["bad'url", true],
  ] as const)(
    'rejects invalid read_stat configuration on first use (%s, %s)',
    async (url, allow) => {
      const { ensureForQuery, connect } = setup(url, allow);
      await expect(ensureForQuery(readStatSql)).rejects.toThrow();
      expect(connect).not.toHaveBeenCalled();
    },
  );
});
