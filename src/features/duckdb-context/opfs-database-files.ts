/**
 * OPFS database file registration plan.
 *
 * PondPilot stores its database in the OPFS root. Registering the file handle
 * explicitly preserves that location across upgrades. DuckDB-WASM now resolves
 * direct `opfs://` paths under its own `duckdb/fs` directory.
 *
 * The registration prefix prevents collisions with user files, which are
 * registered by basename. DuckDB still derives the catalog name from the
 * basename of the database path.
 */
import type { AsyncDuckDB } from '@duckdb/duckdb-wasm';

/** Pseudo-directory prefix for the main database's registered file names. */
export const OPFS_DB_REGISTRATION_PREFIX = '__pondpilot__/';

/**
 * Companion files DuckDB may open next to a database file, derived by
 * appending to the database path: the write-ahead log plus the checkpoint /
 * recovery markers newer DuckDB versions use during WAL handling.
 */
const DB_FILE_SUFFIXES = ['', '.wal', '.wal.checkpoint', '.wal.recovery'];

export interface OpfsDatabaseFileRegistration {
  /** Name the file is registered under in DuckDB's file registry. */
  registeredName: string;
  /** File name inside the OPFS root directory. */
  opfsFileName: string;
}

export interface OpfsDatabaseRegistrationPlan {
  /** Path to pass to `db.open()` — the registered name of the database file. */
  registeredDbPath: string;
  /** All files to pre-register (database, WAL, WAL markers). */
  files: OpfsDatabaseFileRegistration[];
}

/**
 * Builds the registration plan for an `opfs://` database path.
 *
 * Only root-level OPFS files are supported (PondPilot always persists to
 * `opfs://pondpilot.db`); returns null for nested or non-opfs paths so the
 * caller can fall back to the library's own path handling.
 */
export function planOpfsDatabaseRegistration(
  opfsDbPath: string,
): OpfsDatabaseRegistrationPlan | null {
  if (!opfsDbPath.startsWith('opfs://')) return null;

  const fileName = opfsDbPath.slice('opfs://'.length);
  if (!fileName || fileName.includes('/')) return null;

  return {
    registeredDbPath: `${OPFS_DB_REGISTRATION_PREFIX}${fileName}`,
    files: DB_FILE_SUFFIXES.map((suffix) => ({
      registeredName: `${OPFS_DB_REGISTRATION_PREFIX}${fileName}${suffix}`,
      opfsFileName: `${fileName}${suffix}`,
    })),
  };
}

/**
 * Returns true when a database open failed because DuckDB hit invalid data
 * while replaying the WAL — e.g. "Failure while replaying WAL file ...:
 * Invalid WAL entry type!".
 *
 * This happens with stale mixed-generation WAL bytes: DuckDB deletes the WAL
 * file after a checkpoint, but the WASM runtime's removeFile is a no-op, so
 * the next WAL generation is written from offset zero over older, longer
 * content and a later replay runs past the valid entries into garbage.
 * Recoverable by clearing the WAL companions and reopening — the database
 * file itself holds everything up to the last checkpoint.
 */
export function isWalReplayFailure(message: string): boolean {
  return /replaying WAL|Invalid WAL entry/i.test(message);
}

const SEED_DB_PATH = 'js_buffer://pondpilot-seed/seed.db';
const SEED_DB_CATALOG = '__pondpilot_seed';

// Runs in a throwaway dedicated worker: OPFS sync access handles (the only
// write API every supported browser offers) are unavailable on the main thread.
const OPFS_WRITE_WORKER_SOURCE = `
onmessage = async ({ data }) => {
  try {
    const handle = await data.fileHandle.createSyncAccessHandle();
    try {
      if (handle.getSize() === 0) {
        try {
          if (handle.write(data.bytes, { at: 0 }) !== data.bytes.byteLength) {
            throw new Error('Incomplete DuckDB database write');
          }
          handle.flush();
        } catch (error) {
          handle.truncate(0);
          throw error;
        }
      }
    } finally {
      handle.close();
    }
    postMessage({ ok: true });
  } catch (error) {
    postMessage({ ok: false, error: String(error) });
  }
};
`;

async function writeOpfsFile(fileHandle: FileSystemFileHandle, bytes: Uint8Array): Promise<void> {
  const url = URL.createObjectURL(
    new Blob([OPFS_WRITE_WORKER_SOURCE], { type: 'text/javascript' }),
  );
  let worker: Worker | undefined;
  try {
    worker = new Worker(url);
    const writer = worker;
    const result = await new Promise<{ ok: boolean; error?: string }>((resolve, reject) => {
      writer.onmessage = (event) => resolve(event.data);
      writer.onerror = (event) => reject(new Error(event.message || 'OPFS write worker failed'));
      writer.onmessageerror = () => reject(new Error('Invalid response from OPFS write worker'));
      writer.postMessage({ fileHandle, bytes }, [bytes.buffer]);
    });
    if (!result.ok) {
      throw new Error(`Failed to write ${fileHandle.name}: ${result.error}`);
    }
  } finally {
    worker?.terminate();
    URL.revokeObjectURL(url);
  }
}

/**
 * Writes a valid, empty DuckDB database into an empty OPFS database file.
 *
 * DuckDB decides between "create" and "load" by whether the file exists, and a
 * registered file always exists — so a fresh, empty OPFS file fails with
 * "exists, but it is not a valid DuckDB database file". DuckDB 1.x accepted
 * the empty file with `useDirectIO`; 2.0 ignores that option. Instead, the
 * engine creates a database in a JS-side buffer (its in-memory default
 * database is open from instantiation), and those bytes are written into the
 * OPFS file before it is registered. Must run before the file's sync access
 * handle is taken by DuckDB.
 */
export async function seedEmptyOpfsDatabaseFile(
  db: AsyncDuckDB,
  fileHandle: FileSystemFileHandle,
): Promise<void> {
  if ((await fileHandle.getFile()).size > 0) return;

  const conn = await db.connect();
  let bytes: Uint8Array;
  try {
    await conn.query(`ATTACH '${SEED_DB_PATH}' AS ${SEED_DB_CATALOG}`);
    await conn.query(`DETACH ${SEED_DB_CATALOG}`);
    bytes = await db.copyFileToBuffer(SEED_DB_PATH);
  } finally {
    await conn.close();
    await db.dropFile(SEED_DB_PATH).catch(() => {});
  }
  await writeOpfsFile(fileHandle, bytes);
}
