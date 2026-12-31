import type { AsyncDuckDBConnection } from '@duckdb/duckdb-wasm';
import type * as arrow from 'apache-arrow';

/**
 * Releases a result abandoned after `send()` returned. DuckDB-Wasm 2.0's
 * cancelSent() only cancels pending queries. Starting another pending query
 * replaces an open result while preserving connection-local state.
 */
export async function discardDuckDBResult(conn: AsyncDuckDBConnection): Promise<void> {
  const empty = await conn.send('SELECT 1 WHERE FALSE', false);
  await empty.readAll();
}

type BatchResult<T extends arrow.TypeMap = any> =
  { done: false; value: arrow.RecordBatch<T> } | { done: true; value: null };

/**
 * A wrapper around the Arrow async batch streaming reader produced by our pool
 * implementation. It has two enhancements over the original:
 * 1. Provides a slightly better typed and more stable `next()` API. As soon as
 *    there are no batches or batch is empty, it will return `done: true`
 *    (no spurious empty batch at the ed)
 * 2. It self-manages. When it is exhausted or canceled - it will release the
 *    underlying connection back to the pool.
 */
export class AsyncDuckDBPooledStreamReader<T extends { [key: string]: arrow.DataType }> {
  /** The underlying arrow stream reader */
  private _reader: arrow.AsyncRecordBatchStreamReader<T> | null;
  private _read: Promise<IteratorResult<arrow.RecordBatch<T>>> | undefined;
  private _close: Promise<void> | undefined;
  private readonly _conn: AsyncDuckDBConnection;
  /** A callabck that this reader will call when exhausted/closed/cancelled */
  private _onClose: () => Promise<void>;

  constructor({
    reader,
    conn,
    onClose,
  }: {
    reader: arrow.AsyncRecordBatchStreamReader<T>;
    conn: AsyncDuckDBConnection;
    onClose: () => Promise<void>;
  }) {
    this._reader = reader;
    this._conn = conn;
    this._onClose = onClose;
  }

  /**
   * If `true`, the reader is closed and can't be used anymore.
   *
   * This doesn't mean it reached the end of the stream, as it
   * can be canceled at any time.
   */
  public get closed(): boolean {
    return this._reader === null;
  }

  /**
   * Gracefully close reader. If `closed` this is a no-op.
   */
  public async close() {
    await this.finish(false);
  }

  private async finish(exhausted: boolean) {
    const reader = this._reader;
    if (reader) {
      this._reader = null;
      this._close = (async () => {
        try {
          // Let an in-flight read and Arrow's prefetched request finish before
          // replacing the result on this connection.
          await this._read?.catch(() => {});
          if (!exhausted) {
            await reader.cancel();
            await discardDuckDBResult(this._conn);
          }
        } finally {
          await this._onClose();
        }
      })();
    }
    await this._close;
  }

  // Re-expose smart versions of some the reader APIs

  /**
   * Cancel the reader. This is an alias for `close()`.
   */
  public async cancel() {
    await this.close();
  }

  /**
   * Iterate over the batches in the stream.
   *
   * If `closed`, this will continue to return `done: true`.
   */
  public async next(): Promise<BatchResult<T>> {
    if (this._reader === null) {
      // If we are closed, just return
      return { done: true, value: null };
    }

    const read = this._reader.next();
    this._read = read;
    const { done, value } = await read;
    if (this._reader === null) return { done: true, value: null };

    if (done || !value) {
      // If we are done, close the reader
      await this.finish(true);

      return { done: true, value: null };
    }

    return { done: false, value };
  }
}
