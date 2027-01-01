"""Loopback-only connector fixtures. Run from native/ after building the DuckDB adapter."""

import http.server
import json
import os
from pathlib import Path
import socket
import socketserver
import ssl
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse


def write_numbers_json(path):
    path.write_text('[{"number":7},{"number":8}]')


def write_orders_parquet(path, db):
    target = str(path).replace("'", "''")
    db(f"COPY (SELECT i, i*2 AS revenue FROM range(10) t(i)) TO '{target}' "
       "(FORMAT parquet, FIELD_IDS {i:1, revenue:2});")


def iceberg(root, db, url):
    """One Iceberg v2 snapshot with real Avro manifests and a Parquet data file."""
    location = url + "/data"
    schema = {
        "type": "struct", "schema-id": 0,
        "fields": [{"id": n, "name": name, "required": False, "type": "long"}
                   for n, name in enumerate(["i", "revenue"], 1)],
    }
    spec = [{"source-id": 1, "field-id": 1000, "name": "p", "transform": "bucket[1]"}]
    write_orders_parquet(root / "data/orders.parquet", db)
    size = (root / "data/orders.parquet").stat().st_size
    db(f"""
        LOAD avro;
        COPY (SELECT 1::INTEGER AS status, 1::BIGINT AS snapshot_id, 1::BIGINT AS sequence_number,
          1::BIGINT AS file_sequence_number, {{content:0::INTEGER, file_path:'{location}/orders.parquet',
          file_format:'PARQUET', partition:{{p:0::INTEGER}}, record_count:10::BIGINT,
          file_size_in_bytes:{size}::BIGINT}} AS data_file) TO 'data/manifest.avro'
          (FORMAT avro, FIELD_IDS {{status:0, snapshot_id:1, sequence_number:3, file_sequence_number:4,
          data_file:{{__duckdb_field_id:2, content:134, file_path:100, file_format:101,
          partition:{{__duckdb_field_id:102, p:1000}}, record_count:103, file_size_in_bytes:104}}}},
          METADATA {{'schema':'{json.dumps(schema)}', 'partition-spec':'{json.dumps(spec)}',
          'partition-spec-id':'0', 'format-version':'2', 'content':'data'}});
    """)
    length = (root / "data/manifest.avro").stat().st_size
    db(f"""
        LOAD avro;
        COPY (SELECT '{location}/manifest.avro' AS manifest_path, {length}::BIGINT AS manifest_length,
          0 AS partition_spec_id, 0 AS content, 1::BIGINT AS sequence_number, 1::BIGINT AS min_sequence_number,
          1::BIGINT AS added_snapshot_id, 1 AS added_files_count, 0 AS existing_files_count,
          0 AS deleted_files_count, 10::BIGINT AS added_rows_count, 0::BIGINT AS existing_rows_count,
          0::BIGINT AS deleted_rows_count) TO 'data/snapshot.avro' (FORMAT avro, FIELD_IDS
          {{manifest_path:500, manifest_length:501, partition_spec_id:502, content:517,
          sequence_number:515, min_sequence_number:516, added_snapshot_id:503, added_files_count:504,
          existing_files_count:505, deleted_files_count:506, added_rows_count:512,
          existing_rows_count:513, deleted_rows_count:514}});
    """)
    stamp = 1710000000000
    metadata = {
        "format-version": 2, "table-uuid": "11111111-1111-1111-1111-111111111111",
        "location": location, "last-updated-ms": stamp, "last-sequence-number": 1,
        "last-column-id": 2, "schemas": [schema], "current-schema-id": 0, "default-spec-id": 0,
        "partition-specs": [{"spec-id": 0, "fields": spec}], "last-partition-id": 1000,
        "sort-orders": [{"order-id": 0, "fields": []}], "default-sort-order-id": 0,
        "properties": {}, "current-snapshot-id": 1,
        "snapshots": [{"snapshot-id": 1, "timestamp-ms": stamp, "sequence-number": 1,
                       "manifest-list": location + "/snapshot.avro", "schema-id": 0,
                       "summary": {"operation": "append", "total-records": "10", "total-data-files": "1"}}],
        "snapshot-log": [{"timestamp-ms": stamp, "snapshot-id": 1}], "metadata-log": [],
        "refs": {"main": {"snapshot-id": 1, "type": "branch"}},
    }
    return {
        "/v1/config": {"defaults": {}, "overrides": {}},
        "/v1/oauth/tokens": {"token_type": "bearer", "expires_in": 1},
        "/v1/namespaces": {"namespaces": [["sales"]]},
        "/v1/namespaces/sales/tables": {"identifiers": [{"namespace": ["sales"], "name": "orders"}]},
        "/v1/namespaces/sales/tables/orders": {
            "metadata-location": location + "/ice.metadata.json", "metadata": metadata, "config": {},
        },
    }


class UnexpectedProxy(socketserver.BaseRequestHandler):
    def handle(self):
        self.server.hit.set()  # Close without reading any headers or body.


class Server(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass  # never print authorization or signed request material

    def handle(self):
        try:
            super().handle()
        except (BrokenPipeError, ConnectionResetError):
            pass  # client cancelled or rejected the self-signed certificate

    def do_GET(self):
        path = urllib.parse.urlsplit(self.path).path
        header = self.headers.get("Authorization", "")
        auth = header.partition(" ")[0]
        self.server.seen.add((path, auth))
        if path.startswith("/shared.duckdb"):
            self.server.shared.append((path, auth))
        if path in ("/changed.duckdb", "/expires.duckdb"):
            if self.command == "HEAD":
                self.server.heads[path] = self.server.heads.get(path, 0) + 1
            if self.server.heads.get(path, 0) > 1:
                if path == "/expires.duckdb":
                    self.send_error(403)
                    return
                self.server.files[path] = self.server.files["/new.duckdb"]
        if path == "/v1/oauth/tokens":
            self.server.issued += 1
            self.server.catalog[path]["access_token"] = "issued" if self.server.issued == 1 else "renewed"
        if (path == "/v1/oauth/current" or header == "Bearer current-grant") and self.server.reply_file.exists():
            # A gateway can revoke a grant before the token expires. In
            # particular, an empty response carries no diagnostic text.
            code = int(self.server.reply_file.read_text())
            self.server.replies.setdefault(code, []).append((self.command, path))
            self.send_response(code)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        if path == "/v1/oauth/slow":
            time.sleep(0.4)
            self.server.catalog[path] = {"token_type": "bearer", "expires_in": 3600, "access_token": "slow-grant"}
        if path == "/v1/oauth/current":
            self.server.catalog[path] = {"token_type": "bearer", "expires_in": 3600, "access_token": "current-grant"}
        if path == "/v1/oauth/limited":
            self.server.limited += 1
            if self.server.limited > 1:
                self.send_error(403)
                return
            # Long enough to connect in a sanitized build on a busy machine.
            self.server.catalog[path] = {"token_type": "bearer", "expires_in": 4, "access_token": "short-grant"}
        if header == "Bearer short-grant" and path == "/v1/config":
            if self.server.short_config:
                self.send_error(403)
                return
            self.server.short_config = True
        if header == "Bearer renewed":
            self.server.seen.add((path, "renewed"))
        if path == "/v1/config" and header == "Bearer issued":
            self.server.seen.add((path, "oauth"))
        if path == "/v1/config" and header == "Bearer localfixture":
            self.server.seen.add((path, "explicit"))
        if path == "/denied.duckdb" or (path in ("/private.duckdb", "/private.duckdb.wal") and header != "Bearer localfixture"):
            self.send_error(403)
            return
        if path.startswith(("/test-bucket/reports/", "/my-container/reports/")):
            version = "2023-11-03" if path.startswith("/my-container/") else None
            required = "Bearer localfixture" if "/private." in path else ""
            if self.headers.get("x-ms-version") != version or header != required:
                self.send_error(403)
                return
        if path == "/test-bucket/data.parquet" and (auth != "AWS4-HMAC-SHA256" or
                self.headers.get("X-Amz-Security-Token") != "session-key"):
            self.send_error(403)
            return
        if path == "/slow.duckdb":
            time.sleep(0.4)
        if path in self.server.catalog:
            content = json.dumps(self.server.catalog[path]).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
        elif path in self.server.files:
            content = self.server.files[path].read_bytes()
            if self.headers.get("Range"):
                start, end = self.headers["Range"].removeprefix("bytes=").split("-")
                first, last = int(start), min(int(end) if end else len(content) - 1, len(content) - 1)
                self.send_response(206)
                self.send_header("Content-Range", f"bytes {first}-{last}/{len(content)}")
                content = content[first:last + 1]
            else:
                self.send_response(200)
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("ETag", '"pondfixture"')
        else:
            self.send_error(404)
            return
        self.send_header("Content-Length", str(len(content)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(content)

    do_HEAD = do_GET
    do_POST = do_GET


def run(root, runner=None):
    extensions = Path(os.getenv("POND_DUCKDB_EXTENSIONS", ".blood/extensions")).resolve()
    env = {"TMPDIR": str(root), "HOME": str(root), "PATH": os.environ["PATH"],
           "POND_DUCKDB_EXTENSIONS": str(extensions)}
    for name in ("LD_LIBRARY_PATH", "DYLD_LIBRARY_PATH"):
        if name in os.environ:
            env[name] = os.environ[name]
    duckdb = os.getenv("POND_DUCKDB_CLI", "duckdb")
    version = subprocess.check_output([duckdb, "--version"], env=env, text=True, timeout=10)
    if not version.startswith("v2.0.1 "):
        raise RuntimeError("Set POND_DUCKDB_CLI to a DuckDB v2.0.1 CLI matching the signed extensions.")
    if runner is None:
        binary = root / "check"
        runtime = ["-lstdc++"]
        if sys.platform == "darwin":
            runtime = ["-lc++", "-liconv", "-framework", "Security", "-framework", "CoreFoundation"]
        subprocess.run([os.getenv("CC", "clang"), "-std=c23", "-DDUCKDB_API_ALLOW_DEPRECATED=0",
                        "-Wall", "-Wextra", "-Werror", "tests/remote.c", "app/remote.c", "app/vault.c", "app/duck.c", "app/export.c",
                        "-pthread", "-L.blood", "-lpondduck", *runtime, "-lduckdb", "-larchive",
                        "-lexpat", "-lz", "-lm", "-o", binary], check=True)
        runner = [binary]
    setup = ("SET threads=2; SET autoinstall_known_extensions=false; SET autoload_known_extensions=false; "
             "SET extension_directories=['" + str(extensions).replace("'", "''") + "'];")
    cli = [duckdb, "-no-agent", "-init", os.devnull, "-bail", "-csv", "-cmd", setup]

    def db(sql):
        subprocess.run(cli, cwd=root, env=env, input=sql, text=True, check=True, timeout=20)

    with http.server.ThreadingHTTPServer(("127.0.0.1", 0), Server) as server, \
            http.server.ThreadingHTTPServer(("127.0.0.1", 0), Server) as tls, \
            socketserver.TCPServer(("127.0.0.1", 0), UnexpectedProxy) as proxy:
        port = server.server_port
        (root / "data").mkdir()
        server.catalog = iceberg(root, db, f"http://127.0.0.1:{port}")
        db("""
            LOAD ducklake;
            ATTACH 'sales.duckdb' AS finance;
            CREATE TABLE finance.main.sales AS SELECT i,i*5 AS revenue FROM range(10) t(i);
            DETACH finance;
            ATTACH 'new.duckdb' AS updated;
            CREATE TABLE updated.main.news AS SELECT 23 AS revision;
            DETACH updated;
            ATTACH 'ducklake:lake.ducklake' AS lake (DATA_INLINING_ROW_LIMIT 0);
            CREATE TABLE lake.main.items AS SELECT i,i*5 AS revenue FROM range(10) t(i);
            DETACH lake;
        """)
        (root / "data/numbers.csv").write_text("number\n7\n8\n")
        write_numbers_json(root / "data/numbers.json")
        files = {"/" + p.relative_to(root).as_posix(): p for d in ["data", "lake.ducklake.files"]
                 for p in (root / d).rglob("*") if p.is_file()}
        files["/test-bucket/data.parquet"] = root / "data/orders.parquet"
        files["/test-bucket/public.duckdb"] = root / "sales.duckdb"
        for location in ["test-bucket", "my-container"]:
            for visibility in ["public", "private"]:
                files[f"/{location}/reports/{visibility}.duckdb"] = root / "sales.duckdb"
        for name in ["sales", "private", "shared", "slow", "changed", "expires"]:
            files[f"/{name}.duckdb"] = root / "sales.duckdb"
        files["/new.duckdb"] = root / "new.duckdb"
        server.heads = {}
        server.shared = []
        files["/lake.ducklake"] = root / "lake.ducklake"
        files["/proxy-path/https/files.example.com/data.csv"] = root / "data/numbers.csv"
        server.files = tls.files = files
        server.seen = tls.seen = set()
        proxy.hit = threading.Event()
        server.issued = 0
        server.limited = 0
        server.short_config = False
        server.reply_file = root / "catalog-reply"
        server.replies = {}
        tls.catalog = {}
        subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
                        "-subj", "/CN=127.0.0.1", "-keyout", "key", "-out", "cert"],
                       cwd=root, env=env, check=True, stderr=subprocess.DEVNULL)
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(root / "cert", root / "key")
        tls.socket = ctx.wrap_socket(tls.socket, server_side=True)
        for listener in [server, tls, proxy]:
            threading.Thread(target=listener.serve_forever, daemon=True).start()
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            qp = sock.getsockname()[1]
        uri = f"quack:127.0.0.1:{qp}"
        with subprocess.Popen(cli, cwd=root, env=env, stdin=subprocess.PIPE,
                              stdout=subprocess.DEVNULL, text=True) as quack:
            quack.stdin.write(f"""
                LOAD httpfs; LOAD quack;
                CREATE TABLE items AS SELECT i, i*5 AS revenue FROM range(10) t(i);
                CALL quack_serve('{uri}', token='localfixture', disable_ssl=true, allow_other_hostname=true);
            """)
            quack.stdin.flush()
            try:
                for _ in range(100):
                    if quack.poll() is not None:
                        raise RuntimeError("Quack stopped during startup")
                    try:
                        with socket.create_connection(("127.0.0.1", qp), timeout=0.1):
                            break
                    except OSError:
                        time.sleep(0.05)
                else:
                    raise RuntimeError("Quack server failed to start")
                # The proxy and identities are intentionally unusable. Public
                # reads must stay anonymous and only session input may sign.
                direct = dict(env, AWS_ACCESS_KEY_ID="ambient-id", AWS_SECRET_ACCESS_KEY="ambient-key",
                              AWS_SESSION_TOKEN="ambient-session", AZURE_STORAGE_ACCOUNT="ambientacct",
                              AZURE_STORAGE_KEY="ambient-key", GOOGLE_APPLICATION_CREDENTIALS=str(root / "missing.json"))
                for name in ("http_proxy", "https_proxy", "all_proxy", "no_proxy"):
                    value = "" if name == "no_proxy" else f"http://127.0.0.1:{proxy.server_address[1]}"
                    direct[name] = direct[name.upper()] = value
                subprocess.run([*runner, str(port), str(tls.server_port), str(qp)],
                               cwd=root, env=direct, timeout=90, check=True)
            finally:
                if quack.poll() is None:
                    quack.stdin.write(f"CALL quack_stop('{uri}');\n")
                    quack.stdin.close()
                server.shutdown()
                tls.shutdown()
                proxy.shutdown()
                assert not proxy.hit.is_set(), "A connector used an ambient proxy"
            assert quack.wait(timeout=10) == 0
        for auth in ["", "explicit", "oauth", "AWS4-HMAC-SHA256"]:
            assert ("/v1/config", auth) in server.seen, auth
        assert ("/v1/oauth/tokens", "Basic") in server.seen
        assert server.issued >= 2 and any(auth == "renewed" for _, auth in server.seen)
        assert server.limited == 2 and server.short_config, "Expected exactly one rejected OAuth renewal"
        assert set(server.replies) == {401, 403, 404, 500}
        assert server.replies[403] == [("GET", "/v1/namespaces")]
        assert server.replies[401] == [("GET", "/v1/namespaces"), ("POST", "/v1/oauth/current")]
        assert server.replies[404] == [("GET", "/v1/namespaces")]
        assert (root / "remote.csv").read_text().splitlines() == ["total", "225"]
        assert ("/test-bucket/data.parquet", "AWS4-HMAC-SHA256") in server.seen
        assert ("/test-bucket/public.duckdb", "") in server.seen
        for location in ["test-bucket", "my-container"]:
            assert (f"/{location}/reports/public.duckdb", "") in server.seen
            assert (f"/{location}/reports/private.duckdb", "") in server.seen
            assert (f"/{location}/reports/private.duckdb", "Bearer") in server.seen
        assert ("/private.duckdb", "Bearer") in server.seen
        for path in ["/shared.duckdb", "/shared.duckdb.wal"]:
            sent = [auth for name, auth in server.shared if name == path]
            first = sent.index("")
            assert first and set(sent[:first]) == {"Bearer"} and set(sent[first:]) == {""}, (path, sent)
        assert server.heads["/changed.duckdb"] >= 2
        assert server.heads["/expires.duckdb"] >= 2 and ("/expires.duckdb", "Bearer") in server.seen
        assert ("/proxy-path/https/files.example.com/data.csv", "") in server.seen
        assert ("/slow.duckdb", "") in server.seen
        assert any(p.startswith("/lake.ducklake.files/") for p, _ in server.seen)
        assert not any(a and p.startswith("/proxy-path/") for p, a in server.seen)
        workspace = (root / "workspace.duckdb").read_bytes()
        assert not any(marker in workspace for marker in [
            b"localfixture", b"session-key", b"fakekey", b"ambient-", b"current-grant",
        ])
        assert not (root / ".duckdb/stored_secrets").exists()
        print("Verified loopback HTTP(S), path proxy, S3, GCS and Azure REST, Iceberg REST, DuckLake and Quack")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="pond-remote-", dir=os.environ["TMPDIR"]) as temp:
        run(Path(temp).resolve())
