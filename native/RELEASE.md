# PondPilot Desktop 0.1.0

This is a preview of PondPilot as a native app for macOS and Linux, with DuckDB 2.0.1.

- Opens local files in place, uses all processor cores and moves large joins to disk
- Reads CSV, JSON, Parquet, Excel, SAS, SPSS and Stata files, DuckDB and SQLite databases, and remote sources such as S3, Iceberg, DuckLake, Quack and MotherDuck
- One DuckDB session per script tab, charts, comparison, schema diagram, script history and exports

## Install

- **macOS 15 or newer, Apple Silicon:** open the `.dmg` and drag PondPilot to Applications.
- **Linux x86-64, glibc 2.38 or newer:** unpack the archive and run `./install.sh`, for example on Ubuntu 24.04 or Debian 13. It needs a Vulkan driver.

Check a download with `SHA256SUMS`. There is no Windows version yet.

Desktop versions are numbered separately from the web app at [app.pondpilot.io](https://app.pondpilot.io). The two do not share data.
