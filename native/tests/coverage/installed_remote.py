"""Private installed Linux connector runs. Emit observations, never raw HTTP or private input."""

import base64
from contextlib import ExitStack, contextmanager
import csv
import ctypes
import fcntl
import hashlib
import hmac
import http.client
import http.server
from io import BytesIO
from itertools import groupby
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import socket
import ssl
import struct
import subprocess
import sys
import threading
import time
import urllib.parse

HOSTS = [
    "localhost", "files.test", "mismatch.test", "catalog.test", "second.test", "data.test", "proxy.test",
    "quack.test", "s3.test", "test-bucket.s3.amazonaws.com", "s3.amazonaws.com",
    "test-bucket.s3.us-east-1.amazonaws.com", "test-bucket.s3.us-west-2.amazonaws.com",
    "s3.us-west-2.amazonaws.com", "s3.us-east-1.amazonaws.com", "storage.googleapis.com",
    "sampleacct.blob.core.windows.net", "otheracct.blob.core.windows.net",
    "glue.us-east-1.amazonaws.com", "s3tables.us-east-1.amazonaws.com",
]
LEGACY_CLI = "e7d04a9ca6ef1b4cadb0fff5dad19b1995915e5881b91f861fc60b9d7564503b"
LEGACY_EXTENSION = "1633c910a2d7d2779878e5c77e1ddd07091ea5c1dc6a38192e70e70395774f4a"
LEGACY_HTTPFS = "5bbd48f552870be4353c5ffb5eea58c7e430a6f469e557c281708dbc6b33aef1"


def cli_args(cli, work):
    extensions = "','".join(str(work / name).replace("'", "''") for name in ("archive/bin/extensions", "connectors"))
    setup = ("SET threads=2; SET autoinstall_known_extensions=false; SET autoload_known_extensions=false; "
             f"SET extension_directories=['{extensions}'];")
    return [cli, "-no-agent", "-init", os.devnull, "-bail", "-csv", "-cmd", setup]


CONNECTORS = ("iceberg", "ducklake", "quack", "motherduck")
PLATFORM = "v2.0.1/linux_amd64"


def connectors(work):
    # The app downloads these on first use. Offline tests start from a user who
    # already has them, with the same pinned bytes.
    native = Path(__file__).resolve().parents[2]
    pins = dict(reversed(line.split()) for line in (native / "duck-extensions.sha256").read_text().splitlines())
    folder = work / "connectors" / PLATFORM
    folder.mkdir(parents=True)
    for name in CONNECTORS:
        file = name + ".duckdb_extension"
        shutil.copy(Path(os.getenv("POND_CONNECTORS") or native / ".blood/extensions") / PLATFORM / file, folder / file)
        with (folder / file).open("rb") as stream:
            assert hashlib.file_digest(stream, "sha256").hexdigest() == pins["linux_amd64/" + file], name


def prepare(work, cli):
    # Outside bwrap. DuckDB is the independently installed, version-checked
    # fixture writer. No real account, DNS lookups or download is required.
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    from remote import iceberg, write_numbers_json

    connectors(work)
    root = work / "fixtures"
    (root / "data").mkdir(parents=True)
    env = {"PATH": "/usr/bin:/bin", "HOME": str(work), "TMPDIR": str(work / "tmp")}
    (work / "remote-hosts").write_text("127.0.0.1 " + " ".join(HOSTS) + "\n")
    (work / "remote-nsswitch").write_text("hosts: files\npasswd: files\ngroup: files\n")
    # Deliberately leave one resolvable origin out of the certificate.
    sans = "subjectAltName=IP:127.0.0.1," + ",".join("DNS:" + name for name in HOSTS if name != "mismatch.test")
    subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
                    "-subj", "/CN=files.test", "-addext", sans, "-keyout", "remote.key",
                    "-out", "remote-ca.pem"], env=env, cwd=work, check=True, stderr=subprocess.DEVNULL)
    (work / "remote.key").chmod(0o600)

    def db(sql):
        subprocess.run(cli_args(cli, work), cwd=root, env=env, input=sql, text=True, check=True,
                       stdout=subprocess.DEVNULL, timeout=25)

    catalog = iceberg(root, db, "https://data.test")
    (root / "catalog.json").write_text(json.dumps(catalog))
    db("""
        LOAD ducklake;
        ATTACH 'sales.duckdb' AS finance;
        CREATE TABLE finance.main.sales AS SELECT i,i*5 AS revenue FROM range(10) t(i);
        CREATE SCHEMA finance.audit;
        CREATE TABLE finance.audit.changes AS SELECT 17 AS revision;
        DETACH finance;
        ATTACH 'ducklake:lake.ducklake' AS lake (DATA_INLINING_ROW_LIMIT 0);
        CREATE TABLE lake.main.items AS SELECT i,i*5 AS revenue FROM range(10) t(i);
        DETACH lake;
    """)
    shutil.copyfile(root / "sales.duckdb", root / "updated.duckdb")
    db("ATTACH 'updated.duckdb' AS finance; CREATE TABLE finance.audit.news AS SELECT 23 AS revision; "
       "DETACH finance;")
    (root / "data/numbers.csv").write_text("number\n7\n8\n")
    write_numbers_json(root / "data/numbers.json")
    # Only the pinned compatibility cases require already-provisioned
    # legacy binaries. Never scan a profile or fetch a replacement.
    cases = json.loads((work / "request.json").read_bytes())["x11"]
    dependencies = []
    if "8993a13fdb226bdb" in cases:
        legacy = Path(os.getenv("DUCKDB_BINARY", ""))
        httpfs = Path.home() / ".duckdb/extensions/v1.5.2/linux_amd64/httpfs.duckdb_extension"
        dependencies.extend([(legacy, "remote-server-legacy", LEGACY_CLI),
                             (httpfs, "obsolete/httpfs.duckdb_extension", LEGACY_HTTPFS)])
    if any(case in cases for case in ("8993a13fdb226bdb", "duck.quack-core", "duck.quack-retry")):
        extension = Path(__file__).resolve().parents[3] / ".local-bin/quack.duckdb_extension"
        dependencies.append((extension, "obsolete/quack.duckdb_extension", LEGACY_EXTENSION))
    for path, name, expected in dependencies:
        if path.is_file():
            with path.open("rb") as stream:
                if hashlib.file_digest(stream, "sha256").hexdigest() == expected:
                    (work / name).parent.mkdir(exist_ok=True)
                    shutil.copy(path, work / name)


if __name__ == "__main__" and sys.argv[1:2] == ["--prepare"]:
    prepare(Path(sys.argv[2]).resolve(), sys.argv[3])
    sys.exit()


def private_https():
    # The real cloud adapters address fixed HTTPS origins on port 443.
    # Bind only a loopback listener in a new, empty network namespace.
    # Drop all its setup capabilities before starting any GUI process.
    assert len(Path("/proc/net/route").read_text().splitlines()) == 1
    assert Path.home() == Path.cwd().parent / "Offline User's 100%"
    uid, gid = os.getuid(), os.getgid()
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.unshare(0x10000000 | 0x40000000):  # CLONE_NEWUSER | CLONE_NEWNET
        raise OSError(ctypes.get_errno(), "Cannot isolate HTTPS fixture")
    Path("/proc/self/uid_map").write_text(f"{uid} {uid} 1\n")
    Path("/proc/self/setgroups").write_text("deny\n")
    Path("/proc/self/gid_map").write_text(f"{gid} {gid} 1\n")
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as device:
        fcntl.ioctl(device.fileno(), 0x8914, struct.pack("16sH22x", b"lo", 1))  # SIOCSIFFLAGS, IFF_UP
    listener = socket.socket()
    listener.bind(("127.0.0.1", 443))
    if libc.capset(struct.pack("Ii", 0x20080522, 0), bytes(24)):
        raise OSError(ctypes.get_errno(), "Cannot drop namespace setup capabilities")
    assert all(int(line.split()[1], 16) == 0 for line in Path("/proc/self/status").read_text().splitlines()
               if line.startswith(("CapEff:", "CapPrm:", "CapAmb:", "CapInh:")))
    return listener


if __name__ == "__main__":
    HTTPS = private_https()


# The runtime-only modules depend on an active private desktop and AT-SPI bus.
from installed_evidence import MODE, REQUEST, installed_process, mapped_driver, screenshot  # noqa: E402
from installed_grid import GridApp, WaylandPointer, bounds, coords, focused, point, press  # noqa: E402
from installed_sql import SqlApp, click, digest, labels  # noqa: E402
from workspace import (  # noqa: E402
    Atspi, EDITOR, FOLDER, STATE, X11, active, clipboard_text, keys, kill_apps, locked,
    persisted, run, until, workspace,
)
from gi.repository import Gio  # noqa: E402

ROOT = Path.cwd()
WORK = ROOT.parent
FIXTURES = WORK / "fixtures"
PLUGINS = Path(os.environ["XDG_DATA_HOME"]) / "pondpilot/extensions"
LOCAL = ROOT / "Local.sql"
SEED = ROOT / "Remote.sql"
IDS = ROOT / "ids.csv"
SALES = ROOT / "sales.csv"
TEST = "Test connection"
SEARCH = "Search databases, schemas and tables"
NAMES = {
    "url": "https://files.example.com/orders.duckdb", "alias": "Name for SQL queries",
    "account": "Account name, 3–24 lowercase letters or digits", "region": "us-east-1",
    "endpoint": "minio.example.com:9000", "lake": "s3://bucket/catalog.ducklake",
    "directory": "Defaults to the catalog URL plus .files/", "warehouse": "Warehouse name or location",
    "rest": "https://catalog.example.com", "storage": "s3://bucket/warehouse/",
    "glue": "AWS account ID or catalog name", "arn": "arn:aws:s3tables:us-east-1:…",
    "quack": "quack:localhost:9494", "proxy": "https://proxy.example.com", "search": SEARCH,
}
CONNECTION_ERRORS = (
    "Access denied.", "Cannot reach the server.", "Connection timed out.", "That name or database",
    "A signed DuckDB", "Could not download", "Iceberg support", "DuckLake support", "Quack support", "TLS verification", "File missing", "Operation cancelled.", "Cleanup incomplete.",
    "Access is restricted.", "Check the data directory.", "Connection failed.", "Quack request failed.",
)
NOTICES = (
    *CONNECTION_ERRORS,
    "Connection test passed", "Disconnected.", "Catalog refreshed.", "Connected. Tables", "Enter ",
    "Use ", "Choose a different alias.", "That source is connected", "This alias is already saved.",
    "This name is already in use", "Check the Azure", "Connection cancelled.", "Remove credentials",
    "Review the connection settings.", "This alias is saved.", "Qualified name copied.", "Endpoint copied.",
    "Authenticated requests go directly", "Session only", "Private edits omitted", "Remove connection secrets",
)
CONTROLS = (
    TEST, "Connect", "Download and connect", "Reconnect", "Disconnect", "Refresh", "Cancel", "Close", "←  Back",
    "Direct", "Automatic", "Proxy", "Bearer", "Anonymous", "OAuth2", "AWS SigV4",
    "Server default", "No TLS (local)", "REST", "AWS Glue", "S3 Tables",
)
CENSORED = ("Bearer token", "Google Cloud access token", "Azure Storage access token",
            "Quack token", "MotherDuck token", "Client ID", "Client secret",
            "Access key ID", "Secret access key", "AWS session token (optional)")


class Service:
    """All request details retained beyond a handler are fixed public categories."""

    def __init__(self, mode):
        self.mode = mode
        self.requests = []
        self.handshakes = []
        self.reflected = 0
        self.lock = threading.Lock()
        self.catalog = json.loads((FIXTURES / "catalog.json").read_bytes())
        self.files = {"/" + p.relative_to(FIXTURES).as_posix(): p
                      for sub in ("data", "lake.ducklake.files")
                      for p in (FIXTURES / sub).rglob("*") if p.is_file()}
        self.files["/test-bucket/data.parquet"] = FIXTURES / "data/orders.parquet"
        self.files["/lake.ducklake"] = FIXTURES / "lake.ducklake"
        for bucket in ("test-bucket", "my-container"):
            for visibility in ("public", "private"):
                self.files[f"/{bucket}/reports/{visibility}.duckdb"] = FIXTURES / "sales.duckdb"
        for name in ("sales", "private", "public", "fallback"):
            self.files[f"/{name}.duckdb"] = FIXTURES / "sales.duckdb"
        self.policy = "online"
        self.gate = threading.Event()
        self.pending = threading.Event()
        self.completed = threading.Event()
        self.gate.set()
        self.markers = []
        self.rotate()
        self.oauth = []
        self.expired = 0
        self.backend = None
        self.issues = 0

    def token(self):
        value = secrets.token_hex(16)
        self.markers.append(value)
        return value

    def rotate(self):
        self.current = {name: self.token() for name in ("id", "secret", "session", "other")}
        pair = self.current["id"] + ":" + self.current["secret"]
        self.markers.append(base64.b64encode(pair.encode()).decode())

    def log(self, *row):
        with self.lock:
            self.requests.append(row)

    def drain(self):
        with self.lock:
            rows, self.requests = self.requests, []
        return rows

    def set(self, policy):
        self.policy = policy
        if policy in ("delay", "pending", "timeout"):
            self.pending.clear()
            self.completed.clear()
            self.gate.clear()
        elif policy == "rotate":
            self.rotate()
            self.expired = len(self.oauth)
            self.policy = "online"
        elif policy == "updated":
            self.files["/sales.duckdb"] = FIXTURES / "updated.duckdb"
            self.policy = "online"
        if self.policy not in ("delay", "pending", "timeout"):
            self.gate.set()

    def signed_request(self, request, auth):
        # Only the bodyless GET and HEAD requests used by these fixtures are
        # supported. Verify the request with the synthetic secret so a wrong
        # signing key cannot pass by sending the right ID and session header.
        match = re.fullmatch(
            r"AWS4-HMAC-SHA256 Credential=([a-z0-9]+)/(\d{8})/([a-z0-9-]+)/([a-z0-9-]+)/aws4_request,"
            r"\s*SignedHeaders=([a-z0-9;-]+),\s*Signature=([a-f0-9]{64})", auth)
        if not match or match[1] != self.current["id"] or request.command not in ("GET", "HEAD"):
            return "unexpected"
        _, date, region, service, names, signature = match.groups()
        empty = hashlib.sha256(b"").hexdigest()
        headers = request.headers
        expected = {"host", "x-amz-content-sha256", "x-amz-date", "x-amz-security-token"}
        if "x-iceberg-access-delegation" in headers:
            expected.add("x-iceberg-access-delegation")
        stamp = headers.get("x-amz-date", "")
        if (names.split(";") != sorted(expected) or headers.get("x-amz-content-sha256") != empty
                or headers.get("x-amz-security-token") != self.current["session"]
                or not re.fullmatch(date + r"T\d{6}Z", stamp)):
            return "unexpected"
        target = urllib.parse.urlsplit(request.path)
        params = sorted(urllib.parse.parse_qsl(target.query, keep_blank_values=True))
        query = urllib.parse.urlencode(params, quote_via=urllib.parse.quote)
        signed = "".join(name + ":" + headers.get(name, "").strip() + "\n" for name in names.split(";"))
        canonical = "\n".join([request.command, target.path, query, signed, names, empty])
        scope = [date, region, service, "aws4_request"]
        message = "\n".join(["AWS4-HMAC-SHA256", stamp, "/".join(scope),
                              hashlib.sha256(canonical.encode()).hexdigest()])
        key = ("AWS4" + self.current["secret"]).encode()
        for value in scope:
            key = hmac.digest(key, value.encode(), "sha256")
        if not hmac.compare_digest(signature, hmac.digest(key, message.encode(), "sha256").hex()):
            return "unexpected"
        return "signed-" + region + "-" + service

    def identity(self, request):
        auth = request.headers.get("Authorization", "")
        if not auth:
            return "anonymous" if "X-Amz-Security-Token" not in request.headers else "unexpected"
        pair = self.current["id"] + ":" + self.current["secret"]
        if auth == "Basic " + base64.b64encode(pair.encode()).decode():
            return "oauth-client"
        if auth == "Bearer " + self.current["secret"]:
            return "bearer"
        if auth == "Bearer " + self.current["other"]:
            return "secondary"
        if len(self.oauth) > self.expired and auth == "Bearer " + self.oauth[-1]:
            return "renewed" if len(self.oauth) > 1 else "issued"
        if auth.startswith("AWS4-HMAC-SHA256 "):
            return self.signed_request(request, auth)
        return "unexpected"

    def authorized(self, host, path, identity):
        if host == "data.test" or host == "proxy.test":
            return identity == "anonymous"
        if host == "second.test":
            return identity == "secondary"
        if host == "catalog.test":
            if path == "/v1/oauth/tokens":
                return identity == "oauth-client"
            if self.mode == "iceberg-oauth2":
                return identity in ("issued", "renewed")
            if self.mode == "iceberg-sigv4":
                return identity == "signed-us-east-1-execute-api"
            if self.mode == "iceberg-bearer":
                return identity == "bearer"
        if host == "glue.us-east-1.amazonaws.com":
            return identity == "signed-us-east-1-glue"
        if host == "s3tables.us-east-1.amazonaws.com":
            return identity == "signed-us-east-1-s3tables"
        if self.mode in ("s3-custom", "ducklake-s3") or (self.mode == "httpfs" and host == "s3.test"):
            return identity == "signed-us-east-1-s3"
        if self.mode == "s3-signed":
            return identity == "signed-us-west-2-s3"
        if path.removesuffix(".wal").endswith("/private.duckdb") or self.mode == "ducklake-bearer":
            return identity == "bearer"
        return identity == "anonymous"


class FixtureHTTP(http.server.ThreadingHTTPServer):
    def handle_error(self, request, client_address):
        self.service.issues += 1  # No HTTP headers, request bodies or secrets in exceptions.


class Request(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def handle(self):
        try:
            super().handle()
        except (BrokenPipeError, ConnectionResetError, ssl.SSLEOFError):
            pass

    def do_GET(self):
        s = self.server.service
        tls = isinstance(self.connection, ssl.SSLSocket)
        host = self.headers.get("Host", "").partition(":")[0]
        if host not in HOSTS + ["127.0.0.1"]:
            host = "unknown"
        raw = urllib.parse.urlsplit(self.path)
        if not clean(s, self.path) or raw.fragment or raw.netloc:
            s.issues += 1
        path = raw.path
        azure = host.endswith(".blob.core.windows.net")
        version = self.headers.get("x-ms-version")
        if host == "proxy.test":
            if not path.startswith("/proxy-path/https/files.test/") or raw.query:
                s.issues += 1
            path = path.removeprefix("/proxy-path/https/files.test")
        if host == "s3.test":
            path = path.replace("/test-bucket/lake.ducklake", "/lake.ducklake", 1)
        if host in ("glue.us-east-1.amazonaws.com", "s3tables.us-east-1.amazonaws.com"):
            path = path.removeprefix("/iceberg")
        identity = s.identity(self)
        wal = path.endswith(".wal") and path[:-4] in s.files
        resource = path if path in s.catalog or path in s.files or wal or path == "/quack" else "unknown"
        if path.startswith("/lake.ducklake.files/") and path in s.files:
            resource = "lake-data"
        body = self.rfile.read(int(self.headers.get("Content-Length", "0")))
        code = 200
        content = b""
        mime = "application/octet-stream"
        policy = s.policy
        # Let the ordinary metadata HEAD finish. Block the actual data GET
        # so the pending-button test observes exactly one attempted read.
        if policy == "pending" and self.command == "HEAD":
            policy = "online"
        if policy in ("delay", "pending", "timeout"):
            if policy == "timeout":
                s.policy = "online"
            s.pending.set()
            s.gate.wait(11 if policy == "timeout" else 15)
        if policy == "reflect" and identity == "bearer":
            # Exercise a server which echoes authorization in an error,
            # including the status text on the metadata-only HEAD request.
            content = json.dumps({"message": "Rejected Bearer " + s.current["secret"]}).encode()
            mime = "application/json"
            code = 403
        elif policy in ("denied", "offline", "pending", "expired") or (
                policy == "refuse-renewal" and path == "/v1/oauth/tokens"):
            code = 403
        elif host == "files.test" and path.startswith("/fallback.duckdb"):
            code = 502
        elif host == "unknown" or (azure and version != "2023-11-03"):
            code = 403
        elif path == "/quack" and s.backend:
            # Terminate the private test TLS connection and forward only to
            # the pinned CLI's loopback listener, with no HTTP proxy resolution.
            client = http.client.HTTPConnection("127.0.0.1", s.backend, timeout=10)
            try:
                headers = {k: v for k, v in self.headers.items()
                           if k.lower() not in ("host", "connection", "content-length")}
                client.request(self.command, "/quack", body, headers)
                reply = client.getresponse()
                code, content = reply.status, reply.read()
                mime = reply.getheader("Content-Type", mime)
            finally:
                client.close()
        elif not s.authorized(host, path, identity):
            code = 403
        elif path in s.catalog:
            if path == "/v1/oauth/tokens":
                s.oauth.append(s.token())
                s.catalog[path]["access_token"] = s.oauth[-1]
            content = json.dumps(s.catalog[path]).encode()
            mime = "application/json"
        elif path in s.files:
            content = s.files[path].read_bytes()
            if self.headers.get("Range"):
                first, last = self.headers["Range"].removeprefix("bytes=").split("-")
                start = int(first)
                end = min(int(last) if last else len(content) - 1, len(content) - 1)
                code = 206
                extent = f"bytes {start}-{end}/{len(content)}"
                content = content[start:end + 1]
        else:
            code = 404
        s.log("https" if tls else "http", host, self.command, resource, identity, code)
        if policy in ("delay", "pending", "timeout"):
            s.completed.set()
        if policy == "reflect" and identity == "bearer":
            self.send_response(code, "Forbidden " + s.current["secret"])
            s.reflected += 1
        else:
            self.send_response(code)
        self.send_header("Content-Type", mime)
        if code == 206:
            self.send_header("Content-Range", extent)
        if path in s.files:
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("ETag", '"' + s.files[path].name + '"')
        self.send_header("Content-Length", str(len(content)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(content)

    do_HEAD = do_GET
    do_POST = do_GET


@contextmanager
def servers():
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(WORK / "remote-ca.pem", WORK / "remote.key")
    with ExitStack() as stack:
        listeners = []
        for port in (18080, 443):
            listener = stack.enter_context(FixtureHTTP(("127.0.0.1", port), Request,
                                                        bind_and_activate=port != 443))
            if port == 443:
                listener.socket.close()
                listener.socket = HTTPS
                listener.server_activate()
                def handshake(sock, name, context):
                    # SNI is observed before trust evaluation. A rejected
                    # handshake must have no corresponding HTTP request.
                    listener.service.handshakes.append(name if name in HOSTS else "unknown")
                context.set_servername_callback(handshake)
                listener.socket = context.wrap_socket(listener.socket, server_side=True)
            threading.Thread(target=listener.serve_forever, daemon=True).start()
            stack.callback(listener.shutdown)
            listeners.append(listener)
        yield listeners


class Quack:
    """A separate DuckDB CLI server, isolated from the application."""
    def __init__(self, service, legacy):
        self.service, self.legacy = service, legacy
        self.process = None
        self.database = ROOT / "quack-server.duckdb" if legacy else None

    def start(self):
        s = self.service
        if self.legacy:
            cli = WORK / "remote-server-legacy"
            extension = WORK / "obsolete/quack.duckdb_extension"
            httpfs = WORK / "obsolete/httpfs.duckdb_extension"
            assert digest(cli) == LEGACY_CLI and digest(extension) == LEGACY_EXTENSION and digest(httpfs) == LEGACY_HTTPFS
            args = [cli, "-init", os.devnull, "-bail", "-csv"]
            setup = ("SET threads=2; SET autoinstall_known_extensions=false; SET autoload_known_extensions=false; "
                     f"LOAD '{httpfs}'; LOAD '{extension}';")
        else:
            cli = WORK / "remote-server"
            args = cli_args(cli, WORK)
            setup = "LOAD httpfs; LOAD quack;"
        version = subprocess.check_output([cli, "--version"], text=True, timeout=5).split()[0]
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            s.backend = sock.getsockname()[1]
        if self.legacy:
            # The pinned Playwright fixture listens on all interfaces. Only
            # loopback exists in this nested namespace, including on restart.
            assert socket.if_nameindex() == [(1, "lo")] and not self.database.exists()
            self.uri = f"quack:0.0.0.0:{s.backend}"
            uri = f"quack:localhost:{s.backend}"
            server_args = [*args, self.database]
            additional = ""
            options = "allow_other_hostname=>true"
        else:
            uri = self.uri = f"quack:127.0.0.1:{s.backend}"
            server_args = args
            additional = "CREATE TABLE items AS SELECT i,i*5 AS revenue FROM range(10) t(i);"
            options = "disable_ssl=true, allow_other_hostname=true"
        token = s.current["secret"]
        self.process = subprocess.Popen(server_args, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL,
                                        stderr=subprocess.DEVNULL, text=True)
        self.process.stdin.write(f"""
            {setup}
            {additional}
            CREATE TABLE IF NOT EXISTS quack_items(id INTEGER, name VARCHAR);
            DELETE FROM quack_items;
            INSERT INTO quack_items VALUES (1, 'alpha'), (2, 'beta');
            CALL quack_serve('{self.uri}', token='{token}', {options});
        """)
        self.process.stdin.flush()
        for _ in range(120):
            if self.process.poll() is not None:
                raise RuntimeError("Loopback Quack server failed")
            try:
                with socket.create_connection(("127.0.0.1", s.backend), timeout=0.1):
                    break
            except OSError:
                time.sleep(0.05)
        else:
            raise RuntimeError("Quack server startup timeout")
        probe = subprocess.run(args, input=f"{setup} ATTACH '{uri}' AS quack_remote "
                               f"(TOKEN '{token}', DISABLE_SSL true); "
                               "SELECT name FROM quack_remote.main.quack_items WHERE id = 2;",
                               text=True, capture_output=True, timeout=12)
        readiness = "ok" if probe.returncode == 0 else "probe-failed"
        if probe.returncode and self.legacy and "httpfs" in probe.stderr.lower():
            readiness = "legacy-httpfs-unavailable"
        evidence = dict(version=version, cli=digest(cli), pid=self.process.pid, code=probe.returncode,
                        readiness=readiness, beta=probe.stdout.strip().splitlines()[-1:] == ["beta"])
        if self.legacy:
            evidence.update(httpfs=digest(httpfs), quack=digest(extension))
        return evidence

    def stop(self):
        if self.process is None:
            return None
        process, self.process = self.process, None
        try:
            if process.poll() is None:
                process.stdin.write(f"CALL quack_stop('{self.uri}');\n")
                process.stdin.close()
            result = dict(code=process.wait(timeout=6), pid=process.pid)
        finally:
            if process.poll() is None:
                process.kill()
                process.wait()
            self.service.backend = None
            if self.database:
                self.database.unlink(missing_ok=True)
        if self.database:
            result["removed"] = not any(ROOT.glob(self.database.name + "*"))
        return result


def state_summary():
    db = workspace()
    items = db["remotes"]
    # Flat-file previews are opened explicitly. No wizard or consumer may
    # leave any other tabs open once we are back in the query editor.
    assert all(t["info"]["name"] in ("Remote", "Local") or t["info"]["kind"] == "file"
               for t in db["tabs"])
    return dict(sources=[s["alias"] for s in db["sources"]],
                remotes=items, active=active(db)["info"]["name"],
                previews=[t["info"]["id"] for t in db["tabs"] if t["info"]["kind"] == "file"],
                tabs=[dict(id=t["info"]["id"], name=t["info"]["name"],
                           runs=[hashlib.sha256(v["content"].encode()).hexdigest()
                                 for v in t["info"]["versions"] if v["kind"] == "run"],
                           defaults=t["info"]["defaults"], page=t["cache"]["offset"],
                           rows=t["cache"]["rows"], headers=t["cache"]["headers"])
                      for t in db["tabs"] if t["info"]["name"] in ("Remote", "Local")])


def controls(app):
    snapshot = app.snapshot()
    result = dict(buttons={}, private={}, visible=[])
    for node in app.live_nodes():
        name = snapshot.get(node.path)
        if not name:
            continue
        if name in CONTROLS and node.get_action_iface():
            node.clear_cache()
            flags = node.get_state_set()
            result["buttons"][name] = [flags.contains(Atspi.StateType.ENABLED),
                                       flags.contains(Atspi.StateType.SELECTED)]
        if name in CENSORED and node.get_text_iface():
            node.clear_cache()
            value = Atspi.Text.get_text(node, 0, -1)
            result["private"][name] = value if value in ("Empty", "Hidden") else "exposed"
        if (name in NAMES.values() or name in ("Saved connections", "Connected", "Offline", "main.sales",
                "audit.changes", "audit.news", "main.data", "main.items", "main.quack_items",
                "sales.orders", "No matching tables.", "No tables loaded.", "Saved preview",
                "Files & URLs", "Iceberg", "DuckLake", "Quack", "MotherDuck", "Add files",
                "Testing connection…",
                "Connecting…", "Disconnecting…", "Cancelling…", "Refreshing catalog…")
                or name.startswith(("●  Connected", "Direct HTTPS to ", "●   ", "○   ", *NOTICES))):
            result["visible"].append(name)
    return result


def clean(service, value):
    return not any(marker in value for marker in service.markers)


def private_clean(service):
    paths = [*FOLDER.rglob("*"), *ROOT.glob("*.log"), *(Path.home() / ".duckdb").rglob("*"),
             *(ROOT / "evidence").glob("*/values.csv")]
    scanned = 0
    for path in paths:
        if path.is_file():
            data = path.read_bytes()
            if any(marker.encode() in data for marker in service.markers):
                return False
            scanned += 1
    return scanned > 1 and not (Path.home() / ".duckdb/stored_secrets").exists()


def inputs_state(paths):
    return {p.name: digest(p) for p in [*paths, *sorted(FIXTURES.rglob("*"))] if p.is_file()}


def run_sql(app, sql):
    prior = active(workspace())["info"]
    app.edit(sql)
    editor = app.find(EDITOR, focused)
    entered = Atspi.Text.get_text(editor, 0, -1)
    target = click(app, "Run all")
    return prior, entered, target


def query(app, command, device):
    sql = command["sql"]
    prior, entered, target = run_sql(app, sql)

    def result():
        tab = active(workspace())
        if tab["sql"] == sql and tab["info"]["recent"] != prior["recent"] and tab["cache"]["headers"]:
            return tab

    tab = until("saved query result", result)
    app.find("Run all")
    live = app.view()
    if "widen" in command:
        app.pointer(device, dict(op="resize", row=0, col=1, delta=command["widen"]), live)
        persisted("resized column", lambda s: active(s)["cache"]["widths"] != tab["cache"]["widths"])
        live = app.view()
    return dict(target=target, sql=entered, tab=tab["info"]["id"], name=tab["info"]["name"],
                recent=str(tab["info"]["recent"]), headers=tab["cache"]["headers"],
                rows=tab["cache"]["rows"], grid=live["grid"],
                columns=[column["title"] for column in live["headers"]],
                rendered=[[row["index"], [cell["text"] for cell in row["cells"]]] for row in live["rows"]])


def reveal_field(app, name, usable=lambda n: n.get_text_iface()):
    node = app.find(name, usable)
    if X11:
        # The buttons stay below the scrolling fields.
        submit = app.find(lambda n: n in ("Connect", "Download and connect", "Reconnect", "Disconnect"))
        limit = bounds(submit)[1] - 56

        def visible(n):
            rect = bounds(n)
            return rect[3] > 0 and 112 < coords(rect)[1] < limit
        if not visible(node):
            # A clipped AT-SPI field can have a zero rectangle on either
            # side of the viewport. The authorization group is at the end.
            down = name in CENSORED or bounds(node)[1] > 600
            for direction in (down, not down):
                run("xdotool", "mousemove", "740", "440", "click", "--delay", "24", "--repeat", "16",
                    "5" if direction else "4")
                # A busy software renderer can take several frames to settle.
                deadline = time.monotonic() + 2
                while not visible(node) and time.monotonic() < deadline:
                    time.sleep(0.08)
                    node = app.find(name, usable)
                if visible(node):
                    break
            assert visible(node)
    return node


def paste_private(app, name, value):
    node = reveal_field(app, name)
    assert node.grab_focus()
    app.find(name, focused)
    with clipboard_text(value):
        keys("ctrl+a", "ctrl+v")
        app.text("Hidden", name)


def user_click(app, name):
    # Some popup rows are labelled by a text child instead of their container.
    node = app.find(name)
    if node.get_action_iface() and node.get_n_actions():
        return click(app, name)
    for _ in range(3):
        node = node.get_parent()
        if node and node.get_action_iface() and node.get_n_actions():
            assert node.do_action(0)
            return name
    raise ValueError("Action not exposed")


def action_where(app, label):
    def control():
        return next((n for n in app.live_nodes() if n.get_description() == label and
                     n.get_action_iface() and n.get_n_actions()), None)
    node = until("action by accessible description", control)
    actual = node.get_description()
    assert node.do_action(0)
    return actual


def check_mask(app, service):
    name = "Client secret"
    states = []

    def observe():
        node = app.find(name, lambda n: n.get_text_iface())
        node.clear_cache()
        value = Atspi.Text.get_text(node, 0, -1)
        assert value in ("Empty", "Hidden")
        assert clean(service, json.dumps(app.snapshot(), ensure_ascii=False))
        states.append(value)
    observe()
    value = "µ🌱" + service.current["secret"]
    paste_private(app, name, value)
    observe()
    press("Home")
    press("Right")
    press("shift+Right")
    keys("BackSpace")
    observe()
    keys("ctrl+a", "BackSpace")
    app.text("Empty", name)
    observe()
    return dict(field=name, states=states, **controls(app))


def private_script(app, service):
    safe = "SELECT 42 AS previous"
    app.edit(safe, save=True)
    persisted("safe version", lambda s: any(v["content"] == safe and v["kind"] == "manual"
              for v in active(s)["info"]["versions"]))
    # Never echo this editor input or attach a capture while it is present.
    text = "ATTACH 'https://files.test/private.duckdb?token=" + service.current["secret"] + "' AS finance_test"
    app.edit(text, save=True)
    notices = [app.find("Session only").get_name()]
    if service.mode == "redaction":
        notices.append(app.find("This query contains connection details and stays in this session.").get_name())
    keys("ctrl+Return")
    notices.append(app.find("Remove credentials from SQL. Enter them here for this session.").get_name())
    click(app, "Close")
    app.find(EDITOR)
    click(app, "Share")
    notices.append(app.find("Remove connection secrets before sharing.").get_name())
    click(app, "Query actions")
    user_click(app, "Export query")
    notices.append(app.find("Remove connection secrets from Remote before export.").get_name())
    tab = active(persisted("private SQL omitted", lambda s: active(s)["info"]["withheld"]))
    return dict(notices=notices, withheld=tab["info"]["withheld"], headers=tab["cache"]["headers"],
                prior=tab["sql"] == safe, clean=private_clean(service))


def export_result(app, folder, device):
    libc = ctypes.CDLL(None, use_errno=True)
    fd = libc.inotify_init1(os.O_CLOEXEC | os.O_NONBLOCK)
    assert fd >= 0
    events = []
    try:
        assert libc.inotify_add_watch(fd, os.fsencode(folder), 0x180) >= 0  # MOVED_TO | CREATE
        data = app.act(dict(op="export", format="CSV"), device, None, folder)
        output = folder / "values.csv"
        with output.open(newline="") as stream:
            data["independent"] = list(csv.reader(stream))
        try:
            while True:
                buffer = os.read(fd, 65536)
                offset = 0
                while offset < len(buffer):
                    _, mask, _, size = struct.unpack_from("iIII", buffer, offset)
                    offset += 16
                    if buffer[offset:offset + size].rstrip(b"\0") == b"values.csv":
                        events.append(mask)
                    offset += size
        except BlockingIOError:
            pass
        return {k: data[k] for k in ("button", "format", "destination", "action", "export", "independent")} | {
            "commits": events, "stages": len(list(folder.glob(".pondpilot-export-*")))}
    finally:
        os.close(fd)


def widget_text(app, name):
    return Atspi.Text.get_text(app.find(name, lambda n: n.get_text_iface()), 0, -1)


def copied_text(app, device, name):
    getter = ["xclip", "-selection", "clipboard", "-out"] if X11 else [
        "wl-paste", "--type", "text/plain;charset=utf-8", "--no-newline",
    ]
    with clipboard_text("pending"):
        # Sway requires a recent seat serial to transfer selection ownership.
        node = app.find(name, lambda n: n.get_action_iface() and n.get_n_actions())
        target = node.get_name()
        point(device, coords(bounds(node)))

        def copied():
            value = run(*getter, check=False)
            return value if value and value != b"pending" else None

        return target, until("copied public text", copied)


def report_preview(app, service, folder, device):
    description = "Connection test returned an error."
    actions = [click(app, "Report a bug")]
    node = app.find("Description", lambda n: n.get_text_iface())
    if not focused(node):
        assert node.grab_focus()
    node = app.find("Description", focused)
    with clipboard_text(description):
        press("ctrl+a")
        press("ctrl+v")
        until("synthetic description", lambda: Atspi.Text.get_text(node, 0, -1) == description)
    actions.append(click(app, "Review report"))
    app.find("Review your report")
    view = labels(app)
    size = bounds(app.root.get_child_at_index(0))[2:]
    target, data = copied_text(app, device, "Copy report")
    actions.append(target)
    app.find("Report copied")
    copy = data.decode()
    # Export only a digest, and only after both channels are checked.
    assert clean(service, copy) and clean(service, json.dumps(view))
    technical = next(n for n in view if n.startswith("Technical context"))
    fields = [label for label in ("UI Bug", "Reporter\nAnonymous", description) if label in view]
    assert EDITOR not in view and len([n for n in view if n.startswith("Technical context")]) == 1
    frame = screenshot(folder / "report.png")
    actions.append(click(app, "Edit report"))
    actions.append(click(app, "Cancel   Esc"))
    app.find(EDITOR)
    return dict(actions=actions, fields=fields, size=size, report=frame, copy=hashlib.sha256(copy.encode()).hexdigest(),
                context=hashlib.sha256(technical.encode()).hexdigest(),
                unavailable=any(n.startswith("Sending is unavailable.") for n in view),
                sending=any(n in view for n in ("I agree to send this report", "Submit Bug Report")),
                clean=private_clean(service))


def control_operation(app, service, cmd, device):
    op = cmd["op"]
    if op == "trust":
        names, service.handshakes = service.handshakes, []
        return dict(handshakes=names, saved=state_summary())
    if op == "reflection":
        return dict(count=service.reflected, clean=private_clean(service), saved=state_summary())
    if op == "click":
        target = user_click(app, cmd["name"])
        ready = app.find(cmd["wait"]).get_name()
        return dict(target=target, ready=ready, **controls(app))
    if op == "escape":
        keys("Escape")
        app.find(EDITOR)
        return dict(key="Escape", saved=state_summary())
    if op == "blocked":
        shown = labels(app)
        submit = next(b for b in ("Reconnect", "Download and connect", "Connect") if b in shown)
        targets = [coords(bounds(app.find(button))) for button in (TEST, submit)]
        for position in targets:
            point(device, position)
        time.sleep(0.1)
        return dict(at=targets, saved=state_summary(), **controls(app))
    if op == "pending":
        for position in service.targets:
            point(device, position)
        return dict(at=service.targets, waiting=service.pending.is_set() and not service.gate.is_set(),
                    **controls(app))
    if op == "released":
        app.find("Access denied. Check your credentials and permissions.")
        return dict(completed=service.completed.is_set(), **controls(app))
    if op == "tree":
        target = click(app, "●   " + cmd["alias"])
        app.find("Disconnect")
        return dict(target=target, **controls(app))
    if op == "expand":
        name = cmd["alias"]
        schema, table = cmd["table"].split(".")
        expanded = click(app, "›  " + name)
        parent = app.find(f'Schema actions for "{name}"."{schema}"').get_name()
        child = app.find("Toggle columns for " + table).get_name()
        collapsed = click(app, "⌄  " + name)
        app.find("›  " + name)
        return dict(actions=[expanded, parent, child, collapsed], saved=state_summary())
    if op == "clipboard":
        target, value = copied_text(app, device, cmd["name"])
        return dict(target=target, clipboard=hashlib.sha256(value).hexdigest(), size=len(value))
    if op == "mask":
        return check_mask(app, service)
    if op == "private-sql":
        return private_script(app, service)
    if op == "private-review":
        notice = app.find("Private edits omitted").get_name()
        app.text("SELECT 42 AS previous")
        click(app, "History")
        app.find("Version history")
        entry = app.find(lambda n: "UTC   manual" in n).get_name()
        click(app, "Close version history")
        tab = active(workspace())
        return dict(notice=notice, manual="manual" in entry, withheld=tab["info"]["withheld"],
                    content=widget_text(app, EDITOR), headers=tab["cache"]["headers"],
                    versions=[[v["kind"], v["content"]] for v in tab["info"]["versions"]],
                    clean=private_clean(service))
    if op == "review":
        app.edit(cmd["sql"])
        keys("ctrl+Return")
        notice = app.find("Review the connection settings. No SQL has run.").get_name()
        return dict(notice=notice, alias=widget_text(app, NAMES["alias"]),
                    url=widget_text(app, NAMES["url"]), **controls(app))
    if op == "detach":
        app.edit('DETACH "' + cmd["alias"] + '"')
        keys("ctrl+Return")
        confirm = app.find(lambda n: n.startswith("Disconnect this source")).get_name()
        target = click(app, "Disconnect")
        app.find("Reconnect")
        return dict(confirm=confirm, target=target, **controls(app))
    if op == "preferences":
        keys("ctrl+comma")
        section = click(app, "Remote Databases")
        app.edit(cmd["url"], "Trusted proxy URL")
        save = click(app, "Save proxy")
        mode = click(app, "Manual mode")
        saved = persisted("manual route", lambda s: s["proxy_url"] and s["proxy_manual"])
        click(app, "Back to workspace")
        app.find(EDITOR)
        return dict(section=section, save=save, mode=mode, manual=saved["proxy_manual"], url=saved["proxy_url"])
    if op == "preview":
        before = active(workspace())["info"]["id"]
        database = click(app, "›  " + cmd["alias"])
        schema, name = cmd["table"].split(".")
        parent = app.find(f'Schema actions for "{cmd["alias"]}"."{schema}"').get_name()
        target = click(app, name)
        tab = active(persisted("remote table preview", lambda s: active(s)["info"]["id"] != before
                               and active(s)["cache"]["headers"]))
        return dict(database=database, parent=parent, target=target, tab=tab["info"]["id"], headers=tab["cache"]["headers"],
                    rows=tab["cache"]["rows"], grid=app.grid().get_name())
    if op == "unavailable":
        prior, entered, target = run_sql(app, cmd["sql"])
        # The transient status button flattens the error into one clipped line.
        # Match the full result diagnostic, including the location separator.
        error = app.find(lambda n: n.startswith("Line 1, statement 1\n") and
                         ("does not exist" in n or "not found" in n.lower())).get_name()
        tab = active(persisted("saved failed query", lambda s: active(s)["sql"] == entered and
                               active(s)["info"]["recent"] != prior["recent"]))
        return dict(target=target, catalog="probe" in error, position=error.partition("\n")[0],
                    sql=entered, tab=tab["info"]["id"], name=tab["info"]["name"],
                    recent=str(tab["info"]["recent"]))
    if op == "expire":
        start = time.monotonic_ns()
        # A one-second grant may straddle DuckDB's whole-second UTC clock.
        time.sleep(2.2)
        service.expired = len(service.oauth)
        return dict(elapsed=time.monotonic_ns() - start, issued=len(service.oauth))
    raise ValueError("Unrecognized control")


def operation(app, service, command, device, folder):
    op = command["op"]
    if op == "open":
        choice = app.find("Add data source")
        target = choice.get_name()
        at = coords(bounds(choice))
        point(device, at)
        app.find("Add files")
        return dict(targets=[target], at=at, **controls(app))
    if op == "pick":
        node = app.find(command["name"], lambda n: n.get_action_iface() and n.get_n_actions())
        name = node.get_name()
        at = coords(bounds(node))
        point(device, at)
        app.find("←  Back")
        return dict(target=name, at=at, **controls(app))
    if op == "back":
        target = click(app, "←  Back")
        app.find("Add files")
        return dict(target=target, **controls(app))
    if op == "close":
        target = click(app, "Close")
        app.find(EDITOR)
        return dict(target=target, **controls(app))
    if op == "field":
        field = NAMES[command["name"]]
        text = command["text"]
        reveal_field(app, field)
        if text:
            app.edit(text, field)
        else:
            assert app.find(field).grab_focus()
            app.find(field, focused)
            keys("ctrl+a", "BackSpace")
            app.text("", field)
        return dict(field=field, value=Atspi.Text.get_text(app.find(field), 0, -1), **controls(app))
    if op == "secret":
        field = command["name"]
        if service.mode == "redaction" and not (folder / "frame.png").exists():
            screenshot(folder / "frame.png")
        paste_private(app, field, service.current[command["part"]])
        return dict(field=field, **controls(app))
    if op == "select":
        reveal_field(app, command["name"], lambda n: n.get_action_iface() and n.get_n_actions())
        target = click(app, command["name"])
        app.find(target, lambda n: n.get_state_set().contains(Atspi.StateType.SELECTED))
        return dict(target=target, **controls(app))
    if op == "policy":
        service.set(command["mode"])
        return dict(policy=service.policy)
    if op in ("submit", "refresh"):
        app.find(command["button"], lambda n: n.get_state_set().contains(Atspi.StateType.ENABLED))
        if command.get("pending"):
            service.targets = [coords(bounds(app.find(button))) for button in (TEST, "Connect")]
        target = click(app, command["button"])
        time.sleep(0.12)  # Let the old form leave the live access tree.
        if command.get("pending"):
            assert service.pending.wait(6)
            app.find("Cancel")
        else:
            app.find(lambda n: n.startswith(("Connection test passed", "Connected. Tables",
                         "Catalog refreshed.", *CONNECTION_ERRORS)))
            app.find(lambda n: n in (TEST, "Disconnect"))
        return dict(target=target, pending=service.pending.is_set() and not service.completed.is_set(),
                    completed=service.completed.is_set(), **controls(app))
    if op == "cancel":
        target = click(app, "Cancel")
        service.set("online")
        app.find("Operation cancelled.")
        app.find(TEST)
        return dict(target=target, completed=service.completed.wait(6), **controls(app))
    if op == "connected":
        if TEST in labels(app):
            raise RuntimeError("Connection form still visible")
        app.find("Disconnect")
        app.find(command["table"])
        persisted("registered remote", lambda s: any(r["alias"] == command["alias"] for r in s["remotes"]))
        return dict(**controls(app), saved=state_summary())
    if op == "manage":
        if "Add files" in labels(app):
            keys("Escape")
        node = app.find(lambda n: n in ("●   " + command["alias"], "○   " + command["alias"]))
        at = coords(bounds(node))
        point(device, at)
        app.find("Forget connection")
        return dict(at=at, **controls(app))
    if op == "disconnect":
        first = click(app, "Disconnect")
        confirm = app.find(lambda n: n.startswith("Disconnect this source")).get_name()
        last = click(app, "Disconnect")
        app.find(lambda n: n.startswith("Disconnected."))
        app.find("Reconnect")
        return dict(targets=[first, last], confirm=confirm, **controls(app))
    if op == "switch":
        name = command["name"]
        target = choose_tab(app, name)
        persisted("selected script", lambda s: active(s)["info"]["name"] == name)
        app.find(EDITOR)
        return dict(target=target, saved=state_summary())
    if op == "query":
        return query(app, command, device)
    if op == "private-sql":
        # Preserve a safe failure capture even if the editor still contains
        # the synthetic marker at interruption. A successful restart replaces it.
        screenshot(folder / "frame.png")
    if op == "report":
        return report_preview(app, service, folder, device)
    if op == "inspect":
        cards = "Add files" in labels(app)
        if cards:
            # The sidebar behind the cards lists the saved connections.
            keys("Escape")
            app.find("Add data source", lambda n: n.get_action_iface() and n.get_n_actions())
        result = dict(**controls(app), saved=state_summary())
        if cards:
            click(app, "Add data source")
            app.find("Add files")
        return result
    if op == "export":
        return export_result(app, folder, device)
    if op == "schema":
        return schema(app, command, folder)
    if op == "chart":
        return chart(app, folder)
    if op == "compare":
        return compare(app, command, folder)
    return control_operation(app, service, command, device)


def choose_tab(app, name):
    # "Remote" is also a filter in Data Explorer. Only target document tabs.
    node = app.find(name, lambda n: bounds(n)[0] > 285 and n.get_action_iface() and n.get_n_actions())
    target = node.get_name()
    assert node.do_action(0)
    return target


def close_consumer(app, tab):
    keys("ctrl+w")
    persisted("consumer closed", lambda s: all(t["info"]["id"] != tab for t in s["tabs"]))
    if active(workspace())["info"]["name"] != "Remote":
        choose_tab(app, "Remote")
    app.find(EDITOR)
    app.grid()
    return state_summary()


def schema(app, cmd, folder):
    actions = [click(app, "Database actions for " + cmd["alias"]), user_click(app, "Show schema")]
    app.find("Refresh", lambda n: n.get_description() == "Refresh schema, F5" and
             n.get_state_set().contains(Atspi.StateType.ENABLED))
    tab = active(persisted("active schema", lambda s: active(s)["info"]["kind"] == "schema"))
    cards = [label for label in labels(app) if re.match(r'^(?:File|Table|View) ".+", \d+ columns?', label)]
    table = ".".join(f'"{part}"' for part in [cmd["alias"], *cmd["table"].split(".")])
    actions += [click(app, "Tables"), click(app, table)]
    current = active(persisted("selected remote table", lambda s:
                     active(s)["info"]["schema_view"]["selected"]["table"] == table))
    actions.append(action_where(app, "Inspect selection"))
    app.find("Select a column to see it in the diagram.")
    # An autosave can replace the tree during the read. Take a fresh snapshot
    # on a stale AT-SPI reference, without replaying the selection action.
    def read_columns():
        return [n.get_name() for n in app.live_nodes() if n.get_description() == "Show column in diagram"]

    columns = until("remote schema columns", read_columns)
    frame = screenshot(folder / "schema.png")
    actions.append(click(app, "←  Diagram"))
    app.find("Refresh", lambda n: n.get_description() == "Refresh schema, F5")
    return dict(actions=actions, cards=cards, columns=columns, selected=current["info"]["schema_view"]["selected"],
                schema=frame, saved=close_consumer(app, tab["info"]["id"]))


def chart(app, folder):
    from PIL import Image
    from installed import clipboard
    action = click(app, "Chart")
    surface = app.find(lambda n: " chart," in n).get_name()
    copy = click(app, "Copy PNG")
    app.find("PNG copied")
    png = clipboard("image/png")
    with Image.open(BytesIO(png), formats=["PNG"]) as raster:
        image = raster.convert("RGB")
    pixels = image.load()
    blue = (0x49, 0x57, 0xC1)
    heights = (sum(pixels[x, y] == blue for y in range(image.height)) for x in range(0, image.width, 4))
    bars = [max(g) for present, g in groupby(heights, bool) if present]
    (folder / "chart.png").write_bytes(png)
    attributes = [n for n in labels(app) if n.startswith(("X-axis  ", "Y-axis  ", "Aggregation · "))]
    back = click(app, "‹ Table")
    app.grid()
    return dict(actions=[action, copy, back], surface=surface, attributes=attributes, bars=bars,
                chart=hashlib.sha256(png).hexdigest(), saved=state_summary())


def compare(app, cmd, folder):
    press("ctrl+alt+c")
    app.find("Configure comparison")
    actions = [click(app, "Select a file or table")]
    app.find("Choose Source A")
    actions.extend([click(app, "finance_test." + cmd["table"]), click(app, "Select a file or table")])
    app.find("Choose Source B")
    actions.append(click(app, "SQL query"))
    snapshots = []
    for delta in ("", " + (i = 9)::BIGINT"):
        if delta:
            actions.append(click(app, "Configure"))
            app.find("Configure comparison")
            if X11:
                run("xdotool", "mousemove", "750", "515", "click", "--delay", "24", "--repeat", "18", "4")
        text = f"SELECT i, i * {cmd['factor']}{delta} AS revenue FROM range(10) t(i)"
        app.edit(text, "Source B SQL")
        actions.append(click(app, "Analyze schemas"))
        app.find("Detect keys")
        if X11:
            run("xdotool", "mousemove", "750", "515", "click", "--delay", "24", "--repeat", "18", "5")
        key = app.find("i", lambda n: n.get_state_set().contains(Atspi.StateType.CHECKABLE))
        if not key.get_state_set().contains(Atspi.StateType.CHECKED):
            assert key.do_action(0)
            actions.append("i")
        actions.append(click(app, "Full outer join"))
        if "✓  Show only rows with differences" in labels(app):
            actions.append(click(app, "✓  Show only rows with differences"))
        actions.append(click(app, "Run Comparison"))
        app.find("Run comparison without filters?")
        actions.append(click(app, "Run comparison"))
        app.find("Comparison Summary")
        tab = active(persisted("new comparison result", lambda s:
                     active(s)["info"]["comparison"]["summary"]["available"] and
                     active(s)["info"]["comparison"]["right"] == text and
                     (not snapshots or str(active(s)["info"]["comparison"]["summary"]["at"]) != snapshots[-1]["at"])))
        config = tab["info"]["comparison"]
        summary = config["summary"]
        counts = [summary[k] for k in ("added", "removed", "modified", "unchanged")]
        badges = [n for n in labels(app) if re.match(r"^(?:✓  )?(?:Added|Removed|Modified|Unchanged) \(", n)]
        snapshots.append(dict(counts=counts, badges=badges, keys=config["keys"], source=config["left"],
                              query=config["right"], mode=summary["algorithm"], partial=summary["partial"],
                              at=str(summary["at"]), tab=tab["info"]["id"]))
    return dict(actions=actions, snapshots=snapshots, modified=screenshot(folder / "modified.png"),
                saved=close_consumer(app, snapshots[-1]["tab"]))


class QuackExtension:
    def __init__(self, folder):
        self.path = PLUGINS / PLATFORM / "quack.duckdb_extension"
        assert self.path.is_relative_to(Path.home())
        self.vendor = WORK / "connectors" / PLATFORM / "quack.duckdb_extension"
        self.old = WORK / "obsolete/quack.duckdb_extension"
        self.cache = Path.home() / ".duckdb/extensions/v1.5.2/linux_amd64/quack.duckdb_extension"
        self.backup = ROOT / (folder.name + "-reviewed")
        assert not self.cache.exists() and not self.backup.exists()

    def reset(self):
        if self.backup.exists():
            self.path.unlink(missing_ok=True)
            self.backup.replace(self.path)
        self.cache.unlink(missing_ok=True)

    def change(self, variant):
        assert digest(self.old) == LEGACY_EXTENSION
        if variant == "obsolete":
            self.cache.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(self.old, self.cache)
        elif variant in ("absent", "mismatched"):
            assert digest(self.path) == digest(self.vendor)
            self.path.rename(self.backup)
            if variant == "mismatched":
                shutil.copyfile(self.old, self.path)
        elif variant == "restore":
            self.backup.replace(self.path)
        elif variant == "clean":
            self.reset()
        else:
            raise ValueError("Extension fixture variant")
        return dict(installed=digest(self.path) if self.path.is_file() else None, vetted=digest(self.vendor),
                    obsolete=digest(self.cache) if self.cache.exists() else None)

    def observed(self, process):
        mapped = [Path(line.split(maxsplit=5)[-1]) for line in Path(f"/proc/{process.pid}/maps").read_text().splitlines()
                  if line.endswith("/quack.duckdb_extension")]
        return dict(mapped=sorted({digest(path) for path in mapped}),
                    installed=all(path.samefile(self.path) for path in mapped),
                    cache=sorted(digest(path) for path in (Path.home() / ".duckdb/extensions").rglob("*")
                                 if path.is_file()))


def record(header, commands, device, listeners):
    case = header["id"]
    folder = Path("evidence") / case
    folder.mkdir(parents=True)
    log = folder / "input.log"
    log.write_text(json.dumps(header) + "\n")
    if FOLDER.exists():
        FOLDER.rename(ROOT / ("prior-" + case))
    service = Service(next(cmd["mode"] for cmd in commands if cmd["op"] == "launch"))
    for listener in listeners:
        listener.service = service
    paths = [SALES if case == "remote.alias" else IDS, LOCAL, SEED]
    app = None
    quack = Quack(service, case == "8993a13fdb226bdb") if service.mode.startswith("quack") else None
    extension = QuackExtension(folder) if case in ("duck.quack-core", "duck.quack-retry") else None
    launches = 0
    installs = ExitStack()
    install = None

    def event(operation_name, **data):
        entry = json.dumps(dict(ns=time.monotonic_ns(), event=operation_name, **data), ensure_ascii=False)
        assert clean(service, entry)
        with log.open("a", encoding="utf8") as stream:
            print(entry, file=stream)

    try:
        for step, cmd in enumerate(commands):
            op = cmd["op"]
            if op == "install":
                from installed_provenance import CleanInstall
                assert not install and case.startswith("library-probe.")
                if FOLDER.exists():
                    FOLDER.rename(ROOT / (case + "-first-state"))
                service.set("rotate")
                service.set("offline")
                install = installs.enter_context(CleanInstall(case.split(".")[1], cmd["number"]))
                launches = 0
                data = dict(instance=install.record["instance"], policy=service.policy, empty=not FOLDER.exists())
            elif op == "uninstall":
                installs.close()
                data = dict(record=install.record)
                install = None
            elif op == "hide":
                data = dict(diagnostic=install.hide())
            elif op == "restore":
                install.restore()
                data = dict(verified=install.record["missing"]["check"] == 0)
            elif op == "extension":
                assert not app or app.process.poll() is not None
                data = extension.change(cmd["variant"])
            elif op == "launch":
                server = quack.start() if quack and not launches else None
                args = [] if launches else paths
                launches += 1
                app = GridApp(f"{case}-{step}", *args)
                app.focus()
                app.find(EDITOR)
                persisted("opened SQL documents", lambda s: s["tabs"] and s["sources"]
                          and active(s)["info"]["name"] == "Remote")
                data = dict(**installed_process(app.process, header, args), server=server,
                            driver=mapped_driver(app.process), saved=state_summary(), inputs=inputs_state(paths))
                if install:
                    assert install.observe(app.process) == data["pid"]
                if case == "access.tls":
                    # Only the public certificate is exported. The private
                    # key never leaves this disposable installation.
                    cert = folder / "fixture.crt"
                    shutil.copyfile(WORK / "remote-ca.pem", cert)
                    data["certificate"] = digest(cert)
                if extension:
                    data["extension"] = extension.observed(app.process)
            elif op == "quit":
                driver = mapped_driver(app.process)
                if install:
                    install.finish(app.process)
                observed = extension.observed(app.process) if extension else None
                app.quit()
                next_launch = next((x["op"] for x in commands[step + 1:] if x["op"] in ("launch", "uninstall")), None)
                server = quack.stop() if quack and next_launch != "launch" else None
                data = dict(driver=driver, exit=app.process.returncode, lock=locked(), saved=state_summary(), server=server,
                            inputs=inputs_state(paths), clean=private_clean(service), issues=service.issues,
                            workspace=digest(STATE), database=digest(FOLDER / "pondpilot.db"))
                if extension:
                    data["extension"] = observed
            else:
                data = operation(app, service, cmd, device, folder)
                if quack and op == "policy" and cmd["mode"] == "rotate":
                    data["stopped"] = quack.stop()
                    data["server"] = quack.start()
            if app and app.process.poll() is None:
                assert clean(service, json.dumps(app.snapshot(), ensure_ascii=False))
            if "frame" in cmd:
                data["frame"] = screenshot(folder / cmd["frame"])
            event(op, command=cmd, requests=service.drain(), **data)
    except Exception as exc:
        # Never stringify exceptions from the driver. They may include editor
        # text, HTTP bodies, authorization values or a privileged URL.
        import traceback
        locus = [frame.lineno for frame in traceback.extract_tb(exc.__traceback__) if frame.filename == __file__]
        print("  interrupted", case, step, op, type(exc).__name__, locus, flush=True)
        service.set("online")
        detail = {}
        if app and app.process.poll() is None:
            tree = controls(app)
            if clean(service, json.dumps(tree, ensure_ascii=False)):
                detail = tree
        if quack and quack.process:
            detail["cleanup"] = quack.stop()
        if not (folder / "frame.png").exists():
            if app and app.process.poll() is None and (case == "remote.sql-restore" or not clean(service, json.dumps(app.snapshot()))):
                kill_apps()
            screenshot(folder / "frame.png")
        files = {p.name: digest(p) for p in folder.iterdir() if p.name != "input.log"}
        event("interrupted", step=step, operation=op, reason=type(exc).__name__,
              detail=detail, files=files, requests=service.drain())
        kill_apps()
    finally:
        service.set("online")
        if quack:
            quack.stop()
        if extension:
            extension.reset()
        installs.close()


def main():
    assert __debug__ and Path(os.environ["XDG_STATE_HOME"]) == FOLDER.parent
    if not PLUGINS.exists():
        shutil.copytree(WORK / "connectors", PLUGINS)
    assert Path.home() == WORK / "Offline User's 100%" and ROOT.name == MODE + "-remote"
    assert os.environ["AT_SPI_BUS_ADDRESS"] == "unix:path=/runtime/a11y.sock"
    assert not FOLDER.exists() and "LD_LIBRARY_PATH" not in os.environ
    assert len(Path("/proc/net/route").read_text().splitlines()) == 1
    assert all(socket.gethostbyname(host) == "127.0.0.1" for host in HOSTS)
    headers = json.loads(REQUEST.read_bytes())[MODE]
    plan = json.loads((WORK / "remote.json").read_bytes())
    assert list(headers) == list(plan) and plan
    SEED.write_text("SELECT 0 AS waiting")
    LOCAL.write_text("SELECT 1 AS waiting")
    IDS.write_text("i\n" + "".join(f"{n}\n" for n in range(10)))
    SALES.write_text("i\n17\n")
    device = None if X11 else WaylandPointer()
    Atspi.init()
    Atspi.set_timeout(1000, 1500)
    SqlApp.bus = Gio.DBusConnection.new_for_address_sync(
        os.environ["AT_SPI_BUS_ADDRESS"],
        Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT | Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION,
        None, None,
    )
    try:
        with servers() as listeners:
            for case, commands in plan.items():
                assert headers[case]["id"] == case and re.fullmatch(r"[a-z0-9][a-z0-9.-]+", case)
                print("  observing", case, flush=True)
                record(headers[case], commands, device, listeners)
    finally:
        kill_apps()
        SqlApp.bus.close_sync(None)
        Atspi.exit()
        if device:
            device.close()


if __name__ == "__main__":
    main()
