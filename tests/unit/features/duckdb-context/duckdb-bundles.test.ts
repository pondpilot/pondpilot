import type { DuckDBBundles } from '@duckdb/duckdb-wasm';
import {
  deriveThreadsBundle,
  isThreadsBundleSelection,
  recommendedThreadCount,
  resolveDuckDBBundles,
  withoutThreadsBundle,
} from '@features/duckdb-context/duckdb-bundles';
import { describe, it, expect } from '@jest/globals';

const CDN_BASE = 'https://cdn.jsdelivr.net/npm/@duckdb/duckdb-wasm@1.33.1-dev110.0/dist/';

const defaultBundles = (): DuckDBBundles => ({
  base: {
    mainModule: `${CDN_BASE}duckdb-base.wasm`,
    mainWorker: `${CDN_BASE}duckdb-browser-base.worker.js`,
  },
});

const threadsBundle = {
  mainModule: `${CDN_BASE}duckdb-threads.wasm`,
  mainWorker: `${CDN_BASE}duckdb-browser-threads.worker.js`,
  pthreadWorker: `${CDN_BASE}duckdb-browser-threads.pthread.worker.js`,
};

describe('duckdb-bundles', () => {
  describe('deriveThreadsBundle', () => {
    it('derives the threads artifact URLs from the base main module URL', () => {
      expect(deriveThreadsBundle(`${CDN_BASE}duckdb-base.wasm`)).toEqual(threadsBundle);
    });

    it('returns undefined for a URL that does not end in the base filename', () => {
      expect(deriveThreadsBundle(`${CDN_BASE}custom-build.wasm`)).toBeUndefined();
    });

    it('returns undefined for a URL without a path separator', () => {
      expect(deriveThreadsBundle('duckdb-base.wasm')).toBeUndefined();
    });
  });

  describe('resolveDuckDBBundles', () => {
    it('omits threads when explicitly disabled', () => {
      const bundles = defaultBundles();
      expect(
        resolveDuckDBBundles({ ...bundles, threads: threadsBundle }, { enableThreads: false }),
      ).toEqual(bundles);
    });

    it('offers the threads bundle by default', () => {
      const resolved = resolveDuckDBBundles(defaultBundles());
      expect(resolved.base).toEqual(defaultBundles().base);
      expect(resolved.threads).toEqual(threadsBundle);
    });

    it('omits the threads entry when the base URL is not a standard dist layout', () => {
      const bundles = defaultBundles();
      bundles.base.mainModule = `${CDN_BASE}renamed.wasm`;
      const resolved = resolveDuckDBBundles(bundles, { enableThreads: true });
      expect(resolved.threads).toBeUndefined();
    });

    it('artifact URL overrides replace the base entry and never offer threads', () => {
      const resolved = resolveDuckDBBundles(defaultBundles(), {
        mainModule: 'https://example.com/duckdb-base.wasm',
        mainWorker: 'https://example.com/duckdb-browser-base.worker.js',
        enableThreads: true,
      });
      expect(resolved).toEqual({
        base: {
          mainModule: 'https://example.com/duckdb-base.wasm',
          mainWorker: 'https://example.com/duckdb-browser-base.worker.js',
        },
      });
    });

    it('keeps the default worker when only the main module is overridden', () => {
      const resolved = resolveDuckDBBundles(defaultBundles(), {
        mainModule: 'https://example.com/duckdb-base.wasm',
      });
      expect(resolved.base.mainWorker).toBe(defaultBundles().base.mainWorker);
    });
  });

  describe('isThreadsBundleSelection', () => {
    it('identifies a selected threads bundle by its main module URL', () => {
      const bundles = resolveDuckDBBundles(defaultBundles(), { enableThreads: true });
      expect(isThreadsBundleSelection({ ...bundles.threads! }, bundles)).toBe(true);
    });

    it('returns false for a base selection', () => {
      const bundles = resolveDuckDBBundles(defaultBundles(), { enableThreads: true });
      const selected = { ...bundles.base, pthreadWorker: null };
      expect(isThreadsBundleSelection(selected, bundles)).toBe(false);
    });

    it('returns false when no threads bundle is offered', () => {
      const bundles = defaultBundles();
      const selected = { ...bundles.base, pthreadWorker: null };
      expect(isThreadsBundleSelection(selected, bundles)).toBe(false);
    });
  });

  describe('withoutThreadsBundle', () => {
    it('strips the threads entry and keeps base', () => {
      const bundles = resolveDuckDBBundles(defaultBundles(), { enableThreads: true });
      expect(withoutThreadsBundle(bundles)).toEqual({ base: bundles.base });
    });
  });

  describe('recommendedThreadCount', () => {
    it('returns the floor of 2 when concurrency is unknown or tiny', () => {
      expect(recommendedThreadCount(Number.NaN)).toBe(2);
      expect(recommendedThreadCount(0)).toBe(2);
      expect(recommendedThreadCount(1)).toBe(2);
      expect(recommendedThreadCount(2)).toBe(2);
    });

    it('leaves one core for the main thread', () => {
      expect(recommendedThreadCount(4)).toBe(3);
      expect(recommendedThreadCount(5)).toBe(4);
    });

    it('caps at 4 threads on large machines', () => {
      expect(recommendedThreadCount(16)).toBe(4);
      expect(recommendedThreadCount(32)).toBe(4);
    });
  });
});
