import { type AsyncDuckDB, TokenType } from '@duckdb/duckdb-wasm';
import { READSTAT_VIEW_TYPES } from '@models/file-system';
import { escapeSqlStringValue } from '@utils/sql-security';

const statFile = new RegExp(`\\.(?:${READSTAT_VIEW_TYPES.join('|')})['"]`, 'i');

const defaultPath = '/duckdb-extensions/read_stat/read_stat.duckdb_extension.wasm';

// Extensions are database-wide. Share concurrent loads and retry after a failure.
function loadOnce(db: AsyncDuckDB, statement: () => string) {
  let pending: Promise<void> | undefined;
  let loaded = false;

  async function load() {
    const sql = statement();
    // Keep LOAD outside the script transaction without requiring another pool
    // slot while the script holds a pinned connection.
    const conn = await db.connect();
    try {
      await conn.query(sql);
      loaded = true;
    } finally {
      await conn.close();
    }
  }

  return {
    get loaded() {
      return loaded;
    },
    ensure() {
      pending ??= load().catch((error) => {
        pending = undefined;
        throw error;
      });
      return pending;
    },
  };
}

export function createExtensionLoader(
  db: AsyncDuckDB,
  readStatPath: string,
  allowUnsignedExtensions: boolean,
  usesThreads: boolean,
) {
  // Autoloading Iceberg and its dependencies during a threaded streaming
  // query can crash Chromium. Bind them before BEGIN on the first use.
  const iceberg = loadOnce(db, () => 'LOAD iceberg');
  const readStat = loadOnce(db, () => {
    if (!allowUnsignedExtensions) {
      throw new Error('read_stat requires VITE_DUCKDB_ALLOW_UNSIGNED_EXTENSIONS=true');
    }
    if (/['";]/.test(readStatPath)) {
      throw new Error('Invalid characters in VITE_READ_STAT_EXTENSION_URL');
    }

    const path =
      usesThreads && readStatPath === defaultPath
        ? '/duckdb-extensions/read_stat/wasm_threads/read_stat.duckdb_extension.wasm'
        : readStatPath;
    const url = new URL(path, window.location.href);
    return `LOAD '${escapeSqlStringValue(url.href)}'`;
  });

  async function loadForTokens(sql: string, checkIceberg: boolean, checkReadStat: boolean) {
    // DuckDB reports UTF-8 byte offsets. Skip comments and check token starts
    // so a string containing SQL (or an extension status query) does not load it.
    const { offsets, types } = await db.tokenize(sql);
    const bytes = new TextEncoder().encode(sql);
    const decoder = new TextDecoder();
    const tokens = offsets
      .map((offset, i) => decoder.decode(bytes.subarray(offset, offsets[i + 1])))
      .filter((_, i) => types[i] !== TokenType.COMMENT);
    if (
      checkIceberg &&
      tokens.some(
        (token, i) =>
          (/^type\b/i.test(token) && /^['"]?iceberg\b/i.test(tokens[i + 1])) ||
          (/^"?iceberg_\w+"?\s*$/i.test(token) && tokens[i + 1]?.startsWith('(')),
      )
    ) {
      await iceberg.ensure();
    }
    if (
      checkReadStat &&
      tokens.some(
        (token, i) =>
          (/^(?:read_stat\b|"read_stat")/i.test(token) && tokens[i + 1]?.startsWith('(')) ||
          (/^(?:from|join)\b/i.test(tokens[i - 1]) && statFile.test(token)),
      )
    ) {
      await readStat.ensure();
    }
  }

  return (sql: string) => {
    const checkIceberg = usesThreads && !iceberg.loaded && /\biceberg(?:_|\b)/i.test(sql);
    const checkReadStat =
      !!readStatPath && !readStat.loaded && (/\bread_stat\b/i.test(sql) || statFile.test(sql));
    if (!checkIceberg && !checkReadStat) return undefined;
    return loadForTokens(sql, checkIceberg, checkReadStat);
  };
}
