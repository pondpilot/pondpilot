#!/usr/bin/env bash
# Connects to real Postgres and MySQL servers. Starts both in Docker, or uses the
# ones in POND_TEST_POSTGRES and POND_TEST_MYSQL (ports on localhost), with the
# certificate of their authority in POND_TEST_CA.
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
    started=("pond-postgres-$$" "pond-mysql-$$")
    docker run -d --rm --name "${started[0]}" -e POSTGRES_PASSWORD=throwaway -p 127.0.0.1::5432 -v "$dir/tls:/tls:ro" \
        -v "$native/tests/databases/postgres.sql:/docker-entrypoint-initdb.d/fixture.sql:ro" --entrypoint sh postgres:17-alpine -c \
        'install -o postgres -m 600 /tls/server.key /var/lib/key && exec docker-entrypoint.sh postgres -c ssl=on -c ssl_cert_file=/tls/server.pem -c ssl_key_file=/var/lib/key' >/dev/null &
    docker run -d --rm --name "${started[1]}" -e MYSQL_ROOT_PASSWORD=throwaway -p 127.0.0.1::3306 -v "$dir/tls:/tls:ro" \
        -v "$native/tests/databases/mysql.sql:/docker-entrypoint-initdb.d/fixture.sql:ro" mysql:8.4 \
        --ssl-ca=/tls/ca.pem --ssl-cert=/tls/server.pem --ssl-key=/tls/server.key >/dev/null &
    wait "$compile"
    wait
    # Both servers restart after their first setup. Only then do they listen here.
    wait_for docker exec "${started[0]}" pg_isready -h 127.0.0.1 &
    wait_for docker exec "${started[1]}" mysql -h127.0.0.1 -ureader "-ppa'ss w\\ord;\"1" -e 'SELECT 1 FROM other.notes' &
    wait
    POND_TEST_POSTGRES=$(docker port "${started[0]}" 5432 | head -1 | sed 's/.*://')
    POND_TEST_MYSQL=$(docker port "${started[1]}" 3306 | head -1 | sed 's/.*://')
    POND_TEST_CA=$dir/tls/ca.pem
else
    wait "$compile"
fi
mkdir "$dir/home"
cd "$dir/home"
# Neither client may pick up a server, user or password from the environment.
env -i HOME="$PWD" TMPDIR="$PWD" PATH=/usr/bin:/bin LD_LIBRARY_PATH="${LD_LIBRARY_PATH:-}" PGPASSWORD=ambient PGSSLMODE=disable \
    MYSQL_PWD=ambient MYSQL_HOST=ambient.invalid POND_VAULT=off POND_DUCKDB_EXTENSIONS="$native/.blood/extensions" \
    timeout 120 "$dir/check" "$POND_TEST_POSTGRES" "$POND_TEST_MYSQL" "$POND_TEST_CA" 2>&1 | tee "$dir/output"
if grep -rlaF -- "pa'ss w" "$dir/home" "$dir/output"; then echo 'The password was written to disk or printed' >&2; exit 1; fi
