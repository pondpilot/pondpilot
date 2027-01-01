#!/usr/bin/env bash
# Usage: bash tests/motherduck.sh TOKEN_FILE DATABASE
# DATABASE needs main.sales with i = 0..9 and revenue = 5 * i.
set -euo pipefail
[[ $# == 2 && -r $1 && -n $2 ]] || { echo 'Usage: tests/motherduck.sh TOKEN_FILE DATABASE' >&2; exit 2; }
token=$(realpath "$1")
extensions=$PWD/.blood/extensions
dir=$(mktemp -d "${TMPDIR:?}/pondpilot-motherduck.XXXXXXXX")
trap 'rm -rf "$dir"' EXIT
clang -std=c23 -DDUCKDB_API_ALLOW_DEPRECATED=0 -Wall -Wextra -Werror tests/motherduck.c app/remote.c app/vault.c app/duck.c app/export.c \
    -pthread -L.blood -lpondduck -lstdc++ -lduckdb -larchive -lexpat -lz -lm -o "$dir/check"
mkdir "$dir/home"
cd "$dir/home"
env -i HOME="$PWD" TMPDIR="$PWD" PATH=/usr/bin:/bin LD_LIBRARY_PATH="${LD_LIBRARY_PATH:-}" \
    POND_DUCKDB_EXTENSIONS="$extensions" timeout 120 "$dir/check" "$2" <"$token" 2>&1 | tee "$dir/output"
# The end of a JWT is its signature.
secret=$(tr -d '\r\n' <"$token" | tail -c 32)
if grep -rlaF -- "$secret" "$dir/home" "$dir/output"; then echo 'The token was written to disk or printed' >&2; exit 1; fi
