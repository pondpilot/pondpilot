import { createRequire } from 'node:module';

import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import tsconfigPaths from 'vite-tsconfig-paths';
import { VitePWA } from 'vite-plugin-pwa';
import svgr from 'vite-plugin-svgr';

const require = createRequire(import.meta.url);

const getNodeModulesPackage = (id) => {
  const normalizedId = id.replaceAll('\\', '/');
  const nodeModulesIndex = normalizedId.lastIndexOf('/node_modules/');

  if (nodeModulesIndex === -1) {
    return undefined;
  }

  const [scopeOrName, scopedName] = normalizedId
    .slice(nodeModulesIndex + '/node_modules/'.length)
    .split('/');

  return scopeOrName.startsWith('@')
    ? `${scopeOrName}/${scopedName}`
    : scopeOrName;
};

const getManualChunkName = (id) => {
  const packageName = getNodeModulesPackage(id);

  if (packageName === 'monaco-editor' || packageName === '@monaco-editor/react') {
    return 'monaco';
  }

  if (packageName?.startsWith('@mantine/')) {
    return 'mantine';
  }

  if (packageName === 'reactflow' || packageName === '@dagrejs/dagre') {
    return 'flow';
  }

  if (packageName === 'recharts') {
    return 'charts';
  }

  if (packageName === 'apache-arrow') {
    return 'arrow';
  }

  if (packageName === '@duckdb/duckdb-wasm') {
    return 'duckdb';
  }

  return undefined;
};

const getVersionInfo = () => {
  try {
    const packageJson = require('./package.json');

    return `v${packageJson.version}`;
  } catch (e) {
    throw new Error('Failed to get version info: ' + e);
  }
};

export default defineConfig(({ mode }) => {
  // Check for DOCKER_BUILD environment variable
  const isDockerBuild = process.env.DOCKER_BUILD === 'true';

  // Get and normalize base path from environment variable, default to '/'
  // Ensures it both starts and ends with a single '/'
  const getNormalizedBasePath = (value) => {
    let path = (value || '/').trim();
    // Collapse all consecutive slashes into single slashes
    path = path.replace(/\/+/g, '/');
    // Ensure leading slash
    if (!path.startsWith('/')) {
      path = '/' + path;
    }
    // Ensure trailing slash
    if (!path.endsWith('/')) {
      path = path + '/';
    }
    return path;
  };

  const basePath = getNormalizedBasePath(process.env.VITE_BASE_PATH);
  // Provide build-time visibility (won't ship to client bundle)
  console.log(`[build] Using base path: ${basePath}`);

  return {
    mode: mode === 'int-test-build' ? 'production' : mode,
    base: basePath,
    server: {
      headers: {
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'credentialless',
      },
    },
    define: {
      __INTEGRATION_TEST__: mode === 'int-test-build',
      __VERSION__: JSON.stringify(getVersionInfo()),
    },
    plugins: [
      react(),
      tsconfigPaths(),
      VitePWA({
        disable: mode !== 'production' || isDockerBuild, // Disable PWA for Docker builds
        registerType: 'autoUpdate',
        workbox: {
          clientsClaim: true,
          skipWaiting: true,
          cleanupOutdatedCaches: true,
          maximumFileSizeToCacheInBytes: 25000000,
          // Fetch the optional local extension only on first use.
          globIgnores: ['**/node_modules/**/*', 'duckdb-extensions/read_stat/**/*.wasm'],
          // Cache duckdb CDN resources
          runtimeCaching: [
            {
              // The local URL is unversioned. Revalidate across app upgrades
              // and retain the last successful download for offline imports.
              urlPattern:
                /\/duckdb-extensions\/read_stat\/(?:wasm_threads\/)?read_stat\.duckdb_extension\.wasm$/,
              handler: 'NetworkFirst',
              options: {
                cacheName: 'duckdb-read-stat-cache',
                fetchOptions: { cache: 'no-cache' },
                cacheableResponse: { statuses: [200] },
              },
            },
            {
              urlPattern: /^https:\/\/cdn\.jsdelivr\.net\/npm\/@duckdb\/duckdb-wasm.*/,
              handler: 'CacheFirst',
              options: {
                cacheName: 'duckdb-wasm-cache',
                expiration: {
                  maxEntries: 10,
                  maxAgeSeconds: 60 * 60 * 24 * 30, // 30 days
                },
                cacheableResponse: {
                  statuses: [0, 200],
                },
              },
            },
            // New runtime caching for duckdb extensions
            {
              urlPattern: /^https:\/\/extensions\.duckdb\.org\/.*/,
              handler: 'CacheFirst',
              options: {
                cacheName: 'duckdb-extensions-cache',
                expiration: {
                  maxEntries: 10,
                  maxAgeSeconds: 60 * 60 * 24 * 30, // 30 days
                },
                cacheableResponse: {
                  statuses: [0, 200],
                },
              },
            },
            // SheetJS CDN resources
            {
              urlPattern: /^https:\/\/cdn\.sheetjs\.com\/.*/,
              handler: 'CacheFirst',
              options: {
                cacheName: 'sheetjs-cache',
                expiration: {
                  maxEntries: 10,
                  maxAgeSeconds: 60 * 60 * 24 * 30, // 30 days
                },
                cacheableResponse: {
                  statuses: [0, 200],
                },
              },
            },
          ],
        },
        manifest: {
          display_override: ['window-controls-overlay'],
          categories: ['productivity'],
          launch_handler: {
            client_mode: 'focus-existing',
          },
          name: 'PondPilot',
          short_name: 'PondPilot',
          start_url: basePath,
          display: 'standalone',
          background_color: '#ffffff',
          theme_color: '#000000',
          icons: [
            {
              src: './assets/pwa-icons/192.png',
              sizes: '192x192',
              type: 'image/png',
            },
            {
              src: './assets/pwa-icons/512.png',
              sizes: '512x512',
              type: 'image/png',
            },
            {
              src: './assets/pwa-icons/512.png',
              sizes: '512x512',
              type: 'image/png',
              purpose: 'any maskable',
            },
          ],
        },
      }),
      svgr(),
    ],
    worker: {
      format: 'es',
      plugins: () => [tsconfigPaths()],
    },

    build: {
      sourcemap: mode === 'development',
      rolldownOptions: {
        output: {
          codeSplitting: {
            groups: [
              {
                name: (id) => getManualChunkName(id) ?? null,
              },
            ],
          },
        },
      },
    },
    optimizeDeps: {
      exclude: ['@duckdb/duckdb-wasm'],
      include: ['node-sql-parser'],
    },
  };
});
