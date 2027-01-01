# PondPilot Desktop 0.1.0

The first release of PondPilot as a native app for macOS and Linux, with DuckDB 2.0.1. It is a preview: please [report](https://github.com/pondpilot/pondpilot/issues) what does not work.

## What it does

- **Uses your whole computer.** It opens local files in place, uses all processor cores, and moves joins that do not fit in memory to disk.
- **Connects to databases, read-only.** Postgres, MySQL, SQL Server, Snowflake, Databricks and BigQuery. Join their tables with your local files. Passwords can stay in the macOS Keychain or the keyring of your Linux desktop.
- **Opens files, lakes and DuckDB services.** CSV, JSON, Parquet, Excel, SAS, SPSS and Stata files, DuckDB and SQLite databases, S3, Iceberg, DuckLake, Quack and MotherDuck.
- **Works with your AI agent.** Claude Code, Codex and others can write and run queries in the open app through the Model Context Protocol, and you see what they do. Add it with `claude mcp add pondpilot -- pondpilot mcp`, and with `--read-only` at the end if it should only look.
- **Speaks SQL and PRQL.** The results of a PRQL query follow your cursor from step to step, and a right-click on a value adds the next step.
- **Has the tools for the rest.** One DuckDB session per script, charts, table comparison, schema diagram, script history, and export to nine formats.

There are no accounts and no telemetry. PondPilot only goes online for what you ask for: your connections, and the support for a database or for PRQL, which it downloads when you first need it.

## Install

- **macOS 15 or newer, Apple Silicon:** open the `.dmg` and drag PondPilot to Applications. Apple has notarized it.
- **Linux x86-64, glibc 2.38 or newer:** unpack the archive and run `./install.sh`, for example on Ubuntu 24.04 or Debian 13. It needs a Vulkan driver.

Check a download with `SHA256SUMS`.

On macOS, the command for AI agents is `/Applications/PondPilot.app/Contents/MacOS/pondpilot`.

## Good to know

- There is no version for Windows or Intel Macs yet.
- The app does not update itself. Install a newer version over this one. Your scripts and data stay.
- SQL Server and BigQuery are the newest connections. Azure SQL, Fabric and real BigQuery projects have had little testing so far, so please report problems.
- Snowflake, Databricks and BigQuery charge for the queries that you run.
- Desktop versions are numbered separately from the web app at [app.pondpilot.io](https://app.pondpilot.io). The two do not share data. Google Sheets and the AI assistant Polly are only in the web app.
