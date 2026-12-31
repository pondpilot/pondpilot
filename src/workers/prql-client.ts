import type { PrqlError, PrqlResult } from '@utils/prql/compiler';
import { getPrqlQueries } from '@utils/prql/pipeline';

import type { PrqlRequest, PrqlResponse } from './prql-worker';

const REQUEST_TIMEOUT_MS = 30_000;

const CRASHED: PrqlResult = {
  ok: false,
  errors: [{ message: 'The PRQL compiler could not process this query.', hints: [], span: null }],
};

type Pending = {
  request: PrqlRequest;
  resolve: (result: PrqlResult) => void;
  reject: (error: Error) => void;
  timeoutId: ReturnType<typeof setTimeout>;
};

let worker: Worker | null = null;
let lastId = 0;
const pending = new Map<number, Pending>();

function take(id: number): Pending | undefined {
  const entry = pending.get(id);
  if (entry) {
    clearTimeout(entry.timeoutId);
    pending.delete(id);
  }
  return entry;
}

function stop(error: Error): void {
  worker?.terminate();
  worker = null;
  for (const id of [...pending.keys()]) take(id)?.reject(error);
}

function getWorker(): Worker {
  if (worker) return worker;

  const created = new Worker(new URL('./prql-worker.ts', import.meta.url), { type: 'module' });
  created.onmessage = ({ data }: MessageEvent<PrqlResponse>) => {
    const entry = take(data.id);
    if (data.status === 'done') {
      entry?.resolve(data.result);
    } else if (data.status === 'failed') {
      entry?.reject(new Error(`Could not load the PRQL compiler. ${data.error}`));
    } else {
      entry?.resolve(CRASHED);
      // The module is unusable now. The other requests go to a new worker.
      created.terminate();
      worker = null;
      for (const { request } of pending.values()) getWorker().postMessage(request);
    }
  };
  created.onerror = () => stop(new Error('Could not load the PRQL compiler.'));
  worker = created;
  return created;
}

function send(type: PrqlRequest['type'], source: string): Promise<PrqlResult> {
  lastId += 1;
  const request: PrqlRequest = { id: lastId, type, source };
  return new Promise((resolve, reject) => {
    const timeoutId = setTimeout(
      () => stop(new Error('The PRQL compiler took too long.')),
      REQUEST_TIMEOUT_MS,
    );
    pending.set(request.id, { request, resolve, reject, timeoutId });
    getWorker().postMessage(request);
  });
}

/** Compiles PRQL to DuckDB SQL. Rejects only if the compiler does not load or answer. */
export const compilePrql = (source: string): Promise<PrqlResult> => send('compile', source);

export type PrqlCompiledQuery = {
  /** The query for the compiler, with the same positions as in the script. */
  text: string;
  start: number;
  sql: string;
};

/** Compiles every query of a script. Stops at the first one with an error. */
export async function compilePrqlScript(
  source: string,
): Promise<
  { ok: true; queries: PrqlCompiledQuery[] } | { ok: false; text: string; error: PrqlError }
> {
  const queries: PrqlCompiledQuery[] = [];
  for (const { text, start } of getPrqlQueries(source)) {
    const result = await compilePrql(text);
    if (!result.ok) return { ok: false, text, error: result.errors[0] };
    queries.push({ text, start, sql: result.output });
  }
  return { ok: true, queries };
}

/** Formats PRQL and keeps its comments. */
export const formatPrql = (source: string): Promise<PrqlResult> => send('format', source);
