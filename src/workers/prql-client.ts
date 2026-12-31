import type { PrqlResult } from '@utils/prql/compiler';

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

/** Formats PRQL. The compiler drops comments, so do not use this on a query that has any. */
export const formatPrql = (source: string): Promise<PrqlResult> => send('format', source);
