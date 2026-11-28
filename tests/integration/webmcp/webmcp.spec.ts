import { expect, mergeTests, Page } from '@playwright/test';

import { test as fileTest } from '../fixtures/file-picker';
import { test as base } from '../fixtures/page';
import { test as editorTest } from '../fixtures/script-editor';

const test = mergeTests(base, fileTest, editorTest);
// WebMCP's current Document API is newer than the pinned Playwright browser.
test.use({
  channel: process.env.WEBMCP_CHROMIUM_EXECUTABLE ? undefined : 'chrome',
  launchOptions: {
    executablePath: process.env.WEBMCP_CHROMIUM_EXECUTABLE,
    args: ['--enable-blink-features=WebMCP,WebMCPTesting'],
  },
});

type BrowserTools = {
  getTools: () => Promise<{ name: string }[]>;
  executeTool: (
    tool: { name: string },
    input: object,
    options?: { signal: AbortSignal },
  ) => Promise<any>;
};

export async function callTool(page: Page, name: string, input: object = {}): Promise<any> {
  return page.evaluate(
    async ({ toolName, args }) => {
      const context = (document as Document & { modelContext: BrowserTools }).modelContext;
      const tool = (await context.getTools()).find((t) => t.name === toolName);
      if (!tool) throw new Error(`Tool unavailable: ${toolName}`);
      const result = await context.executeTool(tool, args);
      return typeof result === 'string' ? JSON.parse(result) : result;
    },
    { toolName: name, args: input },
  );
}

async function enableAccess(page: Page, shareRows = false) {
  // Navigate through the SPA so session consent and mounted DuckDB state survive.
  await page.evaluate(() =>
    window.dispatchEvent(new CustomEvent('navigate-to-route', { detail: { route: '/settings' } })),
  );
  await page.getByRole('button', { name: 'Agent access', exact: true }).click();
  if (!(await page.getByLabel('Enable agent access for this session', { exact: true }).isChecked()))
    await page.getByText('Enable agent access for this session', { exact: true }).click();
  if (
    shareRows &&
    !(await page
      .getByLabel('Allow sharing query results with the agent', { exact: true })
      .isChecked())
  )
    await page.getByText('Allow sharing query results with the agent', { exact: true }).click();
  await expect(page.getByText('Agent tools are ready.', { exact: true })).toBeVisible();
}

async function approveRun(page: Page, query: { scriptId: string; revision: string }) {
  const running = callTool(page, 'run_query', {
    scriptId: query.scriptId,
    revision: query.revision,
  });
  await page.getByRole('button', { name: 'Approve and run', exact: true }).click();
  return running;
}

test('native tools analyze an imported CSV, share bounded results and render a chart', async ({
  page,
  setupFileSystem,
}) => {
  await setupFileSystem([
    {
      type: 'file',
      name: 'revenue',
      ext: 'csv',
      content: 'month,revenue\nJan,10\nJan,20\nFeb,50\n',
    },
  ]);
  await enableAccess(page);
  const workspace = await callTool(page, 'get_workspace');
  expect(workspace).toHaveProperty('tables');
  const source = workspace.tables.find((table: { table: string }) => table.table === 'revenue');
  expect(source).toBeDefined();
  const description = await callTool(page, 'describe_table', {
    database: source.database,
    schema: source.schema,
    table: source.table,
  });
  expect(description.columns.map((c: { name: string }) => c.name)).toEqual(['month', 'revenue']);
  const columnPage = await callTool(page, 'describe_table', {
    database: source.database,
    schema: source.schema,
    table: source.table,
    limit: 1,
  });
  expect(columnPage.columns.map((c: { name: string }) => c.name)).toEqual(['month']);
  expect(columnPage.nextOffset).toBe(1);
  const query = await callTool(page, 'create_query', {
    name: 'Monthly revenue',
    sql: 'SELECT month, SUM(revenue)::INTEGER AS total FROM revenue GROUP BY month ORDER BY month',
  });
  expect(query.status).toBe('created');
  await expect(page.getByTestId('query-editor')).toBeVisible();
  const result = await approveRun(page, query);
  expect(result.status, JSON.stringify(result)).toBe('ready');
  const denied = await callTool(page, 'get_result_page', { resultId: result.resultId });
  expect(denied.error).toContain('sharing is disabled');
  await enableAccess(page, true);
  const data = await callTool(page, 'get_result_page', { resultId: result.resultId, limit: 1 });
  expect(data.rows).toEqual([['Feb', 50]]);
  expect(data.nextOffset).toBe(1);
  const next = await callTool(page, 'get_result_page', {
    resultId: result.resultId,
    offset: 1,
    limit: 1,
  });
  expect(next.rows).toEqual([['Jan', 30]]);
  expect(next.nextOffset).toBeNull();
  expect(
    (
      await callTool(page, 'configure_chart', {
        resultId: result.resultId,
        type: 'bar',
        x: 'month',
        y: 'total',
        title: 'Monthly revenue',
      })
    ).status,
  ).toBe('configured');
  await expect(page.locator('.recharts-surface').first()).toBeVisible();
});

test('declines execution, rejects stale approvals and results, and revokes tools', async ({
  page,
  fillScript,
}) => {
  await enableAccess(page, true);
  const query = await callTool(page, 'create_query', { name: 'Draft', sql: 'SELECT 42 AS answer' });
  const declined = callTool(page, 'run_query', query);
  // Only documented arguments are accepted by the execution handler.
  expect((await declined).error).toContain('Unknown argument');
  const pending = callTool(page, 'run_query', {
    scriptId: query.scriptId,
    revision: query.revision,
  });
  await page.getByRole('button', { name: 'Decline', exact: true }).click();
  expect((await pending).error).toContain('declined');
  const result = await approveRun(page, query);
  expect(result.status, JSON.stringify(result)).toBe('ready');
  expect((await callTool(page, 'get_result_page', { resultId: result.resultId })).rows).toEqual([
    [42],
  ]);
  await fillScript('SELECT 99 AS answer');
  expect(
    (await callTool(page, 'run_query', { scriptId: query.scriptId, revision: query.revision }))
      .error,
  ).toContain('changed');
  expect((await callTool(page, 'get_result_page', { resultId: result.resultId })).error).toContain(
    'stale',
  );
  await enableAccess(page);
  await page.getByText('Enable agent access for this session', { exact: true }).click();
  await expect
    .poll(() =>
      page.evaluate(
        async () =>
          (await (document as Document & { modelContext: BrowserTools }).modelContext.getTools())
            .length,
      ),
    )
    .toBe(0);
});

test('reports runtime errors and serializes large integers and empty results', async ({ page }) => {
  await enableAccess(page, true);
  const bad = await callTool(page, 'create_query', {
    name: 'Runtime error',
    sql: "SELECT CAST('invalid' AS INTEGER) AS value",
  });
  expect((await approveRun(page, bad)).error).toBeDefined();
  const query = await callTool(page, 'create_query', {
    name: 'Big integer',
    sql: 'SELECT 9223372036854775807::BIGINT AS value, NULL AS missing',
  });
  const result = await approveRun(page, query);
  expect(result.status, JSON.stringify(result)).toBe('ready');
  expect((await callTool(page, 'get_result_page', { resultId: result.resultId })).rows).toEqual([
    ['9223372036854775807', null],
  ]);
  const empty = await callTool(page, 'create_query', {
    name: 'Empty result',
    sql: 'SELECT 1 AS value WHERE false',
  });
  const emptyResult = await approveRun(page, empty);
  expect(emptyResult.status, JSON.stringify(emptyResult)).toBe('ready');
  expect(
    (await callTool(page, 'get_result_page', { resultId: emptyResult.resultId })).rows,
  ).toEqual([]);
});

test('cancels approval and an executing query without wedging the tab', async ({
  page,
  fillScript,
  runScript,
}) => {
  await enableAccess(page, true);
  const query = await callTool(page, 'create_query', {
    name: 'Cancellation',
    sql: 'SELECT SUM(sin(i)) AS value FROM range(1000000000) AS t(i)',
  });
  const start = async () =>
    page.evaluate(
      async ({ scriptId, revision }) => {
        const context = (document as Document & { modelContext: BrowserTools }).modelContext;
        const tool = (await context.getTools()).find((item) => item.name === 'run_query')!;
        const controller = new AbortController();
        const testWindow = window as unknown as {
          cancelTool: () => void;
          pendingTool: Promise<unknown>;
        };
        testWindow.cancelTool = () => controller.abort();
        testWindow.pendingTool = context
          .executeTool(tool, { scriptId, revision }, { signal: controller.signal })
          .catch(() => 'cancelled');
      },
      { scriptId: query.scriptId, revision: query.revision },
    );
  const cancel = () =>
    page.evaluate(() => (window as unknown as { cancelTool: () => void }).cancelTool());
  await start();
  await expect(page.getByRole('button', { name: 'Approve and run', exact: true })).toBeVisible();
  await cancel();
  await expect(page.getByRole('button', { name: 'Approve and run', exact: true })).toBeHidden();
  await page.evaluate(() => (window as unknown as { pendingTool: Promise<unknown> }).pendingTool);
  await start();
  await page.getByRole('button', { name: 'Approve and run', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Approve and run', exact: true })).toBeHidden();
  await cancel();
  await page.evaluate(() => (window as unknown as { pendingTool: Promise<unknown> }).pendingTool);
  await fillScript('SELECT 123 AS after_cancel');
  await runScript();
  await expect(page.getByTestId('data-table').getByText('123', { exact: true })).toBeVisible();
});

test('bounds pages, rejects multiple statements, and resets consent on reload', async ({
  page,
  reloadPage,
}) => {
  await enableAccess(page, true);
  const multi = await callTool(page, 'create_query', {
    name: 'Multiple statements',
    sql: 'SELECT 1; SELECT 2;',
  });
  expect(
    (await callTool(page, 'run_query', { scriptId: multi.scriptId, revision: multi.revision }))
      .error,
  ).toContain('one SELECT or WITH');
  const query = await callTool(page, 'create_query', {
    name: 'Bounded result',
    sql: "SELECT i::INTEGER AS id, repeat('🦆', 3000) AS payload FROM range(200) t(i)",
  });
  const result = await approveRun(page, query);
  expect(result.status, JSON.stringify(result)).toBe('ready');
  const data = await callTool(page, 'get_result_page', { resultId: result.resultId, limit: 100 });
  expect(new TextEncoder().encode(JSON.stringify(data)).byteLength).toBeLessThanOrEqual(16384);
  expect(data.rows.length).toBeGreaterThan(0);
  expect(data.rows.length).toBeLessThan(100);
  expect(data.nextOffset).toBe(data.rows.length);
  await reloadPage();
  expect(
    await page.evaluate(
      async () =>
        (await (document as Document & { modelContext: BrowserTools }).modelContext.getTools())
          .length,
    ),
  ).toBe(0);
  await page.evaluate(() =>
    window.dispatchEvent(new CustomEvent('navigate-to-route', { detail: { route: '/settings' } })),
  );
  await expect(
    page.getByLabel('Enable agent access for this session', { exact: true }),
  ).not.toBeChecked();
});

test('revokes agent tools when another browser tab takes over the workspace', async ({
  page,
  context,
}) => {
  await enableAccess(page, true);
  const other = await context.newPage();
  try {
    await other.goto('/');
    await expect(other.getByTestId('multiple-tabs-blocked')).toBeVisible();
    await other.getByTestId('take-over-button').click();
    await expect(page.getByTestId('multiple-tabs-blocked')).toBeVisible();
    await expect
      .poll(() =>
        page.evaluate(
          async () =>
            (await (document as Document & { modelContext: BrowserTools }).modelContext.getTools())
              .length,
        ),
      )
      .toBe(0);
    await page.getByTestId('take-over-button').click();
    await expect(page.getByTestId('multiple-tabs-blocked')).toBeHidden();
    await enableAccess(page);
    await expect(
      page.getByLabel('Allow sharing query results with the agent', { exact: true }),
    ).not.toBeChecked();
  } finally {
    await other.close();
  }
});

test('executes the approved SQL unchanged when format on run is enabled', async ({ page }) => {
  await page.evaluate(() => {
    localStorage.setItem('pondpilot-editor-preferences', JSON.stringify({ formatOnRun: true }));
    window.dispatchEvent(new CustomEvent('pondpilot-editor-preferences-change'));
  });
  await enableAccess(page, true);
  const sql = 'select 42 as answer';
  const query = await callTool(page, 'create_query', { name: 'Exact approved SQL', sql });
  const result = await approveRun(page, query);
  expect(result.status, JSON.stringify(result)).toBe('ready');
  expect((await callTool(page, 'get_result_page', { resultId: result.resultId })).rows).toEqual([
    [42],
  ]);
  // A second invocation with the original revision still reaches approval,
  // demonstrating the first execution did not rewrite the script.
  const pending = callTool(page, 'run_query', {
    scriptId: query.scriptId,
    revision: query.revision,
  });
  await expect(page.getByRole('dialog').locator('pre')).toHaveText(sql);
  await page.getByRole('button', { name: 'Decline', exact: true }).click();
  expect((await pending).error).toContain('declined');
});
