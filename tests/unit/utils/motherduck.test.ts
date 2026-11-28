import { afterEach, describe, expect, it, jest } from '@jest/globals';
import {
  attachAllMotherDuckDatabases,
  loadMotherDuckExtension,
  registerMotherDuckDatabaseAttaches,
  withMotherDuckConnection,
} from '@utils/motherduck';

jest.mock('@utils/duckdb/identifier', () => ({
  toDuckDBIdentifier: jest.fn((str: string) =>
    /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(str) ? str : `"${str.replace(/"/g, '""')}"`,
  ),
}));

type FakeQuery = (sql: string) => Promise<{ toArray: () => unknown[] }>;

function makePool() {
  const calls: string[] = [];
  const query = jest.fn<FakeQuery>(async (sql: string) => {
    calls.push(sql);
    return { toArray: () => [] };
  });
  const close = jest.fn<() => Promise<void>>(async () => {});
  const conn = { query, close };
  const getBackgroundConnection = jest.fn(async () => conn);
  const pool = { getBackgroundConnection } as any;
  return { pool, conn, calls, getBackgroundConnection, close };
}

describe('withMotherDuckConnection', () => {
  it('runs the sequence on a single pooled connection and releases it', async () => {
    const { pool, calls, getBackgroundConnection, close } = makePool();

    const result = await withMotherDuckConnection(pool, async (conn) => {
      await conn.query('LIST_MD');
      return 'done';
    });

    expect(result).toBe('done');
    // The whole sequence runs on a single pooled connection, released after.
    expect(getBackgroundConnection).toHaveBeenCalledTimes(1);
    expect(calls).toEqual(['LIST_MD', 'USE pondpilot.main;']);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('never detaches the shared memory catalog', async () => {
    // Detaching `memory` affects any connection using the shared catalog.
    const { pool, calls } = makePool();

    await withMotherDuckConnection(pool, async (conn) => {
      await conn.query('LIST_MD');
    });

    expect(calls).not.toContain('DETACH memory;');
    expect(calls).not.toContain("ATTACH IF NOT EXISTS ':memory:' AS memory;");
  });

  it('releases the connection even if the sequence throws', async () => {
    const { pool, calls, close } = makePool();

    await expect(
      withMotherDuckConnection(pool, async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');

    // The connection is released despite the failure.
    expect(calls).toContain('USE pondpilot.main;');
    expect(close).toHaveBeenCalledTimes(1);
  });
});

describe('loadMotherDuckExtension', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  function makeExtensionConnection() {
    const { conn, calls } = makePool();
    conn.query.mockImplementation(async (sql) => {
      calls.push(sql);
      return {
        numRows: 0,
        toArray: () => (sql === 'SELECT version() AS v' ? [{ v: 'v2.0.1' }] : []),
      };
    });
    return { conn, calls };
  }

  it.each(['v2-0-1-2026-11-main-1418588c91', 'v1.5.6-2026-11-616'])(
    'loads the extension from repository %s',
    async (extensionVersion) => {
      const fetchVersion = jest
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(Response.json({ extensionVersion }));
      const { conn, calls } = makeExtensionConnection();

      await loadMotherDuckExtension(conn as any);

      expect(fetchVersion).toHaveBeenCalledWith(
        'https://api.motherduck.com/extension_version',
        expect.objectContaining({ headers: { 'x-md-duckdb-version': 'v2.0.1' } }),
      );
      expect(calls.slice(2)).toEqual([
        `SET custom_extension_repository='https://ext.motherduck.com/${extensionVersion}';`,
        'LOAD motherduck;',
        'RESET custom_extension_repository;',
      ]);
    },
  );

  it.each(['v2.0.1/other', 'v2-0-1?other', 'v2.0.1-foo#bar', undefined])(
    'rejects an invalid repository version %s',
    async (extensionVersion) => {
      jest.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ extensionVersion }));
      const { conn, calls } = makeExtensionConnection();

      await expect(loadMotherDuckExtension(conn as any)).rejects.toThrow(
        'Unexpected MotherDuck extension version format',
      );
      expect(calls).toHaveLength(2);
    },
  );
});

describe('attachAllMotherDuckDatabases', () => {
  it('enumerates every account database and attaches each (ATTACH md: only auto-attaches the default)', async () => {
    const calls: string[] = [];
    const query = jest.fn<FakeQuery>(async (sql: string) => {
      calls.push(sql);
      if (sql.includes('md_information_schema.databases')) {
        // Includes entries that must be filtered out (the info schema, empty).
        return {
          toArray: () => [
            { name: 'my_db' },
            { name: 'pp_db2' },
            { name: 'md_information_schema' },
            { name: '' },
          ],
        };
      }
      return { toArray: () => [] };
    });

    const names = await attachAllMotherDuckDatabases({ query } as any);

    expect(names).toEqual(['my_db', 'pp_db2']);
    expect(calls).toContain("ATTACH IF NOT EXISTS 'md:my_db'");
    expect(calls).toContain("ATTACH IF NOT EXISTS 'md:pp_db2'");
    expect(calls).not.toContain("ATTACH IF NOT EXISTS 'md:md_information_schema'");
  });

  it('falls back to the attached set when the account catalog cannot be read', async () => {
    const query = jest.fn<FakeQuery>(async (sql: string) => {
      if (sql.includes('md_information_schema.databases')) {
        throw new Error('catalog unavailable');
      }
      // listMotherDuckDatabases (attached-only) fallback.
      return { toArray: () => [{ database_name: 'my_db', type: 'motherduck' }] };
    });

    const names = await attachAllMotherDuckDatabases({ query } as any);

    expect(names).toEqual(['my_db']);
  });
});

describe('registerMotherDuckDatabaseAttaches', () => {
  it('registers the MotherDuck handshake and each discovered database globally', () => {
    const registerGlobalAttach = jest.fn();
    const pool = { registerGlobalAttach } as any;

    registerMotherDuckDatabaseAttaches(pool, [
      'my_db',
      'pp_db2',
      "quote'db",
      '',
      'md_information_schema',
    ]);

    expect(registerGlobalAttach).toHaveBeenCalledTimes(4);
    expect(registerGlobalAttach).toHaveBeenNthCalledWith(1, 'md:', "ATTACH IF NOT EXISTS 'md:'");
    expect(registerGlobalAttach).toHaveBeenNthCalledWith(
      2,
      'my_db',
      "ATTACH IF NOT EXISTS 'md:my_db'",
    );
    expect(registerGlobalAttach).toHaveBeenNthCalledWith(
      3,
      'pp_db2',
      "ATTACH IF NOT EXISTS 'md:pp_db2'",
    );
    expect(registerGlobalAttach).toHaveBeenNthCalledWith(
      4,
      "quote'db",
      "ATTACH IF NOT EXISTS 'md:quote''db'",
    );
  });
});
