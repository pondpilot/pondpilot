import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { chromium } from '@playwright/test';
import { build } from 'vite';

import { getModuleCacheKey, moduleCacheResources, sha256 } from '../../scripts/module-cache.mjs';

export const root = fileURLToPath(new URL('../../', import.meta.url));
const origin = 'https://gallery.invalid';
const types = {
  '.html': 'text/html',
  '.js': 'application/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
};

// Use the same entry point, lazy chunks, workers and test IDs as yarn build:test.
// Keep the build in memory, without modifying dist or launching a local HTTP server.
export async function buildApp() {
  const { output } = await build({
    root,
    configFile: join(root, 'vite.config.mjs'),
    mode: 'int-test-build',
    base: '/',
    envDir: false,
    envPrefix: [],
    logLevel: 'error',
    build: { write: false },
  });
  return new Map(output.map((file) => ['/' + file.fileName, file.code ?? file.source]));
}

export function launch() {
  return chromium.launch({
    args: ['--host-resolver-rules=MAP * ~NOTFOUND', '--disable-background-networking'],
  });
}

const modules = new Map(moduleCacheResources.map((item) => [item.url, item]));
const verified = new Map();
async function offlineResource(url, assets) {
  if (url.origin === origin) {
    const path = url.pathname === '/' ? '/index.html' : url.pathname;
    const body = assets.get(path);
    if (body !== undefined) {
      return { contentType: types[extname(path)], body: Buffer.from(body) };
    }
    if (/^\/(assets\/|duckdb-extensions\/|favicon\.svg$)/.test(path)) {
      return { path: join(root, 'public', path) };
    }
  }
  const module = modules.get(url.href);
  if (module) {
    const path = join(root, '.module-cache', getModuleCacheKey(url));
    if (!verified.has(path)) {
      const body = await readFile(path);
      if (sha256(body) !== module.sha256) throw new Error('Checksum mismatch for ' + path);
      verified.set(path, body);
    }
    return {
      contentType: types[extname(url.pathname)],
      headers: { 'access-control-allow-origin': '*' },
      body: verified.get(path),
    };
  }
  // Keep the same offline font fallback used in the web integration suite.
  if (url.origin === 'https://fonts.googleapis.com') return { contentType: 'text/css', body: '' };
  throw new Error('Unmapped offline request ' + url.href);
}

// Each workflow gets its own ephemeral OPFS, IndexedDB, tabs, and settings.
export async function openApp(browser, assets, { width, height, theme }, firstRun = false) {
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: 1,
    colorScheme: theme,
    reducedMotion: 'reduce',
    locale: 'en-US',
    timezoneId: 'UTC',
    serviceWorkers: 'block',
  });
  const errors = [];
  await context.route('**/*', async (route) => {
    try {
      await route.fulfill(await offlineResource(new URL(route.request().url()), assets));
    } catch (error) {
      errors.push(error);
      await route.abort();
    }
  });
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error));
  page.setDefaultTimeout(12_000);
  if (!firstRun) {
    await page.addInitScript(() => localStorage.setItem('ONBOARDING_SHOWN', 'true'));
  }
  try {
    await page.goto(origin);
    await page.locator('[data-testid="app-state"][data-app-load-state="ready"]').waitFor({
      state: 'attached',
      timeout: 30_000,
    });
    await page.locator('html[data-mantine-color-scheme="' + theme + '"]').waitFor();
    return { context, page, errors };
  } catch (error) {
    await context.close();
    throw new AggregateError([...errors, error], 'Failed to open the React app');
  }
}
