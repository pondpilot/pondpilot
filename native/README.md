# PondPilot desktop

PondPilot runs DuckDB 2.0.1 in a native Blood UI workspace. The editor uses FlowScope for SQL analysis. The web client builds separately and provides the behavioral reference for [parity checks](tests/coverage/README.md).

The desktop targets are Linux x86-64 (Wayland and X11), Windows x64 and macOS on Apple Silicon. The app requests a minimum of 850 × 550 logical pixels. If a tiling window manager assigns less than 700 pixels of width, use the explorer button to switch between panes. Growing the window restores your previous layout. There are no iOS, iPadOS or Android packages. See the [qualification requirements](../docs/plans/2026-12-26-native-pondpilot.md) for the checks required before release.

## Get started

For a Linux archive, follow the [per-user install, upgrade and rollback instructions](packaging/README.md). For a development build, install the dependencies below and run these commands from `native/` with a disk-backed `TMPDIR`.

```sh
just check
just run
# Open multiple inputs in the same workspace
./pondpilot /path/to/orders.parquet /path/to/regions.csv /path/to/analysis.sql
```

If the graphics driver prevents startup, the app exits with code 2 and prints recovery guidance. Reopen the requested files after restoring graphics. A failed window launch leaves your saved tabs unchanged.

The first launch opens a guide. To explore the bundled sales data, press **Ctrl+K**, choose **Open sample data**, then open a new query and run this example.

```sql
SELECT region, sum(total_revenue) AS revenue
FROM pondpilot.main.regional_sales_metrics_2024
GROUP BY region
ORDER BY revenue DESC
```

**Add data** links files, folders and read-only databases. A clipboard import materializes the selected rows in the managed database. Use the explorer to inspect tables, choose an alias or insert a qualified name. The **Set data** action binds the short name `data` for one script. Other scripts can use different bindings.

## Work with results

Each script has its own DuckDB connection. You can use temporary tables, change the current schema or run a transaction in one tab while working in another. A script can contain multiple statements. Run the whole script, the selection or the statement at the caret. Review attachment requests before accepting them. Cancel long queries from the running tab.

Filter, sort and copy typed results in the grid. Use **Export** for CSV, TSV, Excel, Parquet, JSON, NDJSON, SQL, XML or Markdown. Charts use the filtered result and support image export. If a chart exceeds 10,000 points, filter the rows or group by fewer categories. Open **Schema** to explore columns and relationships.

**Comparison** accepts tables or SQL queries. Choose keys, map columns and inspect added, removed and modified rows. **Auto** runs one **Full outer join** at every size. DuckDB moves a large join to disk. **Hash diff** compares one bucket at a time, so you can finish a long comparison early and see partial results. **Random sampling** samples keys from source A, so additions only present in B are omitted. The comparison controls have no left, right or inner join selector. Write those joins in the SQL editor.

## Work with an AI agent

An AI agent such as Claude Code or Codex can work in the open app, through the Model Context Protocol (MCP). Add PondPilot to the agent once, with the full path if `pondpilot` is not on your `PATH`:

```sh
claude mcp add pondpilot -- pondpilot mcp
codex mcp add pondpilot -- pondpilot mcp
```

The agent can do most of what you can do: write, run, rename, arrange and delete scripts, restore versions, link files, compare tables, draw charts and export results. You see all of it in the window, except for the read-only `query` tool, which has no tab.

| Tools | What they do |
| --- | --- |
| Read-only: `get_workspace`, `list_tables`, `describe_table`, `query`, `read_script`, `read_result` | Look at scripts, data and results. `query` runs a single `SELECT` on local data and refuses everything else. `read_result` can turn the page of the table that you see. |
| All others | Change scripts, tabs, data and preferences, or write files. `run_script` runs any SQL. `install_support` downloads what PRQL, SQLite files or a connection need. |

You decide in the agent which tools it may use, and which ones it has to ask for. The write tools do not ask again in PondPilot, not even for databases that a script attaches. `pondpilot mcp --read-only` leaves them out completely. Rows that the agent reads go to the provider of its model.

The app has to be open. An agent can query the databases that you have connected, but the tools cannot set up a connection, as that needs private values.

## Keyboard controls

| Action | Default shortcut on Linux |
| --- | --- |
| Search commands, queries and data | Ctrl+K |
| Add a source, toggle the sidebar | Ctrl+O, Ctrl+B |
| New query, close tab, reopen closed query | Ctrl+T, Ctrl+W, Ctrl+Shift+T |
| Run all, run selection or current statement | Ctrl+Enter, Ctrl+Shift+Enter |
| Cancel a query | Alt+Q |
| Editor commands, completions | F1, Ctrl+Space |
| Find, replace, show issues | Ctrl+F, Ctrl+H, Ctrl+. |
| Add the next matching selection in the editor | Ctrl+D |
| Save a version, quit | Ctrl+S, Ctrl+Q |

Shortcuts depend on focus. Outside the editor, Ctrl+F opens Add File. The arrow next to Run has both ways to run, and sets which of them the button does. The command palette also includes script history, SQL and ZIP import, sharing, comparison and schema actions.

## Workspace and recovery

On Linux, the workspace lives in `$XDG_STATE_HOME/pondpilot` or `~/.local/state/pondpilot`. The application saves the script library, history, source paths, preferences and result previews in `workspace.json`. Managed tables and views live in `pondpilot.db`. Keep the directory private. SQL, previews and data may contain sensitive values. A workspace lock coordinates concurrent launches. Closing or transferring the workspace ends live connections, temporary objects and uncommitted work.

After a restart, inspect the saved preview and rerun a script when you want fresh results. Restoring or importing a script never runs it automatically. You can edit while the database is opening. If opening fails, use **Settings → Saved Data** to retry. A damaged write-ahead log can require recovery from the last checkpoint. Review the warning first. Recovery preserves a copy of the database and damaged log together, but more recent changes may be missing from the reopened database.

**Checkpoint** writes pending changes to the managed database. **Clear Database** removes managed data while keeping scripts, preferences and linked inputs. **Clear all** also resets scripts, versions, sources and preferences. Both actions require confirmation. To back up the entire workspace, close PondPilot and copy its state directory. Keep separate copies of linked files.

### Postgres, MySQL and SQL Server

**Add data → Postgres**, **MySQL** or **SQL Server** connects to a database server, also MariaDB, Azure SQL and Fabric. **Paste connection URL** fills in the form from a URL such as `postgres://user:password@host:5432/database`. For SQL Server it also takes the connection strings of .NET, JDBC and the Azure portal. After that, its tables work like any others: query them, join them with local files, or compare a table with its copy on another server.

- **Read-only.** DuckDB attaches the server read-only, and each transaction on Postgres and MySQL is read-only too. SQL Server has no such transactions. There PondPilot refuses everything but a single `SELECT` in `mssql_scan('name', 'SELECT …')`, which runs T-SQL. A user with read permissions only is the best protection.
- **Tables open with their first 10,000 rows.** Filters, charts and exports of that tab cover only these rows. Write a query for more. Its result is downloaded.
- **Encryption.** A new connection is encrypted unless the server runs on this computer. **Required and verified** also checks the certificate. Services with an authority of their own, such as Amazon RDS, need its certificate file. MySQL's client cannot insist on encryption without this check, so the form offers **If available** instead. SQL Server accepts only certificates that your system already trusts. Many servers have one of their own, for which **Required** encrypts without the check.
- **SQL Server** signs in with a user and password, not with Windows or Microsoft Entra accounts. `HOST\INSTANCE` finds the port of a named instance through its Browser service. Comparisons of text follow the rules of the server, which often ignore upper and lower case. Its extension comes from the [DuckDB community](https://duckdb.org/community_extensions/extensions/mssql), which calls it experimental.
- **The list of tables** is read when you connect. Use **Refresh** in the connection to see later changes. DuckDB's own catalog functions, such as `SHOW ALL TABLES`, leave these servers out, so that a server that hangs cannot hold up your other work.
- **Cancelling** ends the wait for a server after two seconds, by closing PondPilot's connections to it. Other tabs that read from the same server at that moment have to run their query again.
- **Numbers.** DuckDB reads a Postgres `numeric` without a precision as a floating-point number, which keeps about 15 digits.

### Snowflake, Databricks and BigQuery

All three work like the servers above: read-only, with the same list of tables and the same limits. The service charges for your queries. Filters and the choice of columns run there, everything else runs on your computer. To run a whole query there, use `snowflake_query('SELECT …', 'name')`, `databricks_query('name', 'SELECT …')` or `bigquery_query('name', 'SELECT …')` with the name of the connection. All of them refuse anything but a single `SELECT`.

- **Snowflake** signs in with a password or programmatic access token, a private key file, or the single sign-on of your browser. Accounts that ask for a second factor need one of the last three.
- **Databricks** signs in with a personal access token or a service principal, and needs a SQL warehouse. A stopped one can take a few minutes to start.
- **BigQuery** signs in with the login of Google's command line, from `gcloud auth application-default login`, or with the key file of a service account. PondPilot reads either of them when it connects and stores neither. Opening a large table or adding up its rows reads them through Google's Storage API, which Google charges for, so prefer `bigquery_query` for totals. The list of tables takes one small query, or a request for each table if you may not run queries.
- **Downloads.** The extensions come from the [DuckDB community](https://duckdb.org/community_extensions/), and the driver for Snowflake from the [ADBC project](https://github.com/adbc-drivers/snowflake). PondPilot checks the community's signature, but cannot pin an exact build, because only the newest one is available.
- **Cancelling** a query stops it in Databricks. Snowflake's driver cannot be interrupted. After five seconds PondPilot leaves such a query to itself and gives the tab a new session.

### Passwords

PondPilot can save the credentials of a connection in the macOS Keychain or, on Linux, in the keyring of your desktop (Secret Service, through libsecret). They never go into the workspace. Each entry belongs to the exact server, user and encryption setting, so an edited connection does not send them elsewhere. **Forget connection** removes them. Without saving, they last until you disconnect, and every connection needs **Reconnect** after a restart. Set `POND_VAULT=off` to never use the store.

Use the connection forms for private values and review what you include in SQL, exports, shared links and reports. Arbitrary extension installation is restricted. The optional MotherDuck extension has separate licensing and availability requirements. On its first connection the plug-in downloads a companion library from MotherDuck into `~/.duckdb`. PondPilot attaches your own databases and shares sent to you, and never changes which databases are attached in your MotherDuck account. Reopen the workspace to switch accounts. Polly, external AI integrations and credential management are outside this port.

**New PRQL Query** in the command palette opens a query in [PRQL](https://prql-lang.org), a language of steps. A script can have several queries: the next one starts with `from` or behind a `;`, and `let` works for all queries below it. **Run all** shows the result of the last one, and a selection runs on its own. PondPilot compiles PRQL to SQL with the compiler of the PRQL project, which it downloads once (5 MB) when you first run such a query. **Run up to cursor** shows the data after the step at the caret. While **Live** is on (the lightning icon), the results follow the caret from step to step, and each step shows how many rows it leaves. A query from a file, a link or an earlier session waits for its first run. Live only reads local data. It pauses for remote sources and for functions with effects. Right-click a value or a heading in the results to add a step, for example to keep only that value or to count the rows per value. **Show generated SQL** opens the SQL as a query of its own. A PRQL query only reads data. Files end in `.prql`.

For Quack, use a server with **protocol 3**. The extension packaged with DuckDB 2.0.1 and the desktop client both use it. DuckDB 1.5.x servers use protocol 1 and are not supported. The older release in the web client's DuckDB 1.5.2 test fixture cannot accept protocol 3 connections. When a local connection fails, check the address, server extension version and TLS setting.

## Build requirements

- Linux x86-64, [Blood 0.0.23](https://github.com/anomalyco/blood/releases/tag/v0.0.23), Clang 19 or later, just, curl, GNU tar and sha256sum.
- Clang++ with C++ support, CMake, patch, pkg-config, the DuckDB C header and shared library for 2.0.1, libarchive, expat and zlib. The setup scripts build the native reader adapters and verify downloaded dependencies.
- Wayland or X11, Vulkan, wgpu-native 29, and development headers for Wayland, XCB, xkbcommon, xcb-imdkit, FreeType, HarfBuzz, Fontconfig, Pango, ATK 2.46+, ATK bridge and GIO. File dialogs use the XDG desktop portal through GIO. With no FileChooser backend, you can enter paths directly.
- The justfile honors `BLOOD_CC`, defaulting to `~/.local/bin/blood-ui-cc` when available, otherwise Clang. For a user-local install, extract the [wgpu-native Linux archive](https://github.com/gfx-rs/wgpu-native/releases/download/v29.0.1.1/wgpu-linux-x86_64-release.zip) under a single prefix and place this executable wrapper in its `bin` directory. Set `BLOOD_CC` to its absolute path. The prefix must contain `include/webgpu` and `lib/libwgpu_native.so`.

```sh
#!/bin/sh
prefix=$(dirname "$(dirname "$(realpath "$0")")")
exec clang -DUI_LINUX_HAS_WGPU=1 -isystem "$prefix/include" -L"$prefix/lib" -Wl,-rpath,"$prefix/lib" "$@"
```

`just setup` verifies a pinned Blood source archive and installs the desktop UI workspace packages under the ignored `pkg/` directory. Blood 0.0.23 rejects the Linux host's inline assembly in a fetched package. The setup script declares the UI guide entry point so the local package can provide its window host. The app manifest and lockfile pin the FlowScope release. Its npm build is the reference for the editor fixtures. No adjacent checkout is required.

## Shared UI

Start with the Blood UI controls and the [shared styles and helpers](app/styles.blood). Both themes use the same palette roles. Buttons, single-line fields, toggles, action rows and dialog titles share these helpers. [Icons](app/icons.blood) and the [dialog surface](app/popups.blood) are shared too. The editor, result grid, charts and schema diagram own their rendering and input behavior. Use the `modal` helper in [view.blood](app/view.blood) for dialogs. It dims the workspace and keeps it in place, so anything behind a dialog can still receive timer and cursor messages, but no input. Menus open beside their control or pointer from [menu.blood](app/menu.blood), and [dialog_focus.blood](app/dialog_focus.blood) moves Tab through the open dialog.

For a new control, check both themes and narrow windows in the [UI state gallery](gallery/README.md). Exercise keyboard input, focus, accessible names and persistence in the relevant desktop workflow.

## Verification and packaging

`just check` runs native integration tests, Blood tests, checks, lint and a build. On Linux, give the desktop tests to the same `just` invocation so they share one application build. They use private displays and isolated workspaces.

```sh
just check test-workspace test-editor test-scripts test-spotlight test-picker test-desktop
```

`just parity` checks the reference inventory and host verifiers using Node.js and the web dependencies installed at the repository root. `just test-states` exercises the UI gallery. Run `just test-performance` separately on an idle machine. Use `just test-installed-performance "$archive"` to measure the packaged application without rebuilding it.

For a packaged build, see the [Linux](packaging/README.md), [Windows](windows/README.md) and [macOS](macos/README.md) instructions. The cross-platform release check requires evidence from the exact candidate on every target. An unsigned local build, a Wine smoke test or a successful inventory check alone cannot establish release readiness.
