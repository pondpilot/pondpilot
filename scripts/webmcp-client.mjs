/* global document, window */
/** Bridge one explicitly selected local browser page's native WebMCP tools to MCP stdio. */
import { parseArgs } from 'node:util';

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { chromium } from '@playwright/test';

const { values } = parseArgs({ options: { cdp: { type: 'string' }, url: { type: 'string' } } });
if (!values.cdp || !values.url)
  throw new Error(
    'Usage: node scripts/webmcp-client.mjs --cdp http://127.0.0.1:9223 --url http://localhost:5273/',
  );
const target = new URL(values.url);
const cdp = new URL(values.cdp);
if (
  ![target, cdp].every(
    (url) => ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) && url.protocol === 'http:',
  )
)
  throw new Error('The development bridge requires explicit local HTTP URLs.');
const browser = await chromium.connectOverCDP(cdp.href);
const pages = browser
  .contexts()
  .flatMap((context) => context.pages())
  .filter((page) => {
    const url = new URL(page.url());
    return url.origin === target.origin && url.pathname === target.pathname;
  });
if (pages.length !== 1)
  throw new Error(
    `Expected exactly one page matching ${target.origin}${target.pathname}; found ${pages.length}.`,
  );
const [page] = pages;
const server = new Server(
  { name: 'pondpilot-webmcp', version: '1.0.0' },
  { capabilities: { tools: { listChanged: true } } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: await page.evaluate(async () => {
    if (!document.modelContext)
      throw new Error('Native WebMCP is unavailable. Enable the WebMCP testing flag.');
    return (await document.modelContext.getTools()).map(
      ({ name, description, inputSchema, annotations }) => ({
        name,
        description,
        inputSchema,
        annotations: {
          readOnlyHint: !!annotations?.readOnlyHint,
          destructiveHint: !!annotations?.consequentialHint,
        },
      }),
    );
  }),
}));

server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
  const callId = crypto.randomUUID();
  const abort = () => {
    void page
      .evaluate((id) => window.__pondpilotMcpCalls?.get(id)?.abort(), callId)
      .catch(() => {});
  };
  extra.signal.addEventListener('abort', abort, { once: true });
  try {
    const result = await page.evaluate(
      async ({ name, input, id }) => {
        const context = document.modelContext;
        if (!context) throw new Error('Native WebMCP is unavailable.');
        const tool = (await context.getTools()).find((item) => item.name === name);
        if (!tool) throw new Error('Tool unavailable. Enable agent access in PondPilot settings.');
        const controller = new AbortController();
        window.__pondpilotMcpCalls ??= new Map();
        window.__pondpilotMcpCalls.set(id, controller);
        try {
          return await context.executeTool(tool, input, { signal: controller.signal });
        } finally {
          window.__pondpilotMcpCalls.delete(id);
        }
      },
      { name: request.params.name, input: request.params.arguments ?? {}, id: callId },
    );
    return {
      content: [
        { type: 'text', text: typeof result === 'string' ? result : JSON.stringify(result) },
      ],
      isError: !!(typeof result === 'string' ? JSON.parse(result) : result)?.error,
    };
  } catch (error) {
    return {
      content: [
        { type: 'text', text: error instanceof Error ? error.message : 'Tool call failed.' },
      ],
      isError: true,
    };
  } finally {
    extra.signal.removeEventListener('abort', abort);
  }
});

// Give each connection its own binding so a second client can attach without
// reloading the page or colliding with a previous client's registration.
const bindingName = '__pondpilotMcp_' + crypto.randomUUID().replaceAll('-', '');
await page.exposeFunction(bindingName, () => server.sendToolListChanged().catch(() => {}));
await page.evaluate((name) => {
  const listener = () => {
    void window[name]();
  };
  window.__pondpilotMcpListeners ??= new Map();
  window.__pondpilotMcpListeners.set(name, listener);
  document.modelContext?.addEventListener('toolchange', listener);
}, bindingName);
await server.connect(new StdioServerTransport());
// Disconnecting the client leaves the user's browser and page open.
process.stdin.once('end', async () => {
  await page
    .evaluate((name) => {
      const listener = window.__pondpilotMcpListeners?.get(name);
      if (listener) document.modelContext?.removeEventListener('toolchange', listener);
      window.__pondpilotMcpListeners?.delete(name);
    }, bindingName)
    .catch(() => {});
  await page.removeExposedFunction(bindingName).catch(() => {});
  process.exit(0);
});
