import * as duckdb from '@duckdb/duckdb-wasm';

const MB = 1024 * 1024;
/** Larger files gain little: the many small reads take the same time for each file. */
const MAX_FILE_BYTES = 16 * MB;
/** All of them together, as the memory of DuckDB is limited. */
const MAX_TOTAL_BYTES = 256 * MB;

type WatchedFile = { handle: FileSystemFileHandle; file: File };

/**
 * DuckDB that can read files from memory, and loads them again when they change.
 *
 * To open an Excel file, DuckDB makes thousands of tiny reads, and each of them
 * is slow for a file on the disk. Its own read buffer is no way out: with it, a
 * query shows old data after a change, and a file cannot be registered again
 * while a query reads it.
 */
export class DuckDBWithWatchedFiles extends duckdb.AsyncDuckDB {
  private readonly watchedFiles = new Map<string, WatchedFile>();
  private check: Promise<void> | null = null;

  /**
   * Registers a file from the disk, in memory if it is small enough. Queries that
   * start after a change of the file see its new content.
   */
  async registerWatchedFile(name: string, handle: FileSystemFileHandle): Promise<File> {
    const file = await handle.getFile();
    let total = file.size;
    for (const [other, watched] of this.watchedFiles)
      if (other !== name) total += watched.file.size;
    if (file.size > MAX_FILE_BYTES || total > MAX_TOTAL_BYTES) {
      await this.dropFile(name);
      await this.registerFileHandle(name, file, duckdb.DuckDBDataProtocol.BROWSER_FILEREADER, true);
      return file;
    }
    await this.load(name, { handle, file });
    return file;
  }

  private async load(name: string, watched: WatchedFile, previous?: WatchedFile): Promise<void> {
    // First read everything, so that DuckDB is never without the file for long.
    const bytes = new Uint8Array(await watched.file.arrayBuffer());
    // Somebody removed the file, or registered another one.
    if (previous && this.watchedFiles.get(name) !== previous) return;
    await super.dropFile(name);
    await this.registerFileBuffer(name, bytes);
    this.watchedFiles.set(name, watched);
  }

  private async checkFile(name: string, watched: WatchedFile): Promise<void> {
    try {
      // The browser refuses to read a file that has changed since `getFile`.
      await watched.file.slice(0, 1).arrayBuffer();
      return;
    } catch {
      // It changed.
    }
    try {
      const file = await watched.handle.getFile();
      await this.load(name, { handle: watched.handle, file }, watched);
    } catch (error) {
      // It is gone, or a program is just saving it. The old content is better than
      // nothing, and the next query tries again.
      console.warn(`Could not load ${name} again:`, error);
    }
  }

  private async checkFiles(): Promise<void> {
    if (this.watchedFiles.size === 0) return;
    this.check ??= Promise.all(
      Array.from(this.watchedFiles, ([name, watched]) => this.checkFile(name, watched)),
    )
      .then(() => undefined)
      .finally(() => {
        this.check = null;
      });
    await this.check;
  }

  override async dropFile(name: string): Promise<null> {
    this.watchedFiles.delete(name);
    return super.dropFile(name);
  }

  override async dropFiles(names?: string[]): Promise<null> {
    if (names) names.forEach((name) => this.watchedFiles.delete(name));
    else this.watchedFiles.clear();
    return super.dropFiles(names);
  }

  // Every query goes through one of these.

  override async runQuery(...args: Parameters<duckdb.AsyncDuckDB['runQuery']>) {
    await this.checkFiles();
    return super.runQuery(...args);
  }

  override async startPendingQuery(...args: Parameters<duckdb.AsyncDuckDB['startPendingQuery']>) {
    await this.checkFiles();
    return super.startPendingQuery(...args);
  }

  override async createPrepared(...args: Parameters<duckdb.AsyncDuckDB['createPrepared']>) {
    await this.checkFiles();
    return super.createPrepared(...args);
  }

  override async runPrepared(...args: Parameters<duckdb.AsyncDuckDB['runPrepared']>) {
    await this.checkFiles();
    return super.runPrepared(...args);
  }

  override async sendPrepared(...args: Parameters<duckdb.AsyncDuckDB['sendPrepared']>) {
    await this.checkFiles();
    return super.sendPrepared(...args);
  }
}
