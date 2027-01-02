/* eslint-disable local-rules/no-playwright-page-methods */
import { setOnboardingShown, waitForAppReady } from '../utils';
import { test as base } from './base';

type PageFixtures = {
  isolated: boolean;
  reloadPage: () => Promise<void>;
};

export const test = base.extend<PageFixtures>({
  isolated: [false, { option: true }],
  page: async ({ page, isolated, baseURL }, use) => {
    if (isolated && baseURL) {
      const origin = new URL(baseURL).origin;
      // Production serves both the document and its workers with isolation headers.
      await page.route(
        (url) =>
          url.origin === origin && (url.pathname === '/' || url.pathname.includes('-worker-')),
        async (route) => {
          const response = await route.fetch();
          return route.fulfill({
            response,
            headers: {
              ...response.headers(),
              'Cross-Origin-Opener-Policy': 'same-origin',
              'Cross-Origin-Embedder-Policy': 'credentialless',
            },
          });
        },
      );
    }

    // ---------- BEFORE EACH TEST ----------

    // Set up File Access API mocks before loading the app
    await page.evaluate(() => {
      // Mock the File Access API to enable app initialization
      if (!('showOpenFilePicker' in window)) {
        Object.defineProperty(window, 'showOpenFilePicker', {
          value: async () => [],
          writable: true,
          configurable: true,
        });
      }
      if (!('showDirectoryPicker' in window)) {
        Object.defineProperty(window, 'showDirectoryPicker', {
          value: async () => ({}),
          writable: true,
          configurable: true,
        });
      }
    });

    // Set local storage before navigating to the page
    await setOnboardingShown(page);

    // Navigate to page with localStorage already set
    await page.goto('/');

    await waitForAppReady(page);

    await use(page);
  },
  reloadPage: async ({ page }, use) => {
    await use(async () => {
      await page.reload();
      await waitForAppReady(page);
    });
  },
});
