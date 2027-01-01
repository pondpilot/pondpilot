"""Named accessibility targets for the native side of the shared UI state tests."""

import json
import re
from pathlib import Path

HERE = Path(__file__).resolve().parent
WEB = json.loads((HERE / "web.json").read_text())
SIZES = {850: 550, 1180: 768, 1440: 900}
THEMES = ("dark", "light")


def target(role, pattern, **flags):
    """Match the spoken name or label, independently of position in the widget tree."""
    name = re.compile(pattern, re.IGNORECASE | re.DOTALL)
    return lambda n: (
        n["role"] == role
        and any(name.fullmatch(n[field]) for field in ("label", "value"))
        and all(n[key] == value for key, value in flags.items())
    )


def button(name, **flags):
    return target("button", name, **flags)


def heading(name):
    return target("heading", name)


def field(name):
    return target("textbox", name)


def label(name):
    return target("text", name)


def group(name, **flags):
    return target("group", name, **flags)


EDITOR = field("SQL editor")
RUN = button("Run all")
GRID = group(r"Result grid\. \d+ rows?\..*")
SEARCH = field("Search or go to…")
CANCEL = button("Cancel")
CLOSE = button("Close")
COMPARISON = heading("Comparison Summary")
SCHEMA = group(r"Schema diagram, 2 tables\s+·\s+1 link\..*")
SALES = "regional_sales_metrics_2024"

# Each contract has one unambiguous visible counterpart for every named web
# control. Some actions have different desktop presentations. For instance,
# the Table action exits a chart and Cancel exits the export form.
SHARED = {
    "start": {
        "new-script": button("(?-i:New Query)", selected=False),
        "add-data": button("Add File", selected=False),
        "add-folder": button("Add Folder", selected=False),
        "import-script": button("Import Queries", selected=False),
        "comparison": button("New Comparison", selected=False),
    },
    "explorer-rail": dict(expand=button("Expand sidebar"), create=button("(?-i:New query)")),
    "onboarding": dict(title=heading("Welcome to PondPilot"), close=button("Get started")),
    "editor": dict(editor=EDITOR, run=RUN),
    "results": dict(editor=EDITOR, run=RUN, grid=GRID, export=button("Export…"), chart=button("Chart")),
    "query-error": dict(editor=EDITOR, run=RUN, error=label("Line 1, statement 1.*missing_sales.*")),
    "spotlight": dict(search=SEARCH),
    "spotlight-query": dict(search=SEARCH, format=button("Format SQL, .*")),
    "spotlight-help": dict(
        search=SEARCH, scripts=button("Search for Queries, &"), files=button("Search for Files, /")
    ),
    "settings": dict(title=heading("Settings"), close=button(r"Close\s+Esc")),
    "settings-editor": dict(title=heading("SQL Editor Font"), formatting=target("switch", "Format on run")),
    "settings-storage": dict(
        title=heading("Database Storage"), export=button("Export All"), clear=button("Clear all")
    ),
    "clear-data": dict(
        title=heading(r"Clear all PondPilot data\?"), cancel=CANCEL, confirm=button("Clear app data")
    ),
    "add-data": dict(title=heading("Add data source"), close=CLOSE),
    "chart": dict(title=group("Bar chart, 36 points.*"), close=button("‹ Table")),
    "schema": dict(title=SCHEMA),
    "comparison": dict(title=heading("Configure comparison")),
    "sql-import": dict(query=button(r"sales\.sql", selected=True)),
    "script-menu": dict(
        share=button("Share link"),
        export=button("Export query"),
        rename=button("Rename"),
        delete=button("Delete…"),
    ),
    "explorer-search": dict(search=field("Filter by name"), source=button(SALES)),
    "explorer-filter": dict(all=button("All file types", checked=True), csv=button("CSV", checked=True)),
    "source-menu": {
        "new-script": button("Create a query"),
        "schema": button("Show schema"),
        "convert": button("Convert to"),
        "rename": button("Rename"),
        "delete": button("Remove…"),
    },
    "grid-sort": dict(grid=GRID, region=group("region, VARCHAR, column 2")),
    "grid-selection": dict(grid=GRID, row=group("North", selected=True)),
    "grid-filter": dict(editor=EDITOR, run=RUN, grid=GRID),
    "version-history": dict(title=heading("Version history"), close=button("Close version history")),
    "clear-history": dict(
        title=heading(r"Clear version history\?"), cancel=CANCEL, confirm=button("Clear all")
    ),
    "comparison-confirm": dict(
        title=heading(r"Run comparison without filters\?"), cancel=CANCEL, confirm=button("Run comparison")
    ),
    "comparison-results": dict(title=COMPARISON, export=button("Export Report")),
    "comparison-table": dict(title=COMPARISON, grid=GRID, columns=button("Columns & filters")),
    "comparison-details": dict(title=COMPARISON, grid=GRID, reset=button("Reset")),
    "clipboard-preview": dict(
        preview=label("order_month,region,total_revenue,.*"),
        name=field("Table name"),
        confirm=button("Import"),
    ),
    "remote-source": dict(
        url=field(r"https://files\.example\.com/orders\.duckdb"),
        name=field("Name for SQL queries"),
        test=button("Test connection"),
    ),
    "run-selection": dict(editor=EDITOR, run=button("Run selection"), grid=GRID),
    "autocomplete": dict(editor=EDITOR, suggestion=button(r"main\." + SALES, selected=True)),
}

for key in ("explorer-collapsed", "queries-collapsed", "explorer-both-collapsed", "explorer-resized"):
    expected = WEB[key]["evidence"]
    SHARED[key] = dict(
        data=button("Data Explorer", expanded=expected["dataOpen"]),
        queries=button("Queries", expanded=expected["queriesOpen"]),
    )
for name in (
    "export",
    "export-tsv",
    "export-xlsx",
    "export-sql",
    "export-xml",
    "export-md",
    "export-parquet",
):
    SHARED[name] = dict(title=heading("Export results"), close=CANCEL)
for kind in ("bar", "line", "area", "pie", "scatter", "stacked", "horizontal"):
    description = kind + (" bar" if kind in ("stacked", "horizontal") else "")
    SHARED["chart-" + kind] = dict(plot=group(description + " chart, 3 points.*"), export=button("Save PNG"))

# These scenes exercise product states outside the shared captures. They are
# independently required in every size and theme, including in native-only runs.
DESKTOP = {
    "chart-fullscreen": button("Exit fullscreen"),
    "clear-database": button("Clear database"),
    "comparison-raw": button("Comparison view"),
    "database-opening": EDITOR,
    "export-json": button("JSON", selected=True),
    "export-ndjson": button("NDJSON", selected=True),
    "database-unavailable": button("Retry opening"),
    "database-damaged": button("Recover last checkpoint"),
    "database-recovery": button("Recover checkpoint"),
    "database-review": button("Attach read-only"),
    "editor-actions": button("Select all"),
    "editor-find": field("Find"),
    "editor-goto": field("Line or line:column"),
    "editor-issues": label("Checking SQL…"),
    "editor-outline": field("Filter statements, prefix with : to group"),
    "editor-replace": field("Replace with"),
    "queries-search": field("Filter queries by name"),
    "queries-no-match": label("No matching queries"),
    "explorer-no-types": button("All file types", checked=False),
    "grid-inspector": button("Copy value"),
    "grid-range": group("Result grid.*3 × 3 cells.*"),
    "multilingual": label("東京"),
    "query-bind": heading("Source for the data alias"),
    "query-defaults": heading("Database and schema"),
    "query-rename": heading("Rename query or comparison"),
    "query-script": button("Save version"),
    "query-share": button("Copy link"),
    "query-tab": button("Close all tabs"),
    "release-notes": button("Got it!"),
    "remote": heading("Files & URLs"),
    "remote-ducklake": heading("DuckLake"),
    "remote-iceberg": heading("Iceberg"),
    "remote-quack": heading("Quack"),
    "remote-postgres": heading("Postgres"),
    "remote-mysql": heading("MySQL"),
    "remote-mssql": heading("SQL Server"),
    "remote-snowflake": heading("Snowflake"),
    "remote-databricks": heading("Databricks"),
    "remote-bigquery": heading("BigQuery"),
    "remove-source": button("Remove"),
    "report": field("Description"),
    "restore": button("Restore"),
    "restored-results": label("Saved preview"),
    "schema-horizontal": SCHEMA,
    "source-submenu": button("XLSX"),
    "settings-help": button("Documentation"),
    "settings-lint": target("switch", "Enable SQL linting"),
    "settings-extensions": button(r"Download SQLite support"),
    "version-changes": button("Next change"),
    "version-choose": label("Choose another version.*"),
    "version-compare": button("End comparison"),
    "version-delete": button("Delete version"),
    "version-name": heading("Name this version"),
}

SCENES = {**SHARED, **{name: {"target": matcher} for name, matcher in DESKTOP.items()}}


SCENES["editor-outline"].update(statement=button(r"WITH sales\s+Line 1\s+Statement 1", selected=True))
SCENES["database-review"].update(title=heading("Review database access"), cancel=CANCEL)
SCENES["database-damaged"].update(retry=button("Retry opening"))
SCENES["database-recovery"].update(title=heading(r"Recover the last database checkpoint\?"), cancel=CANCEL)


def validate_contracts():
    if set(WEB) != set(SHARED) or set(SHARED).intersection(DESKTOP):
        raise ValueError(f"Unpaired scene contracts: {set(WEB) ^ set(SHARED)}")
    for name, spec in WEB.items():
        if sorted(spec["controls"]) != sorted(SHARED[name]) or not spec["trace"]:
            raise ValueError(f"{name} needs an exact control map and a nonempty React trace")
