import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { expect } from '@playwright/test';

const sales = 'regional_sales_metrics_2024';
const salesSQL = 'SELECT * FROM ' + sales;
const schemaSQL = [
  'CREATE TABLE customers (id INTEGER PRIMARY KEY, name VARCHAR);',
  'CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER REFERENCES customers(id));',
].join('\n');
const salesCSV = await readFile(
  new URL('../../docs/sample-data/' + sales + '.csv', import.meta.url),
  'utf8',
);
const target = (locator, role, label) => ({ locator, role, label });
const charts = {
  bar: ['Bar', '.recharts-bar-rectangles .recharts-rectangle'],
  line: ['Line', '.recharts-line-curve'],
  area: ['Area', '.recharts-area-area'],
  scatter: ['Scatter', '.recharts-scatter-symbol .recharts-symbols'],
  pie: ['Pie', '.recharts-pie-sector .recharts-sector'],
  stacked: ['Stacked Bar', '.recharts-bar-rectangles .recharts-rectangle'],
  horizontal: ['Horizontal Bar', '.recharts-bar-rectangles .recharts-rectangle'],
};
const exportOptions = {
  csv: 'export-csv-delimiter',
  tsv: 'export-include-header',
  xlsx: 'export-xlsx-sheet-name',
  sql: 'export-sql-table-name',
  xml: 'export-xml-root',
  parquet: 'export-parquet-compression',
};

// Playwright cannot drive the native file dialog. As in tests/integration/fixtures/file-picker.ts,
// supply real file handles backed by this context's private origin storage. Import, SQL, charts
// and exports then run through the production components and DuckDB WASM.
async function prepareFile(page, name, text) {
  await page.evaluate(
    async (file) => {
      const directory = await navigator.storage.getDirectory();
      const handle = await directory.getFileHandle(file.name, { create: true });
      const writer = await handle.createWritable();
      await writer.write(file.text);
      await writer.close();
      Object.defineProperty(globalThis, 'showOpenFilePicker', {
        configurable: true,
        value: async () => [handle],
      });
    },
    { name, text },
  );
}

export function workflow(page) {
  const id = (name) => page.getByTestId(name);
  const text = (name) => page.getByText(name, { exact: true });
  const button = (name) => page.getByRole('button', { name, exact: true });
  const heading = (name) => page.getByRole('heading', { name, exact: true });
  const start = (name) => id('start-guide-action-' + name);
  const dialog = page.getByRole('dialog');
  const close = target(dialog.getByRole('button', { name: '', exact: true }), 'button', 'Close');
  const monaco = page.locator(
    '[data-testid="query-editor"][data-active-editor="true"] .monaco-editor',
  );
  const contents = monaco.locator('.view-lines');
  const editor = {
    editor: target(monaco, 'textbox', 'Editor content'),
    run: target(id('run-query-button')),
  };
  const grid = target(id('data-table'), 'grid', 'Query results');
  const viewMode = (name) =>
    page
      .getByRole('radiogroup', { name: 'Data view mode' })
      .locator('label')
      .filter({ hasText: name });
  const comparison = target(id('tabs-list').getByText('Comparison', { exact: true }), 'tab');
  const comparisonTable = page.getByRole('table');
  const comparisonRows = comparisonTable.locator('tbody tr');
  const remoteURL = id('remote-database-url-input');
  const remoteName = id('remote-database-name-input');
  const remoteTest = id('test-remote-database-connection-button');
  const clipboardName = id('clipboard-dataset-name');
  const search = id('spotlight-search');
  const source = id('data-explorer-fs').getByRole('treeitem');
  const script = id('script-explorer').getByRole('treeitem');
  const fileSearch = id('data-explorer-filters').getByPlaceholder('Search...');
  const menuItem = (name) => page.getByRole('menuitem', { name, exact: true });
  const scrollTo = (title) =>
    heading(title).evaluate((element) => element.scrollIntoView({ block: 'start' }));
  const region = (row) => id('data-table-cell-value-1_region-' + row);
  const rowNumber = id('data-table-cell-container-__index__-0');
  const axis = (name) => page.getByPlaceholder(name + '-Axis');
  const confirm = (title, action) => ({
    targets: {
      title: target(dialog.getByRole('heading', { name: title, exact: true }).last()),
      cancel: target(button('Cancel')),
      confirm: target(button(action)),
    },
  });

  async function addFile(name, body) {
    await prepareFile(page, name + '.csv', body);
    await start('add-file').click();
    await id('data-explorer-fs').getByText(name, { exact: true }).waitFor();
  }

  async function type(sql) {
    await monaco.click();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.insertText(sql);
    await expect(contents).toHaveText(sql, { useInnerText: true });
    // The editor's folding provider and Run share one FlowScope split queue. On a new
    // document the statement highlight proves that the first split has completed.
    await monaco.locator('.monaco-statement-highlight').first().waitFor();
    await page.keyboard.press('Escape');
  }

  const dataHeading = text('Data Explorer');
  const queryHeading = text('Queries');
  const divider = button('Resize handle - use arrow keys to adjust');

  const actions = {
    start: () => id('start-guide').waitFor(),
    'collapse-sidebar': () => id('collapse-sidebar-button').click(),
    'collapse-explorer': () => dataHeading.click(),
    'collapse-queries': () => queryHeading.click(),
    'resize-explorer': async () => {
      // The first drag switches React from an auto flex basis to a saved
      // height. Measure travel between fixed heights as the headers are
      // included in the auto basis but subtracted from the drag origin.
      async function drag(delta) {
        const before = await divider.boundingBox();
        const x = before.x + before.width / 2;
        const y = before.y + before.height / 2;
        await page.mouse.move(x, y);
        await page.mouse.down();
        await expect(page.locator('body')).toHaveCSS('cursor', 'ns-resize');
        await page.mouse.move(x, y + delta, { steps: 4 });
        await page.mouse.up();
        return before.y;
      }
      await drag(-10);
      await expect
        .poll(() =>
          page.evaluate(() => Number(localStorage.getItem('accordion-data-explorer-height'))),
        )
        .toBeGreaterThan(0);
      const origin = await drag(40);
      await expect.poll(async () => (await divider.boundingBox()).y - origin).toBeCloseTo(40, 0);
    },
    'first-run': () => id('onboarding-modal').waitFor(),
    'import-sales': () => addFile(sales, salesCSV),
    'new-query': () => id('script-explorer-add-script-button').click(),
    'type-sql': () => type(salesSQL),
    'type-missing-table': () => type('SELECT * FROM missing_sales'),
    'type-prefix': () => type('SELECT * FROM regional_sa'),
    'request-suggestions': () => page.keyboard.press('Control+Space'),
    'type-two-statements': () => type(salesSQL + ';\nSELECT 99 AS ignored'),
    'run-first-line': async () => {
      // The second statement deliberately returns a different shape from the selected SQL.
      await page.keyboard.press('ControlOrMeta+Home');
      await page.keyboard.press('Shift+End');
      await monaco.locator('.selected-text').first().waitFor();
      await page.keyboard.press('ControlOrMeta+Shift+Enter');
    },
    'type-filter': () => type(salesSQL + " WHERE region = 'North'"),
    'type-ddl': () => type(schemaSQL),
    run: () => editor.run.locator.click(),
    'open-spotlight': () => id('spotlight-trigger-input').click(),
    'search-format': () => search.fill('format'),
    'search-help': () => search.fill('?'),
    'open-settings': () => id('settings-button').click(),
    'editor-settings': () => scrollTo('SQL Editor Font'),
    'storage-settings': () => scrollTo('Saved Data'),
    'clear-app-data': () => button('Clear all').click(),
    'open-add-data': () => id('navbar-add-datasource-button').click(),
    'clipboard-sales': () =>
      page.evaluate((csv) => {
        Object.defineProperty(navigator.clipboard, 'readText', { value: async () => csv });
      }, salesCSV),
    'preview-csv': async () => {
      await id('check-clipboard-button').click();
      await id('paste-as-csv').click();
      await clipboardName.fill(sales);
    },
    'open-remote': () => start('add-remote-database').click(),
    'configure-remote': async () => {
      await remoteURL.fill('https://example.invalid/sales.duckdb');
      await remoteName.fill('sales');
      await remoteTest.scrollIntoViewIfNeeded();
    },
    'import-script': async () => {
      await prepareFile(page, 'sales.sql', salesSQL);
      await start('import-script').click();
      await expect(script).toHaveText('sales.sql');
    },
    'script-menu': () => script.click({ button: 'right' }),
    'search-sales': async () => {
      // The system database stays visible for all queries. Filter against a second file.
      await addFile('inventory', 'id,on_hand\n1,10\n');
      await expect(source).toHaveCount(2);
      await button('Toggle search').click();
      await fileSearch.fill('sales');
      await expect(source).toHaveCount(1);
      await expect(source).toContainText(sales);
    },
    'file-types': () => id('file-type-filter').click(),
    'source-menu': () => source.click({ button: 'right' }),
    'sort-region': async () => {
      await expect(region(1)).toHaveText('West');
      await id('data-table-header-cell-sort-region').click();
      await expect(region(1)).toHaveText('North');
    },
    'select-row': () => rowNumber.click(),
    'open-history': async () => {
      await grid.locator.waitFor();
      await id('version-history-button').click();
      await expect(id('version-item')).toContainText('Run');
    },
    'clear-history': () => id('clear-history-button').click(),
    'advanced-export': async () => {
      await grid.locator.waitFor();
      await id('export-table-button').click();
      await id('export-table-advanced-menu-item').click();
      await id('export-options-modal').waitFor();
    },
    'show-chart': async () => {
      await grid.locator.waitFor();
      await viewMode('Chart').click();
      await heading('Configure your chart').waitFor();
    },
    'choose-axes': async () => {
      for (const [key, name] of [
        ['X', 'region'],
        ['Y', 'total_revenue'],
      ]) {
        await axis(key).click();
        await page.getByRole('option', { name, exact: true }).click();
        await expect(axis(key)).toHaveValue(name);
      }
    },
    'show-schema': async () => {
      await text('Query ran successfully').waitFor();
      await id('data-explorer-system-tree-node-pondpilot-system-db-container').click({
        button: 'right',
      });
      await text('Show Schema').click();
      await id('schema-browser-canvas').waitFor();
    },
    'new-comparison': () => start('create-new-comparison').click(),
    'comparison-files': async () => {
      // The results include the wall-clock date and elapsed time. Keep this clock scoped
      // to comparisons because Monaco needs the browser's native Performance timeline.
      await page.clock.setFixedTime(new Date('2026-01-14T12:00:00Z'));
      await addFile('january', 'id,region,revenue\n1,North,10\n2,West,12\n3,South,20\n');
      await addFile('february', 'id,region,revenue\n1,North,12\n2,West,12\n4,East,24\n');
    },
    'choose-sources': async () => {
      for (const name of ['january', 'february']) {
        await button('Not selected').first().click();
        await id('spotlight-menu').getByRole('button', { name, exact: true }).click();
        await button('pondpilot.main.' + name).waitFor();
      }
    },
    'run-comparison': () => button('Run Comparison').click(),
    'confirm-comparison': () =>
      dialog.getByRole('button', { name: 'Run comparison', exact: true }).click(),
    'show-table': async () => {
      await text('Showing 3 of 3 rows').waitFor();
      await text('Comparison Results').evaluate((element) =>
        element.scrollIntoView({ block: 'start' }),
      );
      await expect(comparisonRows).toHaveCount(3);
    },
    'filter-id': async () => {
      const header = comparisonTable.getByRole('columnheader').filter({ hasText: /^id/i });
      await header.locator('button[aria-pressed]').click();
      await page.getByPlaceholder('Contains…').fill('1');
      await text('Showing 1 of 3 rows').waitFor();
      await page.keyboard.press('Escape');
      await expect(comparisonRows).toHaveCount(1);
      await comparisonRows.getByRole('cell').last().scrollIntoViewIfNeeded();
    },
  };
  for (const format of [...Object.keys(exportOptions), 'md']) {
    actions['export-' + format] = () => id('export-format-' + format).click();
  }
  for (const [kind, [name, shape]] of Object.entries(charts)) {
    actions['chart-' + kind] = async () => {
      const secondary = kind === 'stacked' || kind === 'horizontal';
      const tool = button(secondary ? 'More chart types' : name);
      await tool.click();
      if (secondary) await menuItem(name).click();
      await expect(tool).toHaveAttribute('data-variant', 'secondary');
      await page
        .locator('svg.recharts-surface ' + shape)
        .first()
        .waitFor();
      // The compact toolbar scrolls horizontally while choosing Y. Bring the selected
      // chart type back into view to make the active action visible in each capture.
      await tool.scrollIntoViewIfNeeded();
    };
  }

  async function readGrid() {
    await region(0).waitFor();
    const summary = await page.getByText(/^\d+ columns, \d+ rows$/).innerText();
    const [, columns, rows] = summary.match(/^(\d+) columns, (\d+) rows$/);
    const firstRegion = await region(0).innerText();
    return { rows: Number(rows), columns: Number(columns), firstRegion };
  }

  async function read(scene) {
    if (scene === 'export' || scene.startsWith('export-')) {
      const key = scene === 'export' ? 'csv' : scene.slice(7);
      const options = key === 'md' ? text('Align columns') : id(exportOptions[key]);
      await options.waitFor();
      const filename = id('export-filename');
      await expect(filename).toHaveValue('query.' + key);
      // The dialog scrolls to its footer on format change in short windows.
      await id('export-options-modal').evaluate((element) =>
        element.scrollIntoView({ block: 'start' }),
      );
      const format = (await filename.inputValue()).split('.').at(-1).toUpperCase();
      return { targets: { title: target(heading('Export Data')), close }, evidence: { format } };
    }
    if (scene.startsWith('chart-')) {
      const [name] = charts[scene.slice(6)];
      return {
        targets: {
          plot: target(page.locator('svg.recharts-surface[role=application]'), 'img', name),
          export: target(id('export-chart-button')),
        },
        evidence: { x: await axis('X').inputValue(), y: await axis('Y').inputValue() },
      };
    }
    switch (scene) {
      case 'start': {
        const targets = {};
        for (const [key, action, title] of [
          ['new-script', 'create-new-script', 'New Query'],
          ['add-data', 'add-file', 'Add File'],
          ['add-folder', 'add-folder', 'Add Folder'],
          ['import-script', 'import-script', 'Import Queries'],
          ['comparison', 'create-new-comparison', 'New Comparison'],
        ]) {
          const item = start(action);
          await expect(item).toContainText(title);
          targets[key] = target(item, 'button', title);
        }
        return { targets };
      }
      case 'explorer-rail':
        await expect(dataHeading).toBeHidden();
        return {
          targets: {
            expand: target(id('expand-sidebar-button'), 'button', 'Expand sidebar'),
            create: target(id('collapsed-new-query-button'), 'button', 'New query'),
          },
        };
      case 'explorer-collapsed':
      case 'queries-collapsed':
      case 'explorer-both-collapsed':
      case 'explorer-resized': {
        const visible = await divider.isVisible();
        const layout = await page.evaluate(() => {
          const saved = JSON.parse(localStorage.getItem('accordion-navbar-sections'));
          return {
            dataOpen: saved.dataExplorer,
            queriesOpen: saved.queries,
            resized: Number(localStorage.getItem('accordion-data-explorer-height')) > 0,
          };
        });
        assert.equal(visible, layout.dataOpen && layout.queriesOpen);
        return {
          targets: { data: target(dataHeading, 'button'), queries: target(queryHeading, 'button') },
          evidence: {
            dataOpen: layout.dataOpen,
            queriesOpen: layout.queriesOpen,
            resized: visible && layout.resized,
          },
        };
      }
      case 'onboarding':
        return { targets: { title: target(heading('Welcome to PondPilot')), close } };
      case 'editor':
        await expect(editor.run.locator).toBeEnabled();
        return {
          targets: editor,
          evidence: { sql: (await contents.innerText()).replaceAll('\u00a0', ' ') },
        };
      case 'autocomplete': {
        const options = page.getByRole('listbox', { name: 'Suggest' });
        const item = options.getByRole('option', { name: 'main.' + sales, exact: true });
        const suggestion = (await item.getAttribute('aria-label')).split('.').at(-1);
        return {
          targets: { editor: editor.editor, suggestion: target(item) },
          evidence: { suggestion },
        };
      }
      case 'results':
        return {
          targets: {
            ...editor,
            grid,
            export: target(id('export-table-button')),
            chart: target(viewMode('Chart')),
          },
          evidence: await readGrid(),
        };
      case 'run-selection':
      case 'grid-filter':
        return { targets: { ...editor, grid }, evidence: await readGrid() };
      case 'grid-sort':
        return {
          targets: {
            grid,
            region: target(id('data-table-header-cell-container-1_region'), 'columnheader'),
          },
          evidence: { ...(await readGrid()), secondRegion: await region(1).innerText() },
        };
      case 'grid-selection': {
        const row = rowNumber.locator('..');
        await expect(row).toHaveClass(/\boutline-solid\b/);
        return {
          targets: { grid, row: target(row, 'row', '1') },
          evidence: { row: Number(await rowNumber.innerText()) },
        };
      }
      case 'version-history':
        return {
          targets: {
            title: target(text('Version History')),
            close: target(id('version-history-close-button'), 'button', 'Close'),
          },
          evidence: { versions: await id('version-item').count() },
        };
      case 'clear-history':
        return confirm('Clear Version History', 'Clear All');
      case 'query-error': {
        const error = page.getByRole('alert').filter({ hasText: 'Error executing SQL statement' });
        const detail = await error.innerText();
        const [, missingTable] = detail.match(/Table with name (\w+) does not exist/);
        return {
          targets: { ...editor, error: target(error, 'alert', 'Error executing SQL statement') },
          evidence: { missingTable },
        };
      }
      case 'spotlight':
        await expect(search).toBeFocused();
        return { targets: { search: target(search) } };
      case 'spotlight-query':
        return {
          targets: { search: target(search), format: target(id('spotlight-action-format-sql')) },
          evidence: { query: await search.inputValue() },
        };
      case 'spotlight-help':
        return {
          targets: {
            search: target(search),
            scripts: target(id('spotlight-action-search-scripts')),
            files: target(id('spotlight-action-search-data-sources')),
          },
          evidence: { query: await search.inputValue() },
        };
      case 'settings': {
        await id('settings-page').waitFor();
        const exit = id('settings-page-close-button');
        return {
          targets: {
            title: target(heading('Appearance')),
            close: (await exit.isVisible())
              ? target(exit, 'button', 'Close')
              : target(button('HOME')),
          },
        };
      }
      case 'add-data':
        return { targets: { title: target(heading('Add Data Source')), close } };
      case 'remote-source':
        await expect(remoteTest).toBeEnabled();
        return {
          targets: {
            url: target(remoteURL, 'textbox', 'Database URL'),
            name: target(remoteName, 'textbox', 'Database Name'),
            test: target(remoteTest),
          },
          evidence: {
            url: await remoteURL.inputValue(),
            name: await remoteName.inputValue(),
            readOnly: await page.getByRole('checkbox', { name: /^Read-only access/ }).isChecked(),
          },
        };
      case 'clipboard-preview': {
        const preview = id('clipboard-preview');
        await expect(preview).toHaveValue(salesCSV.slice(0, 200) + '...');
        await expect(id('clipboard-import-button')).toBeEnabled();
        return {
          targets: {
            preview: target(preview),
            name: target(clipboardName),
            confirm: target(id('clipboard-import-button')),
          },
          evidence: {
            name: await clipboardName.inputValue(),
            headers: await id('clipboard-has-headers').isChecked(),
          },
        };
      }
      case 'settings-editor':
        return {
          targets: {
            title: target(heading('SQL Editor Font')),
            formatting: target(heading('SQL Formatting')),
          },
        };
      case 'settings-storage':
        return {
          targets: {
            title: target(heading('Saved Data')),
            export: target(button('Export All')),
            clear: target(button('Clear all')),
          },
        };
      case 'clear-data':
        return confirm('Clear all app data', 'Clear all data');
      case 'sql-import':
        return { targets: { query: target(script) }, evidence: { file: await script.innerText() } };
      case 'script-menu':
        return {
          targets: {
            share: target(menuItem('Share script')),
            export: target(menuItem('Export script')),
            rename: target(menuItem('Rename')),
            delete: target(menuItem('Delete')),
          },
        };
      case 'explorer-search':
        return {
          targets: { search: target(fileSearch), source: target(source) },
          evidence: { query: await fileSearch.inputValue() },
        };
      case 'explorer-filter':
        return {
          targets: { all: target(menuItem('All file types')), csv: target(menuItem('CSV')) },
        };
      case 'source-menu':
        return {
          targets: {
            'new-script': target(menuItem('Create a Query')),
            schema: target(menuItem('Show Schema')),
            convert: target(menuItem('Convert To')),
            rename: target(menuItem('Rename')),
            delete: target(menuItem('Delete')),
          },
        };
      case 'chart':
        return {
          targets: {
            title: target(heading('Configure your chart')),
            close: target(viewMode('Table')),
          },
        };
      case 'schema': {
        const nodes = page.locator('.react-flow__node');
        await expect(nodes).toHaveCount(2);
        await expect(nodes.filter({ hasText: 'orders' })).toContainText('customer_id');
        await expect(nodes.filter({ hasText: 'customers' })).toContainText('name');
        await expect(page.locator('.react-flow__edge')).toHaveCount(1);
        return {
          targets: { title: target(heading('Schema: pondpilot.main')) },
          evidence: { tables: await nodes.count() },
        };
      }
      case 'comparison': {
        const run = button('Run Comparison');
        await run.waitFor();
        return { targets: { title: comparison }, evidence: { ready: await run.isEnabled() } };
      }
      case 'comparison-confirm':
        return confirm('Run comparison without filters?', 'Run comparison');
      case 'comparison-table':
      case 'comparison-details': {
        const targets = {
          title: target(text('Comparison Results'), 'heading'),
          grid: target(comparisonTable, 'grid', 'Comparison results'),
        };
        const rows = await comparisonRows.count();
        if (scene === 'comparison-table') {
          targets.columns = target(button('Select Columns'));
          return { targets, evidence: { rows } };
        }
        targets.reset = target(button('Reset Filters'));
        const cells = await comparisonRows.getByRole('cell').allInnerTexts();
        assert.equal(cells[1].toLowerCase(), 'modified');
        assert.equal(cells[2], '1');
        return { targets, evidence: { rows, before: cells.at(-2), after: cells.at(-1) } };
      }
      case 'comparison-results': {
        const evidence = {};
        for (const status of ['Added', 'Removed', 'Modified']) {
          const item = await page
            .locator('label')
            .filter({ hasText: status + ' (' })
            .innerText();
          evidence[status.toLowerCase()] = Number(item.match(/\((\d+)\)/)[1]);
        }
        return {
          targets: { title: comparison, export: target(button('Export Report')) },
          evidence,
        };
      }
      default:
        assert.fail('Unknown scene ' + scene);
    }
  }
  return { actions, read };
}
