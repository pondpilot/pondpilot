#!/usr/bin/env bash
# Connects to an emulator of BigQuery in Docker, with a stand-in for Google's
# sign-in. Rows always travel over TLS, which the emulator lacks, so Caddy adds
# it. Needs bwrap, to trust the certificate of the test.
set -euo pipefail
cd "$(dirname "$0")/.."
native=$PWD
dir=$(mktemp -d "${TMPDIR:?}/pondpilot-bigquery.XXXXXXXX")
containers=("pond-bigquery-$$" "pond-caddy-$$")
finish() {
    [[ -z ${sign_in:-} ]] || kill "$sign_in" 2>/dev/null || true
    docker stop -t 1 "${containers[@]}" >/dev/null 2>&1 || true
    rm -rf "$dir"
}
trap finish EXIT
ext=$dir/extensions/v2.0.1/linux_amd64
mkdir -p "$ext" "$dir/tls" "$dir/home"
cp ".blood/extensions/v2.0.1/linux_amd64/"{httpfs,avro}.duckdb_extension "$ext/"
curl -fsSL --retry 2 https://community-extensions.duckdb.org/v2.0.1/linux_amd64/bigquery.duckdb_extension.gz | gzip -dc > "$ext/bigquery.duckdb_extension" &
clang -std=c23 -g -DDUCKDB_API_ALLOW_DEPRECATED=0 -Wall -Wextra -Werror tests/bigquery.c app/remote.c app/vault.c app/duck.c app/export.c \
    -pthread -L.blood -lpondduck -lstdc++ -lduckdb -larchive -lexpat -lz -lm -o "$dir/check" &
(
    cd "$dir/tls"
    openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj '/CN=PondPilot test authority' -keyout ca.key -out ca.pem
    openssl req -newkey rsa:2048 -nodes -subj '/CN=localhost' -keyout server.key -out server.csr
    # The client asks for this name, whatever the address.
    openssl x509 -req -in server.csr -CA ca.pem -CAkey ca.key -CAcreateserial -days 2 \
        -extfile <(echo 'subjectAltName=DNS:localhost,DNS:bigquerystorage.googleapis.com') -out server.pem
    openssl genrsa -traditional 2048 > account.key
    chmod 755 . && chmod 644 ./*
) 2>/dev/null
authorities=
for file in /etc/ssl/certs/ca-certificates.crt /etc/pki/tls/certs/ca-bundle.crt /etc/ssl/cert.pem; do
    if [[ -r $file ]]; then authorities=$file; break; fi
done
cat "${authorities:?}" "$dir/tls/ca.pem" > "$dir/authorities.pem"
printf '{\n    auto_https off\n    admin off\n    default_sni localhost\n}\nhttps://:9443 {\n    tls /tls/server.pem /tls/server.key\n    reverse_proxy h2c://127.0.0.1:9060 {\n        flush_interval -1\n    }\n}\n' > "$dir/tls/Caddyfile"
docker run -d --rm --name "${containers[0]}" -p 127.0.0.1::9050 -p 127.0.0.1::9443 ghcr.io/goccy/bigquery-emulator:0.8.1 \
    --project=test --dataset=shop --log-level=error >/dev/null
docker run -d --rm --name "${containers[1]}" --network "container:${containers[0]}" -v "$dir/tls:/tls:ro" caddy:2.11.7-alpine \
    caddy run --config /tls/Caddyfile >/dev/null
port() { docker port "${containers[0]}" "$1" | head -1 | sed 's/.*://'; }
rest=$(port 9050)
python3 -I - > "$dir/port" <<'PYTHON' &
import http.server, urllib.parse

class SignIn(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        form = urllib.parse.parse_qs(self.rfile.read(int(self.headers["Content-Length"])).decode())
        good = form.get("refresh_token") == ["pa'ss"] and form["client_secret"] == ["it's"] or "assertion" in form
        body = b'{"access_token": "made-up", "expires_in": 3600, "token_type": "Bearer"}' if good else b'{"error": "invalid_grant", "error_description": "Token has been expired or revoked."}'
        self.send_response(200 if good else 400)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_):
        pass

server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), SignIn)
print(server.server_port, flush=True)
server.serve_forever()
PYTHON
sign_in=$!
for _ in {1..100}; do
    if [[ -s $dir/port ]] && curl -fs "http://127.0.0.1:$rest/bigquery/v2/projects/test/datasets" >/dev/null; then break; fi
    sleep 0.2
done
curl -fsS -H 'Content-Type: application/json' -d '{"datasetReference": {"projectId": "test", "datasetId": "other"}}' \
    "http://127.0.0.1:$rest/bigquery/v2/projects/test/datasets" >/dev/null
for job in $(jobs -pr); do [[ $job == "$sign_in" ]] || wait "$job"; done
python3 -I - "$dir/tls/account.key" "$(<"$dir/port")" > "$dir/home/key.json" <<'PYTHON'
import json, sys
json.dump({"type": "service_account", "project_id": "test", "private_key_id": "1", "private_key": open(sys.argv[1]).read(),
           "client_email": "reader@test.iam.gserviceaccount.com", "client_id": "1", "token_uri": f"http://localhost:{sys.argv[2]}/token"}, sys.stdout)
PYTHON
cd "$dir/home"
bwrap --dev-bind / / --ro-bind "$dir/authorities.pem" "$(realpath "$authorities")" --chdir "$PWD" -- \
    env -i HOME="$PWD" TMPDIR="$PWD" PATH=/usr/bin:/bin LD_LIBRARY_PATH="${LD_LIBRARY_PATH:-}" POND_VAULT=off POND_DUCKDB_EXTENSIONS="$dir/extensions" \
    timeout 100 "$dir/check" "$rest" "$(port 9443)" "$(<"$dir/port")" "$PWD/key.json"
