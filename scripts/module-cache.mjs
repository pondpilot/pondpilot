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
  {
    url: `${duckDbWasmBase}/duckdb-browser-threads.worker.js`,
    sha256: 'f9d92cf63459a9fffb2b700a118b9ccbc3cd3fceee6988e6ed30d73ce25bbd73',
  },
  {
    url: `${duckDbWasmBase}/duckdb-browser-threads.pthread.worker.js`,
    sha256: '260191dece5f25b5225f28427dae58193c5bb877164faa410953ab336f1542ef',
  },
  {
    url: `${duckDbWasmBase}/duckdb-threads.wasm`,
    sha256: '43536694e001a3de03f078507ccd7c896400aae7c12128af2f9d32abd50e28ad',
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
  ...[
    {
      name: 'httpfs',
      sha256: 'c9c134dfbadfb3780dce4031c9da2b2760abd719ed648c7896c4ab61c1ce918b',
    },
    {
      name: 'iceberg',
      sha256: '554c9231ed5c173b5587f3ef558cd567c712075018cc7ea1ff8eabf86373fbea',
    },
    {
      name: 'avro',
      sha256: '1e19b7a3d86f487d1bb8f9088eb87ce03d6ce634c5f20016b0980618f57778c0',
    },
    {
      name: 'parquet',
      sha256: '7efbe6c140eb5cebdd5476eb96b53696c21c87cacd1492d5fdd150d81b561410',
    },
    {
      name: 'json',
      sha256: 'a673a40a948c11235bb3a757d3ed1caabdd60f8a143435c77ce604d71fb2c8e5',
    },
    {
      name: 'excel',
      sha256: '71f4fff9f0c2b9063903e9ab9efc8dc0786cd2dc7b098df500574996a1685e48',
    },
    {
      name: 'sqlite_scanner',
      sha256: '0a227dc0aafa9907f64ab66eaa9031ca65b3afafa8f3c56d45739579a34f7624',
    },
  ].map(({ name, sha256 }) => ({
    url: `${duckDbExtensionBase}/wasm_threads/${name}.duckdb_extension.wasm`,
    sha256,
  })),
  // Quack build pinned by src/utils/quack.ts. Only the opt-in RUN_QUACK_E2E scenarios request it.
  {
    url: `${duckDbExtensionBase}/wasm_eh/quack.duckdb_extension.wasm`,
    sha256: 'd28dc1c9d1c8cf47a3d8c3afd3e8f7ae30d95203ad1107c0b58ee9c415f0481f',
  },
  {
    url: `${duckDbExtensionBase}/wasm_threads/quack.duckdb_extension.wasm`,
    sha256: '4ee42ca4abbe6d7eb63032bd848e7293a2c71ee1c0a90b54aecb79721fc64894',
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
