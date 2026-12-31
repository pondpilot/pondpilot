/**
 * PRQL Web Worker
 *
 * Keeps the 5.5 MB compiler off the main thread and out of the main bundle. It
 * is also the only thing that a crash of the compiler takes down, see
 * prql-client.ts.
 */
import { compilePrqlSource, PrqlBindings, PrqlCrashError, PrqlResult } from '@utils/prql/compiler';
import { formatPrqlWithComments } from '@utils/prql/format';
import init, {
  compile,
  CompileOptions,
  pl_to_prql as printTree,
  prql_to_pl as parseTree,
} from 'prqlc/dist/web/prqlc_js.js';
import wasmUrl from 'prqlc/dist/web/prqlc_js_bg.wasm?url';

export type PrqlRequest = { id: number; type: 'compile' | 'format'; source: string };

export type PrqlResponse =
  | { id: number; status: 'done'; result: PrqlResult }
  | { id: number; status: 'crashed' }
  | { id: number; status: 'failed'; error: string };

const bindings: PrqlBindings = {
  compile: (source) => {
    const options = new CompileOptions();
    options.target = 'sql.duckdb';
    options.signature_comment = false;
    return compile(source, options);
  },
  parse: parseTree,
  print: printTree,
};

let ready: Promise<unknown> | null = null;

self.onmessage = async ({ data }: MessageEvent<PrqlRequest>) => {
  const { id, type, source } = data;
  const respond = (response: PrqlResponse) => self.postMessage(response);

  try {
    ready ??= init({ module_or_path: wasmUrl });
    await ready;
    const run = type === 'format' ? formatPrqlWithComments : compilePrqlSource;
    respond({ id, status: 'done', result: run(bindings, source) });
  } catch (error) {
    if (error instanceof PrqlCrashError) {
      respond({ id, status: 'crashed' });
    } else {
      // Loading failed, for example while offline. Try again next time.
      ready = null;
      respond({ id, status: 'failed', error: String(error) });
    }
  }
};
