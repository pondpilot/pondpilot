import { ChildProcessWithoutNullStreams, execFileSync, spawn } from 'child_process';
import { createHash } from 'crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'fs';
import { createServer } from 'net';
import { tmpdir } from 'os';
import path from 'path';
import { setTimeout as delay } from 'timers/promises';
import { gunzipSync } from 'zlib';

export const QUACK_E2E_TOKEN = 'pondpilot_test_token';

const DUCKDB_CLI_VERSION = 'v2.0.1';
const DUCKDB_CLI_URL = `https://github.com/duckdb/duckdb/releases/download/${DUCKDB_CLI_VERSION}/duckdb-cli-linux-amd64.tar.gz`;
const DUCKDB_CLI_ARCHIVE_SHA256 =
  'b676268be4d39e4e41a904442c9796c9914e645cc085c7505f048f2c992b5eca';
const DUCKDB_BINARY_SHA256 = '47d96c334a04beb3b6b9d6571eb49b97af9f6ab2d4f96d4d8eb9a3f406962117';
const QUACK_EXTENSION_URL = `https://extensions.duckdb.org/${DUCKDB_CLI_VERSION}/linux_amd64/quack.duckdb_extension.gz`;
const QUACK_EXTENSION_GZIP_SHA256 =
  'f213adc7c1a810599604f39f1d9a4bdbc70f366dd159883092ef72d223fab9b5';
const QUACK_EXTENSION_SHA256 = '3b6d81cbde2e5296ad389fed6a880fad5e331a3f6c6237a7c4c9fe5c91d91a5d';

// Versioned cache directory so a CLI/extension pin bump downloads fresh artifacts instead of
// failing the checksum of a previously cached version. File names must stay as-is: DuckDB
// derives the extension entrypoint (quack_duckdb_cpp_init) from the file name.
const LOCAL_BIN_DIR = path.resolve('.local-bin', DUCKDB_CLI_VERSION);
export const DUCKDB_BINARY = process.env.DUCKDB_BINARY || path.join(LOCAL_BIN_DIR, 'duckdb');
export const QUACK_EXTENSION = path.join(LOCAL_BIN_DIR, 'quack.duckdb_extension');
export const QUACK_LOAD_SQL = `LOAD '${QUACK_EXTENSION.replaceAll("'", "''")}';`;

export async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close(() => reject(new Error('Failed to allocate a local TCP port')));
        return;
      }
      const { port } = address;
      server.close(() => resolve(port));
    });
  });
}

function sleepSync(ms: number): void {
  // Portable synchronous sleep: Atomics.wait on a SharedArrayBuffer blocks the
  // main thread for `ms` without relying on platform-specific shell utilities.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function waitForDuckDBInstall(lockDir: string, timeoutMs = 60_000): void {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!existsSync(lockDir) && existsSync(DUCKDB_BINARY)) return;
    // Synchronous sleep so this helper can be used from the synchronous
    // ensureDuckDBBinary() bootstrap path.
    sleepSync(250);
  }
  throw new Error(`Timed out waiting for DuckDB CLI installation lock: ${lockDir}`);
}

export function ensureDuckDBBinary(): void {
  if (!existsSync(DUCKDB_BINARY)) {
    if (process.env.DUCKDB_BINARY) {
      throw new Error(`DUCKDB_BINARY does not exist: ${DUCKDB_BINARY}`);
    }

    const binDir = path.dirname(DUCKDB_BINARY);
    const lockDir = path.join(binDir, 'duckdb-install.lock');

    try {
      mkdirSync(binDir, { recursive: true });
      mkdirSync(lockDir);
      try {
        const archivePath = path.join(binDir, 'duckdb-cli-linux-amd64.tar.gz');
        const extractDir = mkdtempSync(path.join(binDir, 'duckdb-cli-'));
        try {
          execFileSync('curl', ['-fsSL', '-o', archivePath, DUCKDB_CLI_URL], { stdio: 'inherit' });
          assertFileChecksum(archivePath, DUCKDB_CLI_ARCHIVE_SHA256);
          execFileSync('tar', ['-xzf', archivePath, '-C', extractDir, 'duckdb']);
          const binary = path.join(extractDir, 'duckdb');
          assertFileChecksum(binary, DUCKDB_BINARY_SHA256);
          chmodSync(binary, 0o755);
          renameSync(binary, DUCKDB_BINARY);
        } finally {
          rmSync(extractDir, { recursive: true, force: true });
          if (existsSync(archivePath)) unlinkSync(archivePath);
        }
      } finally {
        rmSync(lockDir, { recursive: true, force: true });
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      waitForDuckDBInstall(lockDir);
    }
  }

  assertFileChecksum(DUCKDB_BINARY, DUCKDB_BINARY_SHA256);
  const version = execFileSync(DUCKDB_BINARY, ['-no-agent', '--version'], { encoding: 'utf8' });
  if (!version.includes(DUCKDB_CLI_VERSION)) {
    throw new Error(`Expected DuckDB CLI ${DUCKDB_CLI_VERSION}, got: ${version.trim()}`);
  }
  process.stdout.write(version);
  ensureQuackExtension();
}

function ensureQuackExtension(): void {
  if (!existsSync(QUACK_EXTENSION)) {
    mkdirSync(path.dirname(QUACK_EXTENSION), { recursive: true });
    const downloadDir = mkdtempSync(path.join(path.dirname(QUACK_EXTENSION), 'quack-'));
    try {
      const gzipPath = path.join(downloadDir, 'quack.duckdb_extension.gz');
      execFileSync('curl', ['-fsSL', '-o', gzipPath, QUACK_EXTENSION_URL], { stdio: 'inherit' });
      assertFileChecksum(gzipPath, QUACK_EXTENSION_GZIP_SHA256);
      const extension = gunzipSync(readFileSync(gzipPath));
      assertChecksum('decompressed Quack extension', extension, QUACK_EXTENSION_SHA256);
      const extensionPath = path.join(downloadDir, 'quack.duckdb_extension');
      writeFileSync(extensionPath, extension);
      renameSync(extensionPath, QUACK_EXTENSION);
    } finally {
      rmSync(downloadDir, { recursive: true, force: true });
    }
  }
  assertFileChecksum(QUACK_EXTENSION, QUACK_EXTENSION_SHA256);
}

function assertFileChecksum(filePath: string, expected: string): void {
  assertChecksum(filePath, readFileSync(filePath), expected);
}

function assertChecksum(label: string, content: Buffer, expected: string): void {
  const actual = createHash('sha256').update(content).digest('hex');
  if (actual !== expected) {
    throw new Error(`Checksum mismatch for ${label}: expected ${expected}, received ${actual}`);
  }
}

export interface QuackServerProcess {
  proc: ChildProcessWithoutNullStreams;
  dir: string;
  stdout: string[];
  stderr: string[];
}

export function startQuackServer(port: number): QuackServerProcess {
  const dir = mkdtempSync(path.join(tmpdir(), 'pondpilot-quack-'));
  const dbPath = path.join(dir, 'quack-server.duckdb');
  const proc = spawn(DUCKDB_BINARY, ['-no-agent', dbPath], { stdio: 'pipe' });
  const stdout: string[] = [];
  const stderr: string[] = [];
  proc.stdout.on('data', (chunk) => stdout.push(String(chunk)));
  proc.stderr.on('data', (chunk) => stderr.push(String(chunk)));

  proc.stdin.write(`
${QUACK_LOAD_SQL}
CREATE TABLE IF NOT EXISTS quack_items(id INTEGER, name VARCHAR);
DELETE FROM quack_items;
INSERT INTO quack_items VALUES (1, 'alpha'), (2, 'beta');
CALL quack_serve('quack:localhost:${port}', token='${QUACK_E2E_TOKEN}', disable_ssl=true);
`);

  return { proc, dir, stdout, stderr };
}

export async function waitForQuackServer(
  port: number,
  server?: QuackServerProcess,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;

  while (Date.now() < deadline) {
    if (server && server.proc.exitCode !== null) {
      throw new Error(
        `Local DuckDB Quack server exited with code ${server.proc.exitCode}. ` +
          `stderr: ${server.stderr.join('').trim()}`,
      );
    }

    try {
      const output = execFileSync(
        DUCKDB_BINARY,
        [
          '-no-agent',
          '-c',
          `${QUACK_LOAD_SQL}
ATTACH 'quack:localhost:${port}' AS quack_remote (TOKEN '${QUACK_E2E_TOKEN}', DISABLE_SSL true);
SELECT name FROM quack_remote.main.quack_items WHERE id = 2;`,
        ],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      );
      if (output.includes('beta')) return;
      lastError = new Error(`Unexpected Quack readiness output: ${output}`);
    } catch (error) {
      lastError = error;
    }

    await delay(250);
  }

  const message = lastError instanceof Error ? lastError.message : String(lastError);
  const stderr = server?.stderr.join('').trim();
  const stderrMessage = stderr ? `. Server stderr: ${stderr}` : '';
  throw new Error(
    `Timed out waiting for local DuckDB Quack server on port ${port}: ${message}${stderrMessage}`,
  );
}

export function stopQuackServer(server: QuackServerProcess): void {
  server.proc.kill();
  rmSync(server.dir, { recursive: true, force: true });
}
