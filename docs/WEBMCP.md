# Browser agents with WebMCP

PondPilot exposes six native WebMCP tools in the open browser tab. DuckDB execution and file access stay in that tab; returned metadata and rows may be sent to the agent's model provider. WebMCP is experimental and requires a supporting browser and client.

## Enable access

In Chrome with WebMCP available, open **Settings → Agent access** and enable access for the current session. For local development, enable `chrome://flags/#enable-webmcp-testing` and relaunch Chrome. PondPilot uses the current `document.modelContext` imperative API. Unsupported browsers keep the regular workspace functionality.

Enabling access shares table and column metadata and query names. Enable **Allow sharing query results with the agent** separately to let tools return rows. Both permissions reset on reload. Credential values, file handles, connection strings, SQL definitions, and saved SQL content are omitted from discovery.

Every agent execution requires approval of the exact SQL in PondPilot. The first version supports a single SELECT or WITH statement, using the same runner and data adapter as the editor. This restriction is not a SQL sandbox: SELECT can access remote URLs, functions, and connected data. Other scripts can be drafted and run manually.

## Tools

| Tool | Purpose |
| --- | --- |
| `get_workspace` | Paginated table metadata and query names. |
| `describe_table` | Paginated column names, types, and nullability. |
| `create_query` | Open a new script; return its ID and content revision. |
| `run_query` | Approve and execute that exact revision; return a result handle after data arrives. |
| `get_result_page` | Share up to 100 rows and 16 KiB per response. |
| `configure_chart` | Apply a chart type, axes, and title to the visible result tab. |

Result handles survive navigation and expire after edits, reruns, sort changes, tab closure, or access revocation. They refer to the tab's live data adapter, not an immutable snapshot. Paging is limited to offset 10,000; use SQL filters or aggregation for larger analysis. Large strings and nested values are shortened; binary cells return their byte count. Big integers are strings and dates/timestamps are ISO strings. PondPilot currently materializes DECIMAL as DOUBLE; use `CAST(amount AS VARCHAR)` in SQL when exact decimal precision is required.

Tool invocations have a 60-second deadline, including approval time. Cancellation propagates to the tab's data reader. Registration is removed on workspace ownership loss, and every invocation rechecks readiness and consent. Annotations describe behavior but do not enforce these permissions.

## Use Codex or Claude Code locally

CLI MCP clients need a bridge to the browser's native WebMCP tools. The development-only bridge in `scripts/webmcp-client.mjs` translates MCP stdio requests into native tool calls on one explicitly selected local page. It requires Node 24 or newer and the repository's dev dependencies. It does not enable consent or approve SQL.

Start `yarn dev --port 5273`. Launch a separate Chromium profile with remote debugging and WebMCP enabled:

```sh
mkdir -p .tmp/webmcp-browser
TMPDIR="$PWD/.tmp/webmcp-browser" chromium \
  --user-data-dir="$PWD/.tmp/webmcp-browser/profile" \
  --remote-debugging-port=9223 \
  --enable-blink-features=WebMCP \
  http://localhost:5273/
```

Import your test data, enable agent access and optional result sharing, and return to Home. Keep exactly one matching page open. Connect a client using this MCP server configuration, replacing the absolute path:

```json
{
  "mcpServers": {
    "pondpilot": {
      "command": "node",
      "args": [
        "/absolute/path/to/pondpilot/scripts/webmcp-client.mjs",
        "--cdp", "http://127.0.0.1:9223",
        "--url", "http://localhost:5273/"
      ]
    }
  }
}
```

Claude Code accepts this file with `claude --mcp-config path/to/mcp.json --strict-mcp-config`. For Codex, configure the equivalent `[mcp_servers.pondpilot]` `command` and `args` in its config, or use invocation-local `-c` overrides. Keep the client's own tool approvals enabled for normal use. Client authentication is independent of PondPilot.

Ask: “Inspect my revenue table, sum revenue by month, fetch the totals, and show a bar chart.” Approve the proposed SQL in PondPilot. Disconnecting the client leaves the browser open. Close the dedicated debugging browser when finished.

## Verification

The integration tests use native WebMCP registration, discovery and invocation with real DuckDB-WASM and imported CSV data. They cover the visible chart, result consent and bounds, execution errors, stale revisions/results, cancellation, reload revocation, and unsupported browsers. They never install a fake WebMCP registry.

```sh
yarn build:test
yarn cache:test-modules
PLAYWRIGHT_PORT=6373 WEBMCP_CHROMIUM_EXECUTABLE=/usr/bin/chromium \
  yarn exec playwright test tests/integration/webmcp --project=chromium
```

The suite uses Chrome stable by default (`yarn playwright install chrome`), because the pinned Playwright Chromium predates the current Document API. Set `WEBMCP_CHROMIUM_EXECUTABLE` to use a local Chromium with `document.modelContext` support; Chromium 156 was used for local verification. The optional test port prevents reusing another worktree's server.
