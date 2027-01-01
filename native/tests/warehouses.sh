#!/usr/bin/env bash
# Connects to stand-ins for Snowflake (fakesnow) and Databricks (the test server
# of its extension), with the real extensions and the real driver. Linux only.
# Not part of CI: it follows the newest build of both community extensions.
set -euo pipefail
cd "$(dirname "$0")/.."
native=$PWD
cache=${POND_WAREHOUSE_CACHE:-$native/.blood/warehouses}
platform=linux_amd64
mkdir -p "$cache/extensions/v2.0.1/$platform" "$cache/databricks"
dir=$(mktemp -d "${TMPDIR:?}/pondpilot-warehouses.XXXXXXXX")
servers=()
trap 'kill "${servers[@]}" 2>/dev/null || true; rm -rf "$dir"' EXIT
source packaging/fetch.sh
ext=$cache/extensions/v2.0.1/$platform
cp -u ".blood/extensions/v2.0.1/$platform/"{httpfs,avro}.duckdb_extension "$ext/"
for name in snowflake databricks; do
    curl -fsSL --retry 2 "https://community-extensions.duckdb.org/v2.0.1/$platform/$name.duckdb_extension.gz" | gzip -dc > "$dir/$name" &
done
read -r _ _ archive library asset < <(grep "^$platform"$'\t' app/snowflake_driver.tsv)
fetch_checked "https://github.com/adbc-drivers/snowflake/releases/download/go/v1.11.0/$asset" "$archive" "$cache/$asset"
tar -xzf "$cache/$asset" -C "$ext" libadbc_driver_snowflake.so
printf '%s  %s\n' "$library" "$ext/libadbc_driver_snowflake.so" | sha256sum -c - >/dev/null
fake=https://raw.githubusercontent.com/altertable-ai/duckdb-databricks/6b287ac3cfc47536ddf53446dcebc6a1ffadeb56/scripts/fake_databricks
fetch_checked "$fake/server.py" 14807485bd0260fe0841a199515f34de5a384f1a1a18d2ddc48037b142b41800 "$cache/databricks/server.py"
fetch_checked "$fake/warehouse.py" 79f3af3a644c7e177e28a8b490f8e1bb3dba9764116817efd1218f2e20055f28 "$cache/databricks/warehouse.py"
wait
mv "$dir/snowflake" "$ext/snowflake.duckdb_extension"
mv "$dir/databricks" "$ext/databricks.duckdb_extension"
[[ -x $cache/venv/bin/fakesnow ]] || {
    uv venv -q --python 3.12 "$cache/venv"
    uv pip install -q --python "$cache/venv/bin/python" 'fakesnow[server]==0.15.1' 'pyarrow==27.0.0'
}
clang -std=c23 -g -DDUCKDB_API_ALLOW_DEPRECATED=0 -Wall -Wextra -Werror tests/warehouses.c app/remote.c app/vault.c app/duck.c app/export.c \
    -pthread -L.blood -lpondduck -lstdc++ -lduckdb -larchive -lexpat -lz -lm -o "$dir/check"
snowflake=$("$cache/venv/bin/python" -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')
"$cache/venv/bin/fakesnow" -s -p "$snowflake" > "$dir/snowflake.log" 2>&1 &
servers+=($!)
(cd "$cache/databricks" && exec "$cache/venv/bin/python" -B server.py) > "$dir/port" 2> "$dir/databricks.log" &
servers+=($!)
for _ in {1..100}; do
    if [[ -s $dir/port ]] && (exec 3<>"/dev/tcp/127.0.0.1/$snowflake") 2>/dev/null; then break; fi
    sleep 0.2
done
"$cache/venv/bin/python" - "$snowflake" 2>/dev/null <<'PYTHON'
import sys
import snowflake.connector
cursor = snowflake.connector.connect(user="fake", password="snow", account="fakesnow", host="localhost", port=int(sys.argv[1]), protocol="http").cursor()
for sql in ["CREATE DATABASE SHOP", "USE DATABASE SHOP", "CREATE SCHEMA SALES", "USE SCHEMA SALES",
            "CREATE TABLE CUSTOMERS(ID INT NOT NULL, NAME VARCHAR)", "INSERT INTO CUSTOMERS VALUES (1, 'one'), (2, 'two')",
            "CREATE TABLE ORDERS(ID INT, CUSTOMER INT, AMOUNT NUMBER(12,2), PLACED TIMESTAMP_NTZ)",
            "INSERT INTO ORDERS SELECT 1, 1, 10.5, '2026-01-01'::TIMESTAMP UNION ALL SELECT 2, 2, 20.25, '2026-01-02'::TIMESTAMP"]:
    cursor.execute(sql)
PYTHON
mkdir "$dir/home"
cd "$dir/home"
env -i HOME="$PWD" TMPDIR="$PWD" PATH=/usr/bin:/bin LD_LIBRARY_PATH="${LD_LIBRARY_PATH:-}" POND_VAULT=off \
    POND_DUCKDB_EXTENSIONS="$cache/extensions" timeout 100 "$dir/check" "$(head -1 "$dir/port")" "$snowflake"
