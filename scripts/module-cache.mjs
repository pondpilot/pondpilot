import { createHash } from 'node:crypto';

export const DUCKDB_WASM_VERSION = '1.33.1-dev124.0';
export const DUCKDB_EXTENSION_VERSION = '2.0.1';

const duckDbWasmBase = `https://cdn.jsdelivr.net/npm/@duckdb/duckdb-wasm@${DUCKDB_WASM_VERSION}/dist`;
const duckDbExtensionBase = `https://extensions.duckdb.org/v${DUCKDB_EXTENSION_VERSION}`;

/**
 * Exact browser resources used by the integration suite. Checksums intentionally live next to
 * their URLs so dependency upgrades cannot silently change the test runtime.
 */
export const moduleCacheResources = Object.freeze([
  {
    url: `${duckDbWasmBase}/duckdb-browser-base.worker.js`,
    sha256: 'e7d044df869a7f30f0511eab223396262d0234dc72d3944e4787ae6a73130c40',
  },
  {
    url: `${duckDbWasmBase}/duckdb-base.wasm`,
    sha256: '2acaf8b433bf3adf623c88df96844c8577b1ed3c8556809e766670cba978d144',
  },
  ...[
    {
      name: 'httpfs',
      sha256: '081ae1f21417983af873bc870f863b20a4c275bd762de5646dad60f148d87523',
    },
    {
      name: 'iceberg',
      sha256: '3339e49312750ff2dee8b2c675e7454ec368e751576776075869d45ec3b66eeb',
    },
    {
      name: 'parquet',
      sha256: 'fa88a43aa7366f3ac3b6d0ea6b3a0292c8da45b06070aabcd56da1233078ebcf',
    },
    {
      name: 'avro',
      sha256: 'e80549a68d6e9dc9958f058d7482395c1d4e2ad76c5141d860144f88ed347ee8',
    },
    {
      name: 'json',
      sha256: '01a1b18983a3515e606863c8cf284ec9ee988e7a7f578dbd1ef9c83c5b096389',
    },
    {
      name: 'excel',
      sha256: '6a96bc7f47c4a622c7e9bc6aa8f5f17fe79611fde47be4bb30a583a2d38e958b',
    },
    {
      name: 'sqlite_scanner',
      sha256: 'c189a7f10a67831ca591dbdb2112e9819b3c96530c45449a62426bc4105d3d2b',
    },
  ].map(({ name, sha256 }) => ({
    url: `${duckDbExtensionBase}/wasm_eh/${name}.duckdb_extension.wasm`,
    sha256,
  })),
  // Quack build pinned by src/utils/quack.ts. Only the opt-in RUN_QUACK_E2E scenarios request it.
  {
    url: `${duckDbExtensionBase}/wasm_eh/quack.duckdb_extension.wasm`,
    sha256: 'd28dc1c9d1c8cf47a3d8c3afd3e8f7ae30d95203ad1107c0b58ee9c415f0481f',
  },
]);

export const localModuleArtifacts = Object.freeze([
  {
    path: 'public/duckdb-extensions/read_stat/read_stat.duckdb_extension.wasm',
    sha256: 'def7439baf6c167a5b1cf96df9b616eb20fc9fc381610ba458bb50847e7ce24f',
  },
  {
    path: 'public/duckdb-extensions/read_stat/wasm_threads/read_stat.duckdb_extension.wasm',
    sha256: 'd85b28740cc31b112ae9b866d43f1fc2dd3a6b7ecca8398f45289a44d4d77134',
  },
]);

export function getModuleCacheKey(input) {
  const url = input instanceof URL ? input : new URL(input);
  return encodeURIComponent(`${url.host}${url.pathname}`);
}

export function sha256(input) {
  return createHash('sha256').update(input).digest('hex');
}
