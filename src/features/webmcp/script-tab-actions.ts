import type { DataAdapterApi } from '@models/data-adapter';
import type { TabId } from '@models/tab';

export type ScriptTabActions = {
  runQuery: (sql: string, signal?: AbortSignal) => Promise<boolean | undefined>;
  cancel: () => Promise<void>;
  adapter: DataAdapterApi;
  executionToken: string;
};

// Both human actions and tools use the mounted tab's execution and data adapter.
// No second SQL executor or result cache is created for agents.
export const scriptTabActions = new Map<TabId, ScriptTabActions>();

export async function waitFor<T>(read: () => T | undefined, signal: AbortSignal): Promise<T> {
  for (;;) {
    signal.throwIfAborted();
    const result = read();
    if (result !== undefined) return result;
    await new Promise<void>((resolve, reject) => {
      const abort = () => {
        clearTimeout(timer);
        reject(new Error('Operation cancelled.'));
      };
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', abort);
        resolve();
      }, 25);
      signal.addEventListener('abort', abort, { once: true });
    });
  }
}
