#!/usr/bin/env bash
# Connects to real Postgres, MySQL and SQL Server servers. Starts all in Docker,
# or uses the ones in POND_TEST_POSTGRES, POND_TEST_MYSQL and POND_TEST_MSSQL
# (ports on localhost), with the certificate of their authority in POND_TEST_CA.
# Starting SQL Server accepts the license of its free Developer edition.
set -euo pipefail
cd "$(dirname "$0")/.."
native=$PWD
dir=$(mktemp -d "${TMPDIR:?}/pondpilot-databases.XXXXXXXX")
started=()
finish() {
    for name in "${started[@]}"; do docker stop -t 1 "$name" >/dev/null & done
    wait
    rm -rf "$dir"
}
trap finish EXIT
# The newest build of the community, as the app would download it.
ext=$dir/extensions/v2.0.1/linux_amd64
mkdir -p "$ext"
cp ".blood/extensions/v2.0.1/linux_amd64/"{httpfs,avro,postgres_scanner,mysql_scanner}.duckdb_extension "$ext/"
curl -fsSL --retry 2 https://community-extensions.duckdb.org/v2.0.1/linux_amd64/mssql.duckdb_extension.gz | gzip -dc > "$ext/mssql.duckdb_extension"
clang -std=c23 -g -DDUCKDB_API_ALLOW_DEPRECATED=0 -Wall -Wextra -Werror tests/databases.c app/remote.c app/vault.c app/duck.c app/export.c \
    -pthread -L.blood -lpondduck -lstdc++ -lduckdb -larchive -lexpat -lz -lm -o "$dir/check" &
compile=$!

wait_for() {
    for _ in {1..120}; do if "$@" >/dev/null 2>&1; then return; fi; sleep 0.5; done
    echo "Not ready: $*" >&2
    return 1
}
if [[ -z ${POND_TEST_POSTGRES:-} ]]; then
    mkdir "$dir/tls"
    (
        cd "$dir/tls"
        openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj '/CN=PondPilot test authority' -keyout ca.key -out ca.pem
        openssl req -newkey rsa:2048 -nodes -subj '/CN=localhost' -keyout server.key -out server.csr
        openssl x509 -req -in server.csr -CA ca.pem -CAkey ca.key -CAcreateserial -days 2 \
            -extfile <(echo 'subjectAltName=DNS:localhost') -out server.pem
        # Throwaway keys, which the users in both containers have to read.
        chmod 755 . && chmod 644 ./*
    ) 2>/dev/null
    printf '[network]\ntlscert = /tls/server.pem\ntlskey = /tls/server.key\n' > "$dir/tls/mssql.conf"
    chmod 644 "$dir/tls/mssql.conf"
    started=("pond-postgres-$$" "pond-mysql-$$" "pond-mssql-$$")
    docker run -d --rm --name "${started[0]}" -e POSTGRES_PASSWORD=throwaway -p 127.0.0.1::5432 -v "$dir/tls:/tls:ro" \
        -v "$native/tests/databases/postgres.sql:/docker-entrypoint-initdb.d/fixture.sql:ro" --entrypoint sh postgres:17-alpine -c \
        'install -o postgres -m 600 /tls/server.key /var/lib/key && exec docker-entrypoint.sh postgres -c ssl=on -c ssl_cert_file=/tls/server.pem -c ssl_key_file=/var/lib/key' >/dev/null &
    docker run -d --rm --name "${started[1]}" -e MYSQL_ROOT_PASSWORD=throwaway -p 127.0.0.1::3306 -v "$dir/tls:/tls:ro" \
        -v "$native/tests/databases/mysql.sql:/docker-entrypoint-initdb.d/fixture.sql:ro" mysql:8.4 \
        --ssl-ca=/tls/ca.pem --ssl-cert=/tls/server.pem --ssl-key=/tls/server.key >/dev/null &
    docker run -d --rm --name "${started[2]}" -e ACCEPT_EULA=Y -e MSSQL_PID=Developer -e MSSQL_SA_PASSWORD=Throwaway-1 -e MSSQL_MEMORY_LIMIT_MB=2048 \
        -p 127.0.0.1::1433 -v "$dir/tls:/tls:ro" -v "$dir/tls/mssql.conf:/var/opt/mssql/mssql.conf:ro" \
        -v "$native/tests/databases/mssql.sql:/fixture.sql:ro" mcr.microsoft.com/mssql/server:2022-latest >/dev/null &
    wait "$compile"
    wait
    # Both servers restart after their first setup. Only then do they listen here.
    wait_for docker exec "${started[0]}" pg_isready -h 127.0.0.1 &
    wait_for docker exec "${started[1]}" mysql -h127.0.0.1 -ureader "-ppa'ss w\\ord;\"1" -e 'SELECT 1 FROM other.notes' &
    sqlcmd=(docker exec "${started[2]}" /opt/mssql-tools18/bin/sqlcmd -C -b -S localhost -U sa -P Throwaway-1)
    { wait_for "${sqlcmd[@]}" -Q 'SELECT 1' && "${sqlcmd[@]}" -I -i /fixture.sql >/dev/null; } &
    wait
    POND_TEST_POSTGRES=$(docker port "${started[0]}" 5432 | head -1 | sed 's/.*://')
    POND_TEST_MYSQL=$(docker port "${started[1]}" 3306 | head -1 | sed 's/.*://')
    POND_TEST_MSSQL=$(docker port "${started[2]}" 1433 | head -1 | sed 's/.*://')
    POND_TEST_CA=$dir/tls/ca.pem
else
    wait "$compile"
fi
mkdir "$dir/home"
cd "$dir/home"
# Neither client may pick up a server, user or password from the environment.
env -i HOME="$PWD" TMPDIR="$PWD" PATH=/usr/bin:/bin LD_LIBRARY_PATH="${LD_LIBRARY_PATH:-}" PGPASSWORD=ambient PGSSLMODE=disable \
    MYSQL_PWD=ambient MYSQL_HOST=ambient.invalid POND_VAULT=off POND_DUCKDB_EXTENSIONS="$dir/extensions" \
    timeout 180 "$dir/check" "$POND_TEST_POSTGRES" "$POND_TEST_MYSQL" "$POND_TEST_MSSQL" "$POND_TEST_CA" 2>&1 | tee "$dir/output"
if grep -rlaF -- "pa'ss w" "$dir/home" "$dir/output"; then echo 'The password was written to disk or printed' >&2; exit 1; fi
