/**
 * DuckDB-WASM bundle resolution.
 *
 * DuckDB-WASM ships two builds: `base` (single-threaded, requires WebAssembly
 * exception handling — every supported browser has it) and `threads`
 * (additionally SIMD, bulk memory and shared-memory threads, and requires a
 * cross-origin isolated page). `duckdb.getJsDelivrBundles()` only returns
 * `base` — upstream excludes `threads` while it is experimental ("let the user
 * opt in explicitly"). The app is served cross-origin isolated
 * (Cross-Origin-Opener-Policy: same-origin / Cross-Origin-Embedder-Policy:
 * credentialless), so when the threads bundle is offered, `duckdb.selectBundle`
 * picks it whenever the browser reports `crossOriginIsolated` and supports
 * WASM threads and SIMD, and falls back to `base` otherwise — e.g. Safari,
 * which does not support COEP: credentialless and therefore never
 * cross-origin isolates the app.
 *
 * The threads bundle is opt-in (`VITE_DUCKDB_WASM_ENABLE_COI=true`): it is
 * still marked experimental upstream, and MotherDuck ships no wasm_threads
 * extension build. The runtime threads→base fallback in duckdb-context keeps
 * an enabled threads bundle safe.
 *
 * This module is deliberately free of runtime imports from
 * `@duckdb/duckdb-wasm` (type-only imports are erased) so the resolution
 * logic stays unit-testable in Node.
 */
import type { DuckDBBundle, DuckDBBundles } from '@duckdb/duckdb-wasm';

/** Env-driven overrides for bundle resolution (see `src/vite-env.d.ts`). */
export interface DuckDBBundleOverrides {
  /** Optional DuckDB-WASM main module URL used to test newer compatible builds. */
  mainModule?: string;
  /** Optional DuckDB-WASM main worker URL used to test newer compatible builds. */
  mainWorker?: string;
  /** Offers the multithreaded bundle for selection. */
  enableThreads?: boolean;
}

const BASE_MAIN_MODULE_FILENAME = 'duckdb-base.wasm';

/**
 * Derives the threads bundle URLs from the base main module URL.
 *
 * All bundle artifacts live side by side in the package `dist/` directory, so
 * deriving from the URL jsDelivr already pins to the installed package version
 * keeps the threads build in lockstep with the base build across upgrades.
 *
 * Returns undefined when the URL does not look like a standard dist layout
 * (in which case threads is simply not offered and selection proceeds as before).
 */
export function deriveThreadsBundle(
  baseMainModuleUrl: string,
): DuckDBBundles['threads'] | undefined {
  const lastSlash = baseMainModuleUrl.lastIndexOf('/');
  if (lastSlash === -1) return undefined;
  if (baseMainModuleUrl.slice(lastSlash + 1) !== BASE_MAIN_MODULE_FILENAME) return undefined;

  const dist = baseMainModuleUrl.slice(0, lastSlash + 1);
  return {
    mainModule: `${dist}duckdb-threads.wasm`,
    mainWorker: `${dist}duckdb-browser-threads.worker.js`,
    pthreadWorker: `${dist}duckdb-browser-threads.pthread.worker.js`,
  };
}

/**
 * Builds the bundle map handed to `duckdb.selectBundle`.
 *
 * Without overrides this is the default jsDelivr map extended with a derived
 * threads entry (when `enableThreads`). Explicit artifact URLs replace the
 * base entry and threads is not offered, since override URLs target one
 * specific build.
 */
export function resolveDuckDBBundles(
  defaultBundles: DuckDBBundles,
  overrides: DuckDBBundleOverrides = {},
): DuckDBBundles {
  const { mainModule, mainWorker, enableThreads } = overrides;

  if (mainModule || mainWorker) {
    return {
      base: {
        mainModule: mainModule || defaultBundles.base.mainModule,
        mainWorker: mainWorker || defaultBundles.base.mainWorker,
      },
    };
  }

  if (!enableThreads) {
    return defaultBundles;
  }

  const threads = deriveThreadsBundle(defaultBundles.base.mainModule);
  return threads ? { ...defaultBundles, threads } : defaultBundles;
}

/**
 * Returns true when `selectBundle` picked the multithreaded bundle.
 * Used to decide whether a failed initialization may retry single-threaded.
 */
export function isThreadsBundleSelection(bundle: DuckDBBundle, bundles: DuckDBBundles): boolean {
  return bundles.threads != null && bundle.mainModule === bundles.threads.mainModule;
}

/**
 * Returns the bundle map with the threads entry removed, for the
 * single-threaded retry after a failed threads initialization.
 */
export function withoutThreadsBundle(bundles: DuckDBBundles): DuckDBBundles {
  return { base: bundles.base };
}

/**
 * Thread count passed as `maximumThreads` when opening a multithreaded
 * database. DuckDB-WASM preallocates a worker pool. In 1.33.1-dev124.0,
 * requesting 8 query threads can stall dynamic extension loading. Cap at the
 * upstream default of 4 and leave a core for the main thread where possible.
 */
export function recommendedThreadCount(hardwareConcurrency: number): number {
  if (!Number.isFinite(hardwareConcurrency) || hardwareConcurrency < 2) {
    return 2;
  }
  return Math.max(2, Math.min(hardwareConcurrency - 1, 4));
}
