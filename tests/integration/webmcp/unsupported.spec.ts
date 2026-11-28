import { expect } from '@playwright/test';

import { test } from '../fixtures/page';

test.use({ launchOptions: { executablePath: process.env.WEBMCP_CHROMIUM_EXECUTABLE, args: [] } });

test('keeps the workspace usable without native WebMCP and explains browser support', async ({
  page,
}) => {
  await page.evaluate(() =>
    window.dispatchEvent(new CustomEvent('navigate-to-route', { detail: { route: '/settings' } })),
  );
  await page.getByRole('button', { name: 'Agent access', exact: true }).click();
  await expect(page.getByText('WebMCP is unavailable', { exact: true })).toBeVisible();
  await expect(
    page.getByLabel('Enable agent access for this session', { exact: true }),
  ).toBeDisabled();
});
