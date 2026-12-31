import { useSyncExternalStore } from 'react';

let version = 0;
const listeners = new Set<() => void>();

/** Call this after a statement that may have changed data in any table. */
export function markDataChanged(): void {
  version += 1;
  listeners.forEach((listener) => listener());
}

export const getDataVersion = (): number => version;

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/** Changes whenever a script may have changed data, in any tab. */
export const useDataVersion = (): number => useSyncExternalStore(subscribe, getDataVersion);
