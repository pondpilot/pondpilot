import { createSQLScript } from '@controllers/sql-script';
import {
  getLiveScriptContentSnapshot,
  getOrCreateTabFromScript,
  setActiveTabId,
  updateTabChartConfig,
  updateTabViewMode,
} from '@controllers/tab';
import type { ChartType } from '@models/chart';
import type { SQLScriptId } from '@models/sql-script';
import type { TabId } from '@models/tab';
import { useAppStore } from '@store/app-store';
import { classifySQLStatements, splitSQLByStats, SQLStatement } from '@utils/editor/sql';
import { sanitizeErrorMessage } from '@utils/error-sanitizer';
import { navigateToRoute } from '@utils/route-navigation';

import { scriptTabActions, waitFor } from './script-tab-actions';
import { MAX_PAGE_ROWS, MAX_RESULT_BYTES, serializePage } from './serialization';
import { requestQueryApproval, useWebMCPSession } from './session';
import type { WebMCPTool } from './types';

export async function scriptRevision(content: string): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(content));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function text(input: Record<string, unknown>, key: string, maxLength = 256): string {
  const value = input[key];
  if (typeof value !== 'string' || !value.trim() || value.length > maxLength)
    throw new Error(`Provide a valid ${key} (up to ${maxLength} characters).`);
  return value;
}

function integer(
  input: Record<string, unknown>,
  key: string,
  defaultValue: number,
  max: number,
): number {
  const value = input[key] ?? defaultValue;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > max)
    throw new Error(`${key} must be an integer between 0 and ${max}.`);
  return value;
}

const string = (description: string) => ({ type: 'string', description });
const offsetSchema = {
  type: 'integer',
  minimum: 0,
  description: 'Zero-based offset. Defaults to 0.',
};
const object = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});
const CHART_TYPES: ChartType[] = [
  'bar',
  'line',
  'area',
  'scatter',
  'pie',
  'stacked-bar',
  'horizontal-bar',
];

type Result = {
  tabId: TabId;
  scriptId: SQLScriptId;
  content: string;
  executionToken: string;
  sort: string;
};

export function createWebMCPTools(
  lifetime: AbortSignal,
  assertAvailable: () => void,
): WebMCPTool[] {
  const results = new Map<string, Result>();
  let running = false;
  lifetime.addEventListener('abort', () => results.clear(), { once: true });
  const check = () => {
    lifetime.throwIfAborted();
    assertAvailable();
    if (!useWebMCPSession.getState().enabled) throw new Error('Agent access is disabled.');
  };
  const getScript = (scriptId: SQLScriptId) => {
    const script = useAppStore.getState().sqlScripts.get(scriptId);
    if (!script) throw new Error('Query no longer exists.');
    return { ...script, content: getLiveScriptContentSnapshot(scriptId) ?? script.content };
  };
  const tool = (
    definition: Omit<WebMCPTool, 'execute'>,
    execute: (input: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>,
  ): WebMCPTool => ({
    ...definition,
    execute: async (input, options) => {
      const signal = AbortSignal.any([lifetime, options.signal, AbortSignal.timeout(60_000)]);
      try {
        check();
        signal.throwIfAborted();
        if (!input || typeof input !== 'object' || Array.isArray(input))
          throw new Error('Tool arguments must be an object.');
        const allowedKeys = Object.keys(definition.inputSchema.properties as object);
        if (Object.keys(input).some((key) => !allowedKeys.includes(key)))
          throw new Error('Unknown argument. Check the tool schema.');
        const result = await execute(input, signal);
        signal.throwIfAborted();
        check();
        if (new TextEncoder().encode(JSON.stringify(result)).byteLength > MAX_RESULT_BYTES)
          throw new Error('Response is too large. Request a smaller page or fewer columns.');
        return result;
      } catch (error) {
        // Error messages are data too: redact URLs (including credentials and
        // signed query parameters) before they leave the browser.
        return {
          error: sanitizeErrorMessage(
            error instanceof Error ? error.message : 'Tool failed.',
          ).replace(/https?:\/\/\S+/gi, '[URL]'),
        };
      }
    },
  });
  const resultFor = (input: Record<string, unknown>) => {
    const result = results.get(text(input, 'resultId'));
    if (!result) throw new Error('Result expired. Run the query again.');
    const actions = scriptTabActions.get(result.tabId);
    if (
      !actions ||
      actions.executionToken !== result.executionToken ||
      JSON.stringify(actions.adapter.sort) !== result.sort ||
      getScript(result.scriptId).content !== result.content
    )
      throw new Error('Result is stale. Run the query again.');
    return { result, actions };
  };
  const openResult = async (input: Record<string, unknown>, signal: AbortSignal) => {
    const result = results.get(text(input, 'resultId'));
    if (!result || !useAppStore.getState().tabs.has(result.tabId))
      throw new Error('Result expired. Run the query again.');
    if (getScript(result.scriptId).content !== result.content)
      throw new Error('Result is stale. Run the query again.');
    setActiveTabId(result.tabId);
    navigateToRoute('/');
    await waitFor(() => scriptTabActions.get(result.tabId), signal);
    return resultFor(input);
  };
  return [
    tool(
      {
        name: 'get_workspace',
        description:
          'List available tables and query tabs in the open PondPilot workspace. Returns metadata without rows, SQL content, file paths, or connection credentials.',
        inputSchema: object({
          offset: offsetSchema,
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: 25,
            description: 'Tables per page, defaults to 25.',
          },
        }),
        annotations: { readOnlyHint: true, untrustedContentHint: true },
      },
      async (input) => {
        const offset = integer(input, 'offset', 0, 100_000);
        const limit = integer(input, 'limit', 25, 25);
        if (limit === 0) throw new Error('limit must be at least 1.');
        const state = useAppStore.getState();
        const tables = Array.from(state.databaseMetadata.values()).flatMap((database) =>
          database.schemas.flatMap((schema) =>
            schema.objects.map((table) => ({
              database: database.name,
              schema: schema.name,
              table: table.name,
              type: table.type,
            })),
          ),
        );
        return {
          tables: tables.slice(offset, offset + limit),
          nextOffset: offset + limit < tables.length ? offset + limit : null,
          activeTabId: state.activeTabId,
          queries: Array.from(state.sqlScripts.values())
            .slice(0, 25)
            .map((script) => ({ scriptId: script.id, name: script.name })),
        };
      },
    ),
    tool(
      {
        name: 'describe_table',
        description:
          'Read column names, DuckDB types, and nullability for a table discovered with get_workspace. Returns metadata without sample rows.',
        inputSchema: object(
          {
            database: string('Database name from get_workspace.'),
            schema: string('Schema name from get_workspace.'),
            table: string('Table name from get_workspace.'),
            offset: offsetSchema,
            limit: {
              type: 'integer',
              minimum: 1,
              maximum: 50,
              description: 'Columns per page, defaults to 50.',
            },
          },
          ['database', 'schema', 'table'],
        ),
        annotations: { readOnlyHint: true, untrustedContentHint: true },
      },
      async (input) => {
        const table = useAppStore
          .getState()
          .databaseMetadata.get(text(input, 'database'))
          ?.schemas.find((s) => s.name === text(input, 'schema'))
          ?.objects.find((t) => t.name === text(input, 'table'));
        if (!table) throw new Error('Table is unavailable. Refresh get_workspace.');
        const offset = integer(input, 'offset', 0, 100_000);
        const limit = integer(input, 'limit', 50, 50);
        if (limit === 0) throw new Error('limit must be at least 1.');
        return {
          columns: table.columns
            .slice(offset, offset + limit)
            .map((c) => ({ name: c.name, type: c.databaseType, nullable: c.nullable })),
          nextOffset: offset + limit < table.columns.length ? offset + limit : null,
        };
      },
    ),
    tool(
      {
        name: 'create_query',
        description:
          'Create and open a new SQL query for the user to inspect. Returns scriptId and revision for run_query. Existing scripts are preserved. SQL is not executed.',
        inputSchema: object(
          {
            name: string('Descriptive query name.'),
            sql: string('DuckDB SQL to put in the editor, up to 20000 characters.'),
          },
          ['name', 'sql'],
        ),
      },
      async (input, signal) => {
        const name = text(input, 'name', 100);
        const sql = text(input, 'sql', 20_000);
        const revision = await scriptRevision(sql);
        signal.throwIfAborted();
        check();
        const script = createSQLScript(name, sql);
        const tab = getOrCreateTabFromScript(script, true);
        navigateToRoute('/');
        return { scriptId: script.id, tabId: tab.id, revision, status: 'created' };
      },
    ),
    tool(
      {
        name: 'run_query',
        description:
          'Request user approval, then run one SELECT or WITH query in its PondPilot tab. The approved SQL may access connected or remote data. Returns a resultId after actual data is available; rows require separate sharing consent.',
        inputSchema: object(
          {
            scriptId: string('Query ID returned by create_query.'),
            revision: string('Exact revision returned by create_query.'),
          },
          ['scriptId', 'revision'],
        ),
        annotations: { consequentialHint: true },
      },
      async (input, signal) => {
        if (running) throw new Error('Another agent query is running or awaiting approval.');
        running = true;
        let cancel: (() => Promise<void>) | undefined;
        const abort = () => {
          void cancel?.().catch(() => {});
        };
        signal.addEventListener('abort', abort, { once: true });
        try {
          const scriptId = text(input, 'scriptId') as SQLScriptId;
          const script = getScript(scriptId);
          const revision = text(input, 'revision');
          if ((await scriptRevision(script.content)) !== revision)
            throw new Error('Query changed. Create a new query to get its revision.');
          const statements = classifySQLStatements(await splitSQLByStats(script.content));
          if (
            statements.length !== 1 ||
            ![SQLStatement.SELECT, SQLStatement.WITH].includes(statements[0].type)
          )
            throw new Error(
              'Agent execution supports one SELECT or WITH statement. Run other scripts manually.',
            );
          signal.throwIfAborted();
          check();
          const tab = getOrCreateTabFromScript(script, true);
          navigateToRoute('/');
          await requestQueryApproval(script.content, script.name, signal);
          check();
          if ((await scriptRevision(getScript(scriptId).content)) !== revision)
            throw new Error('Query changed while awaiting approval. Create a new query.');
          const actions = await waitFor(() => scriptTabActions.get(tab.id), signal);
          signal.throwIfAborted();
          check();
          cancel = actions.cancel;
          const oldToken = actions.executionToken;
          const oldSourceVersion = actions.adapter.chartSourceVersion;
          if (getScript(scriptId).content !== script.content)
            throw new Error('Query changed while awaiting approval.');
          if (!(await actions.runQuery(script.content, signal)))
            throw new Error('Query failed. Inspect the error in PondPilot.');
          const executedTab = useAppStore.getState().tabs.get(tab.id);
          const executionId = executedTab?.type === 'script' ? executedTab.executionId : undefined;
          const ready = await waitFor(() => {
            const current = scriptTabActions.get(tab.id);
            if (!current) throw new Error('Query tab was closed.');
            if (current.executionToken !== oldToken && current.executionToken !== executionId)
              throw new Error('Query was rerun while waiting for results. Run the query again.');
            if (current.adapter.dataSourceError.length)
              throw new Error('Query failed while fetching data. Inspect the error in PondPilot.');
            if (
              current.executionToken === oldToken ||
              current.adapter.chartSourceVersion <= oldSourceVersion ||
              current.adapter.isStale ||
              current.adapter.currentSchema.length === 0
            )
              return undefined;
            current.adapter.getDataTableSlice(0, 1);
            if (current.adapter.isFetchingData) return undefined;
            return current;
          }, signal);
          if (getScript(scriptId).content !== script.content)
            throw new Error('Query changed while running. Create a new query.');
          const resultId = crypto.randomUUID();
          for (const [id, result] of results) if (result.tabId === tab.id) results.delete(id);
          if (results.size >= 10) results.delete(results.keys().next().value!);
          results.set(resultId, {
            tabId: tab.id,
            scriptId,
            content: script.content,
            executionToken: ready.executionToken,
            sort: JSON.stringify(ready.adapter.sort),
          });
          return {
            resultId,
            tabId: tab.id,
            status: 'ready',
            columns: ready.adapter.currentSchema.map((c) => ({
              name: c.name,
              type: c.databaseType,
            })),
            availableRows: ready.adapter.rowCountInfo.availableRowCount,
          };
        } finally {
          signal.removeEventListener('abort', abort);
          try {
            if (signal.aborted) await cancel?.();
          } finally {
            running = false;
          }
        }
      },
    ),
    tool(
      {
        name: 'get_result_page',
        description:
          'Read a bounded page of query results after the user enables result sharing. Big integers use strings; other numbers follow PondPilot result types. Large cells are shortened. Page size is at most 100 rows and 16 KiB.',
        inputSchema: object(
          {
            resultId: string('Result ID returned by run_query.'),
            offset: offsetSchema,
            limit: {
              type: 'integer',
              minimum: 1,
              maximum: MAX_PAGE_ROWS,
              description: 'Number of rows, defaults to 25.',
            },
          },
          ['resultId'],
        ),
        annotations: { readOnlyHint: true, untrustedContentHint: true },
      },
      async (input, signal) => {
        const sharing = () => {
          if (!useWebMCPSession.getState().shareRows)
            throw new Error(
              'Result sharing is disabled. Ask the user to enable it in Agent access settings.',
            );
        };
        sharing();
        const offset = integer(input, 'offset', 0, 10_000);
        const limit = integer(input, 'limit', 25, MAX_PAGE_ROWS);
        if (limit === 0) throw new Error('limit must be at least 1.');
        await openResult(input, signal);
        const page = await waitFor(() => {
          check();
          sharing();
          const { actions } = resultFor(input);
          const adapter = actions.adapter;
          if (adapter.dataSourceError.length)
            throw new Error('Result could not be read. Inspect the error in PondPilot.');
          if (adapter.isStale || adapter.currentSchema.length === 0) return undefined;
          const slice = adapter.getDataTableSlice(offset, offset + limit);
          if (
            slice &&
            slice.rowOffset <= offset &&
            slice.data.length > 0 &&
            (slice.rowOffset + slice.data.length >= offset + limit || adapter.dataSourceExhausted)
          )
            return serializePage(
              slice.data.slice(offset - slice.rowOffset, offset - slice.rowOffset + limit),
              adapter.currentSchema,
            );
          if (adapter.dataSourceExhausted && offset >= adapter.rowCountInfo.availableRowCount)
            return serializePage([], adapter.currentSchema);
          return undefined;
        }, signal);
        sharing();
        const { actions } = resultFor(input);
        const nextOffset = offset + page.rows.length;
        return {
          ...page,
          offset,
          nextOffset:
            actions.adapter.dataSourceExhausted &&
            nextOffset >= actions.adapter.rowCountInfo.availableRowCount
              ? null
              : nextOffset,
        };
      },
    ),
    tool(
      {
        name: 'configure_chart',
        description:
          'Show a chart of a current query result in PondPilot. Choose column names from run_query. Updates the visible chart and saved tab settings.',
        inputSchema: object(
          {
            resultId: string('Result ID returned by run_query.'),
            type: { type: 'string', enum: CHART_TYPES, description: 'Chart type.' },
            x: string('X-axis column name.'),
            y: string('Numeric Y-axis column name.'),
            title: string('Optional chart title.'),
          },
          ['resultId', 'type', 'x', 'y'],
        ),
      },
      async (input, signal) => {
        await openResult(input, signal);
        const { result, actions } = await waitFor(() => {
          const current = resultFor(input);
          return current.actions.adapter.currentSchema.length > 0 &&
            !current.actions.adapter.isStale
            ? current
            : undefined;
        }, signal);
        const chartType = text(input, 'type') as ChartType;
        if (!CHART_TYPES.includes(chartType)) throw new Error('Unsupported chart type.');
        const x = text(input, 'x');
        const y = text(input, 'y');
        const schema = actions.adapter.currentSchema;
        if (
          !schema.some((c) => c.name === x) ||
          !schema.some(
            (c) => c.name === y && ['integer', 'bigint', 'float', 'decimal'].includes(c.sqlType),
          )
        )
          throw new Error('Choose an existing X column and a numeric Y column.');
        const title = input.title === undefined ? null : text(input, 'title', 100);
        setActiveTabId(result.tabId);
        navigateToRoute('/');
        updateTabChartConfig(result.tabId, {
          chartType,
          xAxisColumn: x,
          yAxisColumn: y,
          aggregation: 'none',
          title,
        });
        updateTabViewMode(result.tabId, 'chart');
        return { tabId: result.tabId, status: 'configured' };
      },
    ),
  ];
}
