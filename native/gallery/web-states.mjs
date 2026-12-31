// node native/gallery/web-states.mjs STATES.json DIR
// Draw the states that both apps share in the React app. Each one starts in
// an empty workspace and uses the real editor, engine and controls.
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { stableFrame } from './web-frame.mjs';
import { buildApp, launch, openApp, root } from './web-browser.mjs';

const [list, dir] = process.argv.slice(2).map((path) => resolve(path));
assert(dir, 'Pass the list of states and an output directory');
const states = JSON.parse(await readFile(list, 'utf8')).filter((s) => s.name.startsWith('both_'));

const short =
  'SELECT region, sum(total_revenue) AS revenue\nFROM regional_sales_metrics_2024\nGROUP BY region';
const long = Array.from(
  { length: 60 },
  (_, i) =>
    'SELECT region, product, sum(total_revenue) AS revenue_' +
    i +
    ' FROM regional_sales_metrics_2024 WHERE year = ' +
    (1990 + i) +
    ' GROUP BY region, product;',
).join('\n');
const rowsOf = { none: 0, one: 1, page: 36, pages: 123456 };

function driver(page) {
  const id = (name) => page.getByTestId(name);
  const editor = page.locator(
    '[data-testid="query-editor"][data-active-editor="true"] .monaco-editor',
  );
  const table = id('data-table');
  async function type(sql) {
    await editor.click();
    await page.keyboard.press('ControlOrMeta+a');
    if (sql) {
      await page.keyboard.insertText(sql);
      await page.keyboard.press('ControlOrMeta+Home');
      // The highlight shows that the editor has split the text into statements,
      // which Run needs as well.
      await editor.locator('.monaco-statement-highlight').first().waitFor({ timeout: 30_000 });
      await page.keyboard.press('Escape');
    } else await page.keyboard.press('Delete');
  }
  async function run(sql) {
    await type(sql);
    await id('run-query-button').click();
    await page.getByText('Query ran successfully').waitFor();
  }
  return {
    open: async () => {
      await id('script-explorer-add-script-button').click();
      await editor.waitFor();
    },
    editor: async (s) => type({ empty: '', long }[s.text] ?? short),
    results: async (s) => {
      const fields =
        s.columns === 'one'
          ? 'i AS value'
          : "i AS id, i * 1000003 AS total_revenue, 'North ' || i AS region, i % 7 AS a, i % 11 AS b, i % 13 AS c, i % 17 AS d, DATE '2024-01-01' AS day";
      const rows = rowsOf[s.rows];
      await run('SELECT ' + fields + ' FROM range(' + rows + ') t(i)');
      if (!rows) return;
      await table.waitFor();
      if (s.selection === 'none') return;
      const cells = table.locator('[data-testid^="data-table-cell-container-"]');
      if (s.selection === 'cell') await cells.nth(s.columns === 'one' ? 1 : 2).click();
      else await table.locator('[data-testid^="data-table-header-cell-container-"]').nth(1).click();
    },
    history: async (s) => {
      const drafts = ['SELECT 3 AS region'];
      if (s.versions === 'many') drafts.unshift('SELECT 1', 'SELECT 2 AS country');
      for (const sql of drafts) {
        await run(sql);
        // Versions keep at least one second between each other.
        await page.waitForTimeout(1100);
      }
      await id('version-history-button').click();
      const items = id('version-item');
      await items.first().waitFor();
      const many = drafts.length > 1;
      if (s.compare === 'on' && many) await id('compare-mode-button').click();
      if (many) await items.nth(s.selected === 'older' ? 1 : 0).click();
      if (s.compare === 'on' && many) await items.nth(s.selected === 'older' ? 0 : 1).click();
      // Clicking an item can scroll the list by a varying fraction.
      await items.first().evaluate((item) => {
        for (let e = item; e; e = e.parentElement) e.scrollTop = 0;
      });
      // The editor marks the changes some time after it shows the texts.
      if (many && (s.compare === 'on' || s.selected === 'older')) {
        const diff = page.locator('.monaco-diff-editor');
        await diff.locator('.line-insert').first().waitFor();
        await diff.locator('.char-insert').first().waitFor();
      }
    },
  };
}

// The React app has no layout checker. Find controls that leave the window.
function outside() {
  const { document, innerWidth, innerHeight } = globalThis;
  return [...document.querySelectorAll('button, input, [role=button]')].flatMap((e) => {
    const r = e.getBoundingClientRect();
    if (
      !r.width ||
      !r.height ||
      r.bottom < 0 ||
      r.top > innerHeight ||
      !e.checkVisibility({ opacityProperty: true })
    )
      return [];
    if (r.right <= innerWidth + 1 && r.left >= -1) return [];
    for (let up = e.parentElement; up; up = up.parentElement)
      if (/auto|scroll|hidden/.test(globalThis.getComputedStyle(up).overflowX)) return [];
    const name = e.getAttribute('aria-label') || e.textContent.trim().slice(0, 40);
    return [
      { rule: 'outside_window', detail: name, x: r.x, y: r.y, width: r.width, height: r.height },
    ];
  });
}

process.chdir(root);
await mkdir(dir, { recursive: true });
const assets = await buildApp();
const browser = await launch();
const failures = [];
let captured = 0;
async function worker() {
  while (states.length && !(captured === 0 && failures.length >= 3)) {
    const state = states.shift();
    const { page, context, errors } = await openApp(browser, assets, state);
    try {
      const app = driver(page);
      await app.open();
      await app[state.surface](state);
      // The text cursor blinks and the scroll bars of the editor fade.
      await page.addStyleTag({
        content:
          '.monaco-editor :is(.scrollbar, .cursors-layer, .decorationsOverviewRuler, .scroll-decoration) { visibility: hidden !important }',
      });
      await writeFile(join(dir, state.name + '.png'), await stableFrame(page));
      const findings = await page.evaluate(outside);
      for (const e of errors)
        findings.push({ rule: 'page_error', detail: e.message, x: 0, y: 0, width: 0, height: 0 });
      await writeFile(
        join(dir, state.name + '.json'),
        JSON.stringify({ name: state.name, findings }),
      );
      captured++;
    } catch (error) {
      failures.push(state.name + '  ' + error.message.split('\n').slice(0, 3).join(' '));
    } finally {
      await context.close();
    }
  }
}
try {
  await Promise.all(Array.from({ length: 6 }, worker));
} finally {
  await browser.close();
}
if (failures.length) {
  console.error('React states not captured\n  ' + failures.join('\n  '));
  process.exitCode = 1;
}
