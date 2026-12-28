import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from '@playwright/test';

const url = pathToFileURL(resolve(process.argv[2], 'index.html')).href;
const decodeImages = () => Promise.all([...globalThis.document.images].map((img) => img.decode()));
const fitsWindow = () => globalThis.document.body.scrollWidth <= globalThis.innerWidth;
const showResults = () => {
  globalThis.location.hash = 'results-1180-dark';
};
const browser = await chromium.launch({ headless: true });
try {
  for (const [width, colorScheme] of [
    [1440, 'dark'],
    [390, 'light'],
  ]) {
    const page = await browser.newPage({
      viewport: { width, height: 960 },
      colorScheme,
      offline: true,
    });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('requestfailed', (r) => errors.push(r.url()));
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(m.text());
    });
    await page.goto(url + '#results-1180-dark');
    assert.equal(await page.locator('h1').innerText(), 'Results');
    assert.equal((await page.locator('nav button').count()) >= 80, true);
    assert.ok((await page.locator('#progress').innerText()).includes('states'));
    await page.locator('#overview').click();
    const cards = page.locator('#mosaic button');
    assert.equal(await cards.count(), await page.locator('nav button').count());
    assert.equal(await page.locator('#detail').isVisible(), false);
    if (process.env.POND_REVIEW_SHOTS) {
      await page
        .locator('#mosaic img')
        .first()
        .evaluate((img) => img.decode());
      await page.screenshot({
        path: resolve(process.env.POND_REVIEW_SHOTS, 'overview-' + width + '.png'),
      });
    }
    await cards.first().click();
    assert.equal(await page.locator('h1').innerText(), 'Start');
    await page.locator('#play').click();
    await page.waitForFunction(() => Number(globalThis.document.querySelector('#scrub').value) > 1);
    await page.locator('#play').click();
    assert.equal(await page.locator('#play').innerText(), 'Play views');
    await page.locator('#scrub').evaluate((input) => {
      input.value = 1;
      input.dispatchEvent(new Event('input'));
    });
    assert.equal(await page.locator('h1').innerText(), 'Start');
    await page.evaluate(showResults);
    await page.getByRole('heading', { name: 'Results', exact: true }).waitFor();
    await page.locator('#points').check();
    assert.ok((await page.locator('.point').count()) > 10);
    const hasInputs = await page.locator('#inputs').isVisible();
    if (hasInputs) {
      assert.equal(await page.locator('#tiles .crop').count(), 4);
      assert.equal(
        await page.locator('#target option').count(),
        await page.locator('.point').count(),
      );
      const first = page.locator('.point').first();
      await first.click();
      assert.equal(await page.locator('#target').inputValue(), '0');
      await page.locator('#next').click();
      assert.equal(await page.locator('#target').inputValue(), '1');
      await page.locator('#prev').click();
      assert.equal(await page.locator('#target').inputValue(), '0');
    }
    await page.locator('tbody').getByRole('button', { name: 'Run', exact: true }).click();
    if (hasInputs) {
      assert.match(await page.locator('#target option:checked').textContent(), /Run all/);
      assert.match(await page.locator('#route').innerText(), /Press registered.*Focused/);
    }
    assert.equal(await page.locator('.mark').count(), 2);
    assert.equal(await page.locator('.photo img').count(), 2);
    await page.evaluate(decodeImages);
    if (hasInputs) {
      await page.evaluate(() => {
        globalThis.location.hash = 'export-850-dark';
      });
      const toggle = page.getByRole('button', { name: 'Inspect Include header row', exact: true });
      await toggle.click();
      const row = page.getByRole('img', { name: 'Include header row · Row at rest', exact: true });
      assert.ok(await row.isVisible());
      const bounds = await row.boundingBox();
      assert.ok(bounds.width > 192 && bounds.height >= 16);
      assert.match(
        await row.evaluate((el) => el.style.backgroundImage),
        /native\/export-850-dark\.png/,
      );
      assert.equal(await page.locator('#tiles .crop').count(), 4);
      assert.ok(await page.evaluate(fitsWindow));
      if (process.env.POND_REVIEW_SHOTS) {
        await page.locator('#inputs').screenshot({
          path: resolve(process.env.POND_REVIEW_SHOTS, 'wide-row-' + width + '.png'),
        });
      }
      await page.getByRole('button', { name: 'Inspect CSV', exact: true }).click();
      assert.equal(await page.locator('#rowPreview').isVisible(), false);
      await page.evaluate(showResults);
      await page.getByRole('heading', { name: 'Results', exact: true }).waitFor();
      await page.locator('tbody').getByRole('button', { name: 'Run', exact: true }).click();
    }
    if (process.env.POND_REVIEW_SHOTS)
      await page.screenshot({
        path: resolve(process.env.POND_REVIEW_SHOTS, 'review-' + width + '.png'),
      });
    await page.getByRole('button', { name: '850', exact: true }).click();
    await page.getByRole('button', { name: 'Light', exact: true }).click();
    assert.ok(page.url().endsWith('#results-850-light'));
    await page.locator('#search').fill('schema horizontal');
    assert.equal(await page.locator('nav button').count(), 1);
    assert.equal(await page.locator('.photo img').count(), 1);
    await page.locator('#search').fill('absent screen name');
    assert.equal(await page.locator('#viewer').isVisible(), false);
    assert.equal(await page.locator('#empty h2').textContent(), 'No matching states');
    await page.locator('#search').fill('');
    await page.locator('#scope').selectOption('failed');
    if ((await page.locator('nav button').count()) === 0) {
      assert.equal(await page.locator('#empty h2').textContent(), 'All checks passed');
    }
    await page.locator('#scope').selectOption('all');
    await page.locator('#search').fill('chart');
    await page.locator('#scope').selectOption('paired');
    await page.locator('nav button').first().click();
    await page.keyboard.press('ArrowDown');
    assert.equal(
      await page.locator('.photo img').count(),
      2,
      'Comparison mode should survive desktop-only scenes',
    );
    await page.locator('#mode').getByText('React', { exact: true }).click();
    assert.equal(await page.locator('.photo img').count(), 1);
    await page.locator('#mode').getByText('Compare', { exact: true }).click();
    if (await page.locator('#mode').getByText('Baseline', { exact: true }).count()) {
      await page.locator('#mode').getByText('Baseline', { exact: true }).click();
      assert.ok(
        (await page.locator('.photo img').last().getAttribute('src')).startsWith('baseline/'),
      );
      await page.locator('#mode').getByText('Compare', { exact: true }).click();
    }
    await page.evaluate(showResults);
    await page.getByRole('heading', { name: 'Results', exact: true }).waitFor();
    assert.equal(await page.locator('.photo img').count(), 2);
    assert.ok(await page.evaluate(fitsWindow), 'Unexpected horizontal scrolling');
    await page.evaluate(decodeImages);
    await page.setViewportSize({ width: 320, height: 780 });
    assert.ok(await page.evaluate(fitsWindow), 'Unexpected scrolling at 320');
    assert.deepEqual(errors, []);
    await page.close();
    console.log('Offline gallery passed ' + width + ' ' + colorScheme);
  }
} finally {
  await browser.close();
}
