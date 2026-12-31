"""Verify access decisions in the installed client, using private disposable inputs."""

import json
import os
from pathlib import Path
import re
import secrets
import time
import traceback
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, HTTPServer
from threading import Thread

from access_sources import ImportCase, ROOT, SEED, SEED_SQL, Watch, handles, manifest
from installed_evidence import MODE, REQUEST
from installed_grid import press
from installed_sql import Gio, SqlApp, digest, labels
from workspace import (
    Atspi,
    FOLDER,
    OWNER,
    EDITOR,
    X11,
    active,
    keys,
    kill_apps,
    locked,
    persisted,
    run,
    until,
    workspace,
)


def literal(path):
    return "'" + str(path).replace("'", "''") + "'"


@contextmanager
def local_csv():
    class Handler(BaseHTTPRequestHandler):
        def read(self):
            self.server.requests.append(self.command)
            self.send_response(200)
            self.send_header("Content-Type", "text/csv")
            self.send_header("Content-Length", "6")
            self.end_headers()
            if self.command == "GET":
                self.wfile.write(b"id\n79\n")

        do_HEAD = do_GET = read

        def log_message(self, *args):
            pass

    with HTTPServer(("127.0.0.1", 0), Handler) as server:
        server.requests = []
        worker = Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}/orders.csv", server.requests
        finally:
            server.shutdown()
            worker.join()


class AccessCase(ImportCase):
    def emit(self, event, **details):
        with self.log.open("a") as output:
            print(json.dumps(dict(event=event, ns=str(time.monotonic_ns()), **details)), file=output)

    def submit(self, sql, *, denied=False):
        # The query may return the same result on two tabs. Bind the observed
        # cache and diagnostic to the editor that actually submitted the SQL.
        prior = active(workspace())
        tab_id = prior["info"]["id"]
        self.app.edit(sql)
        self.app.click("Run all")
        error = None
        if denied:
            error = self.app.find(
                lambda name: (
                    name.startswith("Line 1, statement 1\n")
                    or name == "Access is restricted. Check the endpoint and allowed paths."
                )
            ).get_name()
        else:
            self.app.find("Copy table")

        def completed(state):
            tab = active(state)
            if tab["sql"] != sql or tab["info"]["id"] != tab_id:
                return False
            cache = tab["cache"]
            if denied:
                return not cache["headers"] and not cache["rows"] and not cache["total"]
            # The editor autosave may precede the result autosave. Each
            # consecutive success in this driver has a distinct result.
            return cache["headers"] and cache != prior["cache"]

        tab = active(persisted("query response", completed))
        self.emit(
            "sql",
            tab=tab_id,
            sql=sql,
            error=error,
            **{k: tab["cache"][k] for k in ("headers", "rows", "total")},
        )
        return tab

    def switch(self, index):
        self.press(f"ctrl+{index}")
        self.app.find(EDITOR)
        persisted(
            "script focus", lambda s: s["active"] == index - 1 and active(s)["info"]["kind"] == "script"
        )

    def second(self):
        self.press("ctrl+t")
        self.app.text("")
        persisted(
            "new script tab", lambda s: active(s)["sql"] == "" and active(s)["info"]["kind"] == "script"
        )

    def observation(self, stage, *paths):
        data = workspace()
        self.emit(
            "observed",
            stage=stage,
            pid=self.app.process.pid,
            owner=digest(OWNER),
            lock=locked(),
            sources=[[Path(s["path"]).name, s["alias"]] for s in data["sources"]],
            tabs=[t["info"]["id"] for t in data["tabs"]],
            handles=handles(self.app, paths),
            aliases=[n for n in labels(self.app) if n.startswith("Actions for ") and not n.endswith(".sql")],
        )

    def default(self):
        a = self.text_file("A.csv", "id\n71\n")
        self.launch()
        self.submit("SELECT 42 AS answer")
        watch = Watch([a])
        with local_csv() as (url, requests):
            try:
                self.submit(f"SELECT id FROM read_csv({literal(a)})", denied=True)
                self.frame("file.png")
                self.submit(f"SELECT id FROM read_csv({literal(url)})", denied=True)
                self.frame()
            finally:
                self.emit("denials", watch=watch.finish(), requests=requests.copy(), url=url)
        self.observation("unapproved", a)

    def grant(self):
        a = self.text_file("A.csv", "id,n\n1,10\n2,20\n3,30\n")
        b = self.text_file("B.csv", "id,m\n2,19\n3,29\n4,41\n")
        self.launch()
        self.second()
        self.add(a)
        self.registered(1)
        self.app.find("Actions for A")
        self.observation("first", a, b)
        self.switch(1)
        self.submit("SELECT sum(n) AS total FROM pondpilot.main.A")
        self.switch(2)
        self.submit(f"SELECT sum(n) AS total FROM read_csv({literal(a)})")
        watch = Watch([b])
        try:
            self.submit(f"SELECT sum(m) AS total FROM read_csv({literal(b)})", denied=True)
            self.frame("denied.png")
        finally:
            self.emit("denied", watch=watch.finish())
        self.add(b)
        self.registered(2)
        self.app.find("Actions for B")
        self.switch(1)
        self.submit(
            "SELECT id, n+m AS total FROM pondpilot.main.A JOIN pondpilot.main.B USING(id) ORDER BY id"
        )
        self.observation("both", a, b)
        self.frame()

    def revoke(self):
        a = self.text_file("A.csv", "id\n7\n8\n")
        self.launch(a, SEED)
        self.registered(1)
        self.app.find("Actions for A")
        self.submit("SELECT id FROM pondpilot.main.A ORDER BY id")
        self.second()
        self.submit(f"SELECT id FROM read_csv({literal(a)}) ORDER BY id")
        self.observation("open", a)
        self.click("Actions for A")
        self.click("Remove…")
        self.click("Remove")
        self.registered(0)
        until("released input", lambda: not handles(self.app, [a]))
        self.observation("removed", a)
        watch = Watch([a])
        try:
            for index in (1, 2):
                self.switch(index)
                self.app.find("Saved preview")
                self.app.find("Run script")
                names = labels(self.app)
                self.emit(
                    "result",
                    index=index,
                    preview="Saved preview" in names,
                    rerun="Run script" in names,
                    export="Export…" in names,
                    active=active(workspace())["info"]["id"],
                )
                self.frame(f"old-{index}.png")
                self.submit(f"SELECT count(*) AS n FROM read_csv({literal(a)})", denied=True)
            self.frame()
            self.submit(
                "SELECT count(*) AS views FROM duckdb_views() WHERE database_name='pondpilot' AND view_name='A'"
            )
        finally:
            self.emit("denied", watch=watch.finish())
        self.observation("complete", a)

    def available(self, alias):
        # The app checks files in the background. It can remove a source while
        # its file is away and add it back after a refresh. The old row stays
        # listed until then, so wait for the sources to stop changing.
        steady = 0

        def ready():
            nonlocal steady
            names = labels(self.app)
            idle = f"Toggle columns for {alias}" in names and not any(
                n.startswith("Updating sources") for n in names
            )
            steady = steady + 1 if idle else 0
            return steady >= 8

        until("available source " + alias, ready)

    def rollback(self):
        a = self.text_file("A.csv", "id\n7\n8\n")
        moved = a.with_suffix(".pending")
        self.launch(a, SEED)
        self.registered(1)
        self.submit("SELECT sum(id) AS total FROM pondpilot.main.A")
        self.click("Actions for A")
        self.click("Rename")
        self.edit("Replacement", "Name")
        a.rename(moved)
        try:
            self.click("Save")
            warning = self.app.find(
                lambda n: any(
                    m in n.lower()
                    for m in (
                        "cannot open",
                        "could not open",
                        "missing",
                        "not found",
                        "no such file",
                        "unavailable",
                        "no files",
                        "cannot read",
                    )
                )
            ).get_name()
            self.emit("error", warning=warning, missing=not a.exists(), original=digest(moved))
            self.frame("missing.png")
        finally:
            moved.rename(a)
        self.click("Refresh data explorer")
        self.available("A")
        self.observation("restored", a)
        self.submit("SELECT id FROM pondpilot.main.A ORDER BY id")
        self.submit(
            "SELECT view_name FROM duckdb_views() WHERE database_name='pondpilot' AND NOT internal ORDER BY 1"
        )
        self.frame()
        self.quit()
        self.launch()
        self.app.find("Actions for A")
        self.submit("SELECT count(*) AS n FROM pondpilot.main.A")
        self.observation("reopened", a)

    def protected(self):
        source = self.text_file("A.csv", "id,n\n1,20\n2,40\n")
        self.launch(source, SEED)
        self.registered(1)
        self.rename("A", 'West "net"')
        name = 'pondpilot.main."WeSt ""NeT"""'
        for sql in (
            f"ALTER VIEW {name} RENAME TO changed",
            f"CREATE OR REPLACE VIEW {name} AS SELECT 99 AS id",
            f"DROP VIEW {name}",
        ):
            self.submit(sql, denied=True)
            self.submit(f"SELECT id,n FROM {name} ORDER BY id")
        self.frame("alias.png")
        self.app.focus()
        press("ctrl+alt+c")
        self.emit("key", shortcut="ctrl+alt+c")
        self.app.find("Configure comparison")
        for side in ("A", "B"):
            self.click("Select a file or table")
            self.app.find("Choose Source " + side)
            self.click("SQL query")
        # Record the real generated table name as test data using DuckDB's
        # current_query(). It is never inferred from timestamps or placeholders.
        self.edit(f"SELECT id::BIGINT AS id, n::VARCHAR AS note FROM {name}", "Source A SQL")
        self.edit(
            "SELECT 1::BIGINT AS id, regexp_extract(current_query(), '__pondpilot_comparison_[0-9]+_rows') AS note",
            "Source B SQL",
        )
        self.click("Analyze schemas")
        self.app.find("Detect keys")
        if X11:
            run("xdotool", "mousemove", "750", "515", "click", "--delay", "24", "--repeat", "18", "5")
        key = self.app.find("id", lambda n: n.get_state_set().contains(Atspi.StateType.CHECKABLE))
        if not key.get_state_set().contains(Atspi.StateType.CHECKED):
            assert key.do_action(0)
        self.app.find("id", lambda n: n.get_state_set().contains(Atspi.StateType.CHECKED))
        self.emit("key-column", column="id")
        self.click("Full outer join")
        self.click("Run Comparison")
        self.app.find("Run comparison without filters?")
        self.click("Run comparison")
        self.app.find("Comparison Summary")

        def read_comparison(raw):
            tab = active(
                persisted(
                    "published comparison",
                    lambda s: (
                        active(s)["info"]["kind"] == "comparison"
                        and active(s)["info"]["comparison"]["summary"]["available"]
                        and active(s)["info"]["comparison"]["summary"]["display"]["raw"] == raw
                        and len(active(s)["cache"]["rows"]) == 2
                        and (active(s)["cache"]["headers"][0] == "Status") != raw
                    ),
                )
            )
            self.emit(
                "comparison",
                tab=tab["info"]["id"],
                raw=raw,
                keys=tab["info"]["comparison"]["keys"],
                headers=tab["cache"]["headers"],
                rows=tab["cache"]["rows"],
            )
            return tab["cache"]["rows"]

        rows = read_comparison(False)
        self.frame("comparison.png")
        (table,) = [
            cell
            for row in rows
            for cell in row
            if cell and re.fullmatch("__pondpilot_comparison_[0-9]+_rows", cell)
        ]
        self.switch(1)
        private = 'temp.main."' + table.upper() + '"'
        visible = "SELECT count(*) AS visible FROM duckdb_tables() WHERE starts_with(table_name, '__pondpilot_comparison_')"
        self.submit(visible)
        for statement in (f"ALTER TABLE {private} RENAME TO changed", f"DROP TABLE {private}"):
            self.submit(statement, denied=True)
            self.submit(visible)
        # Every editor has a separate temporary catalog. A same-name table
        # created here must only shadow the comparison in this editor.
        self.submit(
            f"CREATE OR REPLACE TEMP TABLE {private} AS SELECT 91 AS local_value; SELECT * FROM {private}"
        )
        self.submit(f"DROP TABLE {private}; {visible}")
        self.submit(
            "CREATE TABLE personal AS SELECT 82 AS n; DROP TABLE personal; "
            "SELECT count(*) AS leftover FROM duckdb_tables() WHERE table_name='personal'"
        )
        self.observation("intact", source)
        self.press("ctrl+2")
        self.app.find("Comparison Summary")
        self.click("Table view")
        self.app.find("Comparison view")
        read_comparison(True)
        self.frame()

    def extensions(self):
        source = self.text_file("orders.json", '[{"id":7},{"id":8}]')
        artifact = self.text_file("unapproved.duckdb_extension", "fixture only\n")
        self.launch(source, SEED)
        self.registered(1)
        self.submit("SELECT id FROM pondpilot.main.orders ORDER BY id")

        # DuckDB enumerates its local extension directory when querying
        # duckdb_extensions(). That directory is outside the SQL allow-list.
        def mapped():
            maps = Path(f"/proc/{self.app.process.pid}/maps").read_text()
            return sorted(
                {
                    Path(line.split()[-1]).name
                    for line in maps.splitlines()
                    if line.endswith(".duckdb_extension")
                }
            )

        modules = mapped()
        cache = Path.home() / ".duckdb" / "extensions"
        before = manifest(cache)
        watch = Watch([artifact])
        try:
            self.submit(f"LOAD {literal(artifact)}", denied=True)
            self.frame()
            self.submit("SELECT 1 AS ready")
            self.submit(f"INSTALL {literal(artifact)}", denied=True)
        finally:
            self.emit(
                "modules",
                before=before,
                after=manifest(cache),
                mapped=modules,
                current=mapped(),
                watch=watch.finish(),
            )
        self.submit("SELECT sum(id) AS total FROM pondpilot.main.orders")
        self.observation("rejected", artifact)

    def private(self):
        self.launch()
        safe = "SELECT 91 AS safe"
        self.app.edit(safe, save=True)
        persisted(
            "safe version",
            lambda s: any(
                v["kind"] == "manual" and v["content"] == safe for v in active(s)["info"]["versions"]
            ),
        )
        self.frame("prior.png")
        token = secrets.token_hex(18)
        # A synthetic value and a reserved domain. Neither the input nor
        # any surface containing it is included in the replay artifacts.
        self.app.edit(
            "ATTACH 'https://example.invalid/dataset.duckdb?token=" + token + "' AS sample", save=True
        )
        notices = [
            self.app.find("Session only").get_name(),
            self.app.find("This query contains connection details and stays in this session.").get_name(),
        ]
        keys("ctrl+Return")
        notices.append(
            self.app.find("Remove credentials from SQL. Enter them here for this session.").get_name()
        )
        self.click("Close")
        self.app.find(EDITOR)
        saved = active(persisted("private edit withheld", lambda s: active(s)["info"]["withheld"]))
        self.emit(
            "private",
            notices=notices,
            safe=saved["sql"] == safe,
            rows=saved["cache"]["rows"],
            history=[v["kind"] for v in saved["info"]["versions"]],
            withheld=saved["info"]["withheld"],
        )
        self.quit()
        for stage in ("closed", "restart"):
            if stage == "restart":
                self.launch()
                self.app.text(safe)
                self.observation("restored")
                self.frame()
                self.submit("SELECT count(*) AS n FROM duckdb_databases() WHERE database_name='sample'")
                self.quit()
            files = [p for p in FOLDER.rglob("*") if p.is_file()] + [ROOT / (self.case + ".log")]
            self.emit(
                "scan",
                stage=stage,
                files=sorted(str(p.relative_to(ROOT)) for p in files),
                clean=all(token.encode() not in p.read_bytes() for p in files),
                remotes=len(workspace()["remotes"]),
                stored=(Path.home() / ".duckdb/stored_secrets").exists(),
            )

    def run(self, mode):
        actions = dict(
            default=self.default,
            grant=self.grant,
            revoke=self.revoke,
            rollback=self.rollback,
            extensions=self.extensions,
            private=self.private,
            protected=self.protected,
        )
        try:
            actions[mode]()
            if self.app:
                self.quit()
            self.emit(
                "finish",
                inputs=manifest(self.inputs),
                seed=SEED.read_text(),
                locked=locked(),
                owner=OWNER.exists(),
            )
        except Exception as exc:
            if mode == "private":
                kill_apps()
                message = "Private SQL observation failed at " + str(len(self.log.read_text().splitlines()))
            else:
                traceback.print_exc()
                if self.app and self.app.process.poll() is None:
                    print("  controls", [n[:95] for n in labels(self.app)][:120])
                message = str(exc) or type(exc).__name__
            print("  failed", self.case, message)
            if mode != "private":
                self.frame("failure.png" if (self.folder / "frame.png").exists() else "frame.png")
            self.emit("failure", reason=message)
        finally:
            kill_apps()


def main():
    assert __debug__ and ROOT.name == MODE + "-access" and Path.home() == ROOT.parent / "Offline User's 100%"
    assert os.environ["XDG_STATE_HOME"] == str(FOLDER.parent) and not FOLDER.exists()
    assert (
        os.environ["AT_SPI_BUS_ADDRESS"] == "unix:path=/runtime/a11y.sock"
        and "LD_LIBRARY_PATH" not in os.environ
    )
    plan = json.loads(Path("../access.json").read_bytes())
    headers = json.loads(REQUEST.read_bytes())[MODE]
    SEED.write_text(SEED_SQL)
    Atspi.init()
    Atspi.set_timeout(1000, 1500)
    SqlApp.bus = Gio.DBusConnection.new_for_address_sync(
        os.environ["AT_SPI_BUS_ADDRESS"],
        Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT | Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION,
        None,
        None,
    )
    try:
        for case, mode in plan.items():
            assert headers[case]["id"] == case and Path(case).name == case
            if FOLDER.exists():
                FOLDER.rename(ROOT / (case + "-previous"))
            print("  observing", case, mode, flush=True)
            AccessCase(headers[case]).run(mode)
    finally:
        kill_apps()
        SqlApp.bus.close_sync(None)
        Atspi.exit()


if __name__ == "__main__":
    main()
