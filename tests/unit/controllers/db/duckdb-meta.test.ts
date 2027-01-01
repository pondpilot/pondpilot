import { describe, expect, it, jest } from '@jest/globals';

import { getDatabaseModel, hasDatabaseObjects } from '../../../../src/controllers/db/duckdb-meta';
import { AsyncDuckDBConnectionPool } from '../../../../src/services/duckdb-pool/duckdb-connection-pool';

describe('hasDatabaseObjects', () => {
  it.each([true, false])('returns %s from the lightweight catalog query', async (hasObjects) => {
    const get = jest.fn(() => hasObjects);
    const query = jest.fn(async (_sql: string) => ({
      getChild: jest.fn(() => ({ get })),
    }));
    const conn = { query } as unknown as AsyncDuckDBConnectionPool;

    await expect(hasDatabaseObjects(conn, 'pondpilot', 'main')).resolves.toBe(hasObjects);

    const sql = query.mock.calls[0][0] as string;
    expect(sql).toContain('FROM duckdb_tables');
    expect(sql).toContain('FROM duckdb_views');
    expect(sql).toContain("database_name = 'pondpilot'");
    expect(sql).toContain("schema_name = 'main'");
    expect(sql).not.toContain('duckdb_columns');
  });

  it('treats a missing result column as empty', async () => {
    const conn = {
      query: jest.fn(async () => ({ getChild: jest.fn(() => null) })),
    } as unknown as AsyncDuckDBConnectionPool;

    await expect(hasDatabaseObjects(conn, 'pondpilot', 'main')).resolves.toBe(false);
  });
});

describe('views of SQLite files', () => {
  const column = (values: unknown[]) => ({
    values,
    get: (i: number) => values[i],
    [Symbol.iterator]: () => values[Symbol.iterator](),
  });
  const makePool = () => {
    const query = jest.fn(async (sql: string) => {
      if (sql.includes('duckdb_databases()')) return { getChild: () => column(['shop', 'other']) };
      if (sql.includes('sqlite_query')) return { getChild: () => column(['broken', 'my view']) };
      if (sql.startsWith('DESCRIBE') && sql.includes('broken')) throw new Error('no such table');
      if (sql.startsWith('DESCRIBE'))
        return { toArray: () => [{ column_name: 'total', column_type: 'DOUBLE' }] };
      return { numRows: 0, getChild: () => null };
    });
    return { query, conn: { query } as unknown as AsyncDuckDBConnectionPool };
  };

  it('adds them, without those that no longer work', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { conn, query } = makePool();
    const model = await getDatabaseModel(conn, ['shop']);
    warn.mockRestore();

    expect(Array.from(model.keys())).toEqual(['shop']);
    expect(model.get('shop')!.schemas).toMatchObject([
      { name: 'main', objects: [{ name: 'my view', type: 'view', columns: [{ name: 'total' }] }] },
    ]);
    expect(query).toHaveBeenCalledWith('DESCRIBE shop.main."my view"');
  });

  it('does not look for them when only the views on files are wanted', async () => {
    const { conn, query } = makePool();
    await getDatabaseModel(conn, ['pondpilot'], ['main']);
    expect(query).toHaveBeenCalledTimes(1);
  });
});
