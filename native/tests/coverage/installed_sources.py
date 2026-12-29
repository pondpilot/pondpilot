"""Exercise installed local imports and discovery, using private files and the live accessibility tree."""

import ctypes
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import struct
import subprocess
import sys
import time


def prepare(work, cli):
    # Run on the host. Neither the fixture writers nor the CLI are in the
    # installed application's private filesystem or its executable search path.
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    import installed_formats
    import openpyxl

    folder = work / "source-fixtures"
    folder.mkdir()
    installed_formats.prepare(work, cli)
    for path in (work / "conversion").glob("in_*"):
        shutil.copyfile(path, folder / path.name)
    sample = "regional_sales_metrics_2024.csv"
    shutil.copyfile(Path(__file__).resolve().parents[3] / "docs/sample-data" / sample, folder / sample)

    def database(name, sql):
        subprocess.run([cli, "-no-agent", "-init", "/dev/null", "-bail", folder / name, "-c", sql],
                       env=dict(HOME=str(work), TMPDIR=str(work / "tmp"), PATH="/usr/bin:/bin"), check=True, timeout=30)

    database("in_duckdb.duckdb", f"CREATE TABLE t AS {installed_formats.PAIRS}; "
             "CREATE SCHEMA s; CREATE VIEW s.v AS SELECT * FROM main.t ORDER BY id;")
    shutil.copyfile(folder / "in_duckdb.duckdb", folder / "in_db.db")
    database("view.duckdb", "CREATE VIEW test_view AS SELECT 1 AS value;")
    database("C.duckdb", "CREATE TABLE t AS SELECT 1 AS id, 4 AS n;")
    database("catalog.duckdb", "CREATE TABLE sales_by_region_totals AS SELECT 9 AS total;")
    database("a.b.duckdb", "CREATE SCHEMA c; CREATE SCHEMA untouched; CREATE TABLE c.events AS SELECT 11 AS id; "
             "CREATE TABLE untouched.events AS SELECT 33 AS id;")
    database("a.duckdb", 'CREATE SCHEMA "b.c"; CREATE TABLE "b.c".events AS SELECT 22 AS id;')
    cases = json.loads((work / "request.json").read_bytes())["x11"]
    if "source.lazy" in cases:
        statements = "".join(f"CREATE TABLE tail.t{i:04}(id INTEGER);" for i in range(1024))
        columns = ", ".join(f"{i} AS col_{i:04}" for i in range(1, 1026))
        database("wide.duckdb", "BEGIN; CREATE SCHEMA tail;" + statements +
                 f"CREATE TABLE tail.t1024 AS SELECT {columns}; COMMIT;")
    for change in [False, True]:
        book = openpyxl.Workbook()
        book.active.title = "Employees"
        book.active.append(["id", "region"] if change else ["id"])
        book.active.append([14, "West"] if change else [7])
        detail = book.create_sheet("Orders" if change else "Products")
        detail.append(["value"])
        detail.append([501 if change else 17])
        book.save(folder / ("changed.xlsx" if change else "company.xlsx"))
    book = openpyxl.Workbook()
    book.active.title = "Sales Q1"
    book.active.append(["unit price"])
    book.active.append([5])
    book.save(folder / "Summary.xlsx")
    if any(key.startswith("duck.") or "." not in key for key in cases):
        database("test.duckdb", "CREATE TABLE sample (id INTEGER, value TEXT); INSERT INTO sample VALUES (1, 'test');")
        database("startup_database.duckdb", "CREATE TABLE startup_table (id INTEGER, description VARCHAR); "
                 "INSERT INTO startup_table VALUES (1, 'restored');")
        database("testdb.duckdb", "CREATE OR REPLACE VIEW testview AS SELECT 1 AS value;")
        database("external.duckdb", 'CREATE TABLE "West ""net""" AS SELECT 91 AS n;')
        import pyarrow as pa
        import pyarrow.parquet as parquet

        parquet.write_table(pa.table({"col": ["data3"]}), folder / "a.parquet")
        if set(cases).intersection(["f88037e51a6738a1", "452c945734322634", "duck.tree", "duck.rename",
                                    "duck.spreadsheet", "duck.copy-qualified"]):
            subprocess.run(["node", Path(__file__).with_name("source-books.mjs"), folder], check=True, timeout=15)


if __name__ == "__main__" and sys.argv[1:2] == ["--prepare"]:
    prepare(Path(sys.argv[2]), sys.argv[3])
    sys.exit(0)


from installed_evidence import MODE, REQUEST, installed_process, mapped_driver, screenshot  # noqa: E402
from installed_sql import SqlApp, click, digest, labels as live_labels, selector  # noqa: E402
from workspace import (  # noqa: E402
    Atspi, FOLDER, OWNER, STATE, X11, active, clipboard_text, keys, kill_apps,
    locked, persisted, run, until, walk, workspace,
)
from gi.repository import Gio  # noqa: E402


ROOT = Path.cwd()
FIXTURES = ROOT.parent / "source-fixtures"
SEED = ROOT / "Start.sql"
SEED_SQL = "SELECT 99 AS unexecuted"
IGNORED = [".git", ".svn", ".hg", "node_modules", ".venv", ".env", ".idea",
           ".vscode", ".settings", ".project", ".cache", "__pycache__"]
WATCHED = 0x3ef  # IN_ACCESS, MODIFY, ATTRIB, CLOSE_WRITE, OPEN, MOVE, CREATE, DELETE


def mixed(text):
    return "".join(c.upper() if i % 2 else c for i, c in enumerate(text))


def manifest(parent):
    return {str(p.relative_to(parent)): dict(bytes=p.stat().st_size, sha256=digest(p))
            for p in sorted(parent.rglob("*")) if p.is_file()}


class Watch:
    """Observe the exact files (and ignored directories), even transient opens."""

    def __init__(self, paths):
        self.paths = {}
        libc = ctypes.CDLL(None, use_errno=True)
        self.fd = libc.inotify_init1(os.O_NONBLOCK | os.O_CLOEXEC)
        assert self.fd >= 0
        for path in paths:
            handle = libc.inotify_add_watch(self.fd, os.fsencode(path), WATCHED)
            assert handle >= 0 and handle not in self.paths
            self.paths[handle] = str(path)

    def finish(self):
        events = []
        try:
            while True:
                data = os.read(self.fd, 65536)
                offset = 0
                while offset < len(data):
                    watch, mask, _, size = struct.unpack_from("iIII", data, offset)
                    events.append([self.paths[watch], mask])
                    offset += 16 + size
        except BlockingIOError:
            return dict(paths=list(self.paths.values()), events=events)
        finally:
            os.close(self.fd)


def clipboard():
    if X11:
        return run("xclip", "-selection", "clipboard", "-out", "-target", "UTF8_STRING", check=False)
    return run("wl-paste", "--type", "text/plain;charset=utf-8", "--no-newline", check=False)


def labels(app):
    return until("current explorer controls", lambda: live_labels(app))


@contextmanager
def chooser(directory):
    # The package runner has a private bus without service activation.
    # Start just these processes for the picker case and reap them before
    # restoring the no-portal fallback used by the other source cases.
    config = ROOT / "chooser-config" / directory.name
    portals = config / "xdg-desktop-portal"
    portals.mkdir(parents=True)
    (portals / "portals.conf").write_text("[preferred]\ndefault=none\norg.freedesktop.impl.portal.FileChooser=gtk\n")
    env = dict(os.environ, XDG_CONFIG_HOME=str(config), GSETTINGS_BACKEND="keyfile", GTK_USE_PORTAL="0")
    # The default GTK chooser is taller than the private 860 px X11 display.
    # Keep the selected files, affirmative action and cancel button in frame.
    for key, value in [("startup-mode", "cwd"), ("window-size", "(960, 640)")]:
        subprocess.run(["gsettings", "set", "org.gtk.Settings.FileChooser", key, value],
                       check=True, env=env, timeout=5)
    peers = {}
    with Path("chooser.log").open("wb") as log:
        try:
            for program, bus in [("xdg-permission-store", "impl.portal.PermissionStore"),
                                 ("xdg-desktop-portal-gtk", "impl.portal.desktop.gtk"),
                                 ("xdg-desktop-portal", "portal.Desktop")]:
                peer = subprocess.Popen(["/usr/lib/" + program], cwd=directory, env=env,
                                        stdout=log, stderr=log)
                peers[program] = peer
                run("gdbus", "wait", "--session", "--timeout", "4", "org.freedesktop." + bus)
                assert peer.poll() is None
            yield peers["xdg-desktop-portal-gtk"].pid
        finally:
            for proc in reversed(list(peers.values())):
                proc.terminate()
                try:
                    proc.wait(3)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait()


def registration(state):
    return dict(folders=state["folders"],
                sources=[{k: v for k, v in item.items() if k != "recent"} for item in state["sources"]])


def handles(app, paths):
    matches = set()
    for fd in Path(f"/proc/{app.process.pid}/fd").iterdir():
        try:
            path = fd.readlink()
        except FileNotFoundError:
            continue
        if path in paths:
            matches.add(str(path))
    return sorted(matches)


def tree(names):
    return [name for name in names if name.startswith(
        ("Actions for ", "Toggle columns for ", "Workbook actions for ", "Database actions for ",
         "Diagram of ", "⌄ ", "› ", "✓ ", "− ", "    ", "No matching data sources", "Drop files ",
         "Clear filter", "Open files…", "0 of ", "1 of ", "Local Files"))
        and not name.endswith(".sql")]


FILE_TYPES = ("All file types", "CSV", "JSON", "TSV", "Parquet", "Excel", "Stata")


def type_choices(app, names):
    """The open menu of file types, with the state of its boxes as a mark."""
    if FILE_TYPES[0] not in names:
        return []

    def checked(name):
        node = app.find(name)
        node.clear_cache()
        return node.get_state_set().contains(Atspi.StateType.CHECKED)

    boxes = {name: checked(name) for name in FILE_TYPES if name in names}
    some = any(on for name, on in boxes.items() if name != FILE_TYPES[0])
    return [("✓" if on else "−" if name == FILE_TYPES[0] and some else " ") + "   " + name
            for name, on in boxes.items()]


def tab_state(tab):
    return {key: tab["info"][key] for key in ("kind", "binding", "object", "id", "name")}


class ImportCase:
    app_type = SqlApp
    seed = SEED

    def __init__(self, header):
        self.header = header
        self.case = header["id"]
        self.inputs = ROOT / "inputs" / self.case
        self.inputs.mkdir(parents=True)
        self.folder = Path("evidence") / self.case
        self.folder.mkdir(parents=True)
        self.log = self.folder / "input.log"
        self.log.write_text(json.dumps(header) + "\n")
        self.app = None
        self.index = 0

    def emit(self, event, **details):
        with self.log.open("a", encoding="utf-8") as stream:
            print(json.dumps(dict(ns=time.monotonic_ns(), event=event, **details), ensure_ascii=False), file=stream)

    def fixture(self, name, target=None):
        path = self.inputs / (target or name)
        path.parent.mkdir(parents=True, exist_ok=True)
        return Path(shutil.copyfile(FIXTURES / name, path))

    def changed(self):
        self.emit("changed", inputs=manifest(self.inputs))

    def watch(self, paths):
        return Watch(paths)

    def observed(self, paths):
        return handles(self.app, paths)

    def choose(self, paths):
        with chooser(paths[0].parent) as pid:
            self.emit("portal", pid=pid, backend=Path(f"/proc/{pid}/exe").readlink().name)
            self.click("Add data source")
            self.click("Add files")
            self.gtk_choose(pid, paths, capture="chooser.png")

    def text_file(self, name, contents):
        path = self.inputs / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(contents)
        return path

    def launch(self, *paths):
        if not paths and not FOLDER.exists():
            paths = (SEED,)
        originals = manifest(self.inputs)
        self.app = self.app_type(self.case, *paths)
        self.app.find("Search explorer")
        self.app.focus()
        persisted("saved workspace", lambda s: s["tabs"])
        if SEED in paths:
            self.app.text(SEED_SQL)
        assert locked()
        self.emit("launch", **installed_process(self.app.process, self.header, paths), cwd=str(ROOT),
                  driver=mapped_driver(self.app.process), owner=digest(OWNER), lock=locked(),
                  inputs=originals, arguments=list(map(str, paths)))

    def quit(self):
        self.app.quit()
        self.emit("quit", exit=self.app.process.returncode, pid=self.app.process.pid, lock=locked(),
                  owner=OWNER.exists(), database=digest(FOLDER / "pondpilot.db"), workspace=digest(STATE),
                  inputs=manifest(self.inputs), **registration(workspace()))
        self.app = None

    def click(self, label):
        target = click(self.app, label)
        self.emit("click", target=target)
        return target

    def edit(self, text, field="SQL editor"):
        if field == "Destination":
            self.app.focus()
            entry = self.app.find(field, lambda n: n.get_state_set().contains(Atspi.StateType.EDITABLE))
            assert entry.grab_focus()
            until("destination focus", lambda: entry.get_state_set().contains(Atspi.StateType.FOCUSED))
            with clipboard_text(str(text)):
                keys("ctrl+a", "ctrl+v")
                until("destination paste", lambda: Atspi.Text.get_text(entry, 0, -1) == str(text))
        else:
            self.app.edit(str(text), field)
        self.emit("edit", field=field, text=str(text))

    def press(self, shortcut):
        self.app.focus()
        keys(shortcut)
        self.emit("key", shortcut=shortcut)

    def frame(self, name="frame.png"):
        self.emit("frame", name=name, sha256=screenshot(self.folder / name))

    def scrolled_tree(self, last):
        """Every row of a long explorer. Only those near the screen exist at a time."""
        from installed_grid import WaylandPointer, bounds, coords
        rows = tree(labels(self.app))
        start = coords(bounds(self.app.find("⌄  tail")))
        device = None if X11 else WaylandPointer()
        try:
            for _ in range(120):
                if last in rows:
                    return rows
                if X11:
                    run("xdotool", "mousemove", str(start[0]), str(start[1]))
                    subprocess.run(["xdotool", "click", "--repeat", "12", "--delay", "4", "5"], check=True, timeout=5)
                else:
                    device.move(*start)
                    device.deliver(3, 0, (400 * 256) & 0xffffffff)
                time.sleep(0.25)
                rows += [n for n in tree(labels(self.app)) if n not in rows]
        finally:
            if device:
                device.close()
        raise AssertionError("The explorer ended before " + last)

    def record(self, step, complete=None, **details):
        # The workspace is saved before the explorer draws its rows. Record what
        # it settles on. An empty tree is still a valid observation.
        saved = registration(workspace())
        rows, steady = None, 0
        deadline = time.monotonic() + 4
        while steady < 3 and time.monotonic() < deadline:
            names = labels(self.app)
            seen = tree(names)
            busy = (saved["sources"] and not seen) or any(n.startswith("Updating sources") for n in names)
            steady = steady + 1 if seen == rows and not busy else 0
            rows = seen
            time.sleep(0.06)
        self.emit("state", step=step, **saved, tree=complete or rows + type_choices(self.app, names), **details)

    def add(self, path):
        self.click("Add data source")
        self.click("Add folder" if path.is_dir() else "Add files")
        # No portal is running in this private session. Exercise the app's
        # real fallback and record it separately from native picker coverage.
        self.relink(path)

    def relink(self, path):
        self.edit(path, "File or folder path")
        self.click("Open")

    def registered(self, count):
        return persisted(f"{count} local sources", lambda s: len(s["sources"]) == count)

    def copied(self, target):
        with clipboard_text("awaiting copy"):
            if not X11:
                # Sway requires a recent input serial for clipboard ownership.
                # Shift alone provides one without closing an open menu.
                self.press("Shift_L")
            self.click(target)

            def changed():
                data = clipboard()
                return data if data and data != b"awaiting copy" else None

            return until("new clipboard contents", changed)

    def grid(self, leaf, total, name=None, qualified=None):
        tab = active(persisted("visible preview for " + leaf, lambda s:
                     active(s)["info"]["kind"] == "file"
                     and (name is None or active(s)["info"]["name"] == name)
                     and (qualified is None or active(s)["info"]["object"] == qualified)
                     and active(s)["cache"]["total"] == total))
        self.app.find("Refresh")
        if "Saved preview" in labels(self.app):
            self.click("Refresh")
        self.app.find("Copy table")
        grid = self.app.find(lambda n: n.startswith("Result grid.")).get_name()
        data = self.copied("Copy table")
        self.index += 1
        file = f"grid-{self.index}.tsv"
        (self.folder / file).write_bytes(data)
        self.emit("grid", leaf=leaf, tab=tab_state(tab), grid=grid, file=file,
                  sha256=hashlib.sha256(data).hexdigest(), **{k: tab["cache"][k]
                  for k in ("headers", "types", "rows", "total")})

    def open(self, leaf, total, name=None, qualified=None):
        self.app.find("Toggle columns for " + leaf)
        self.click("Actions for " + leaf)
        self.click("Open in tab")
        self.grid(leaf, total, name, qualified)

    def query(self, sql, deny=False, failure="Line 1, statement 1\n", review=None, reuse=False):
        previous = active(workspace())["info"]["id"]
        if not reuse:
            self.click("Create new query")
        self.edit(sql)
        self.click("Run all")
        if review:
            self.app.find("Review database access")
            self.emit("review", shown=self.app.find(lambda text: str(review) in text).get_name())
            self.frame("review.png")
            self.click("Attach read-only")
        if deny:
            error = self.app.find(lambda n: n.startswith(failure)).get_name()
        else:
            self.app.find("Copy table")
            error = None
        # The denied read intentionally repeats the successful SELECT. The
        # previous tab can still be the latest autosave when its error appears.
        tab = active(persisted("query outcome", lambda s: (active(s)["info"]["id"] == previous) == reuse
                     and active(s)["sql"] == sql and (deny or active(s)["cache"]["headers"])))
        self.emit("query", tab=tab_state(tab), sql=tab["sql"], error=error,
                  **{k: tab["cache"][k] for k in ("headers", "types", "rows", "total")})
        return tab

    def read(self, path, deny):
        self.query("SELECT size AS bytes FROM read_blob('" + str(path).replace("'", "''") + "')", deny)

    def file(self, ext):
        path = self.fixture(f"in_{ext}.{ext}")
        name = path.stem
        database = ext in ("duckdb", "db")
        workbook = ext == "xlsx"
        total = 5 if ext in ("dta", "sas7bdat") else 3 if ext in ("sav", "zsav", "por", "xpt") else 205
        leaves = ([("t", 205, "t"), ("v", 205, "v")] if database else
                  [("Sales", 205, name + "_Sales"), ("Other", 1, name + "_Other")] if workbook else
                  [(name, total, name)])
        for repeat in (False, True):
            self.launch()
            if not repeat:
                self.add(path)
            self.registered(2 if workbook else 1)
            if database or workbook:
                self.edit(name, "Filter by name")
            for label, _, _ in leaves:
                self.app.find("Toggle columns for " + label)
            self.record("restored" if repeat else "registered")
            for label, size, alias in leaves:
                self.open(label, size, alias)
                if label == leaves[0][0]:
                    self.frame("reopened.png" if repeat else "frame.png")
            if not repeat:
                self.quit()
        self.read(path, False)
        self.click(("Database actions for " if database else "Workbook actions for " if workbook else "Actions for ") + name)
        self.click("Remove workbook…" if workbook else "Remove…")
        self.click("Remove")
        self.registered(0)
        watch = Watch([path])
        try:
            self.read(path, True)
        finally:
            observed = watch.finish()
        self.record("removed", watch=observed, handles=handles(self.app, [path]))
        self.frame("revoked.png")

    def database(self, original):
        path = self.fixture("view.duckdb", original + ".duckdb")
        self.launch()
        self.add(path)
        alias = self.registered(1)["sources"][0]["alias"]
        label = alias if alias == original else f"{alias} ({original})"
        expansion = self.app.find(lambda n: n in ("›  " + label, "⌄  " + label)).get_name()
        if expansion.startswith("›"):
            self.click(expansion)
        schema = self.app.find(lambda n: n in ("›  main", "⌄  main")).get_name()
        if schema.startswith("›"):
            self.click(schema)
        self.app.find("Toggle columns for test_view")
        self.record("expanded", tab=tab_state(active(workspace())))
        self.click("Actions for test_view")
        quoted = self.copied("Copy full name").decode()
        self.emit("clipboard", text=quoted)
        self.query("SELECT * FROM " + quoted)
        self.frame()

    def ignored(self, key):
        names = {re.sub("[^a-z]+", "", s): s for s in IGNORED}
        empty = key == "ignore"
        trials = [("empty", list(map(mixed, IGNORED)))] if empty else [
            ("lower", [names[key]]), ("mixed", [mixed(names[key])]),
        ]
        for trial, spellings in trials:
            self.text_file(f"{trial}/note.txt" if empty else f"{trial}/visible.csv", "id\n1\n")
            for spelling in spellings:
                self.text_file(f"{trial}/{spelling}/hidden.csv", "id\n999\n")
        self.launch()
        for i, (trial, spellings) in enumerate(trials):
            root = self.inputs / trial
            hidden = [root / name / "hidden.csv" for name in spellings]
            watched = [*hidden, *(p.parent for p in hidden)]
            if empty:
                watched.append(root / "note.txt")
            watch = Watch(watched)
            try:
                self.add(root)
                persisted("root registered", lambda s: str(root) in s["folders"])
                if empty:
                    self.app.find("Open files…")
                    self.click("Refresh data explorer")
                    self.app.find("Open files…")
                else:
                    self.registered(1)
                    self.edit("visible", "Filter by name")
                    self.open("visible", 1, "visible")
                    self.click("Clear filter")
                self.record(trial)
                self.frame("mixed.png" if i else "frame.png")
                for path in hidden:
                    self.read(path, True)
                self.click("Actions for " + str(root))
                self.click("Remove folder…")
                self.click("Remove folder")
                persisted("folder disconnected", lambda s: not s["folders"] and not s["sources"])
            finally:
                observed = watch.finish()
            self.record("removed", watch=observed, handles=handles(self.app, watched))

    def sample(self):
        name = "regional_sales_metrics_2024.csv"
        path = self.fixture(name, "Sales regions 2024.csv")
        self.launch(path)
        self.registered(1)
        self.grid(path.stem, 36, path.stem)
        self.record("opened", original=digest(FIXTURES / name), originalName=name)
        self.frame()

    def rename(self, old, new, invalid=False):
        self.click("Actions for " + old)
        self.click("Rename")
        if invalid:
            for value in ["   ", "orders"]:
                self.edit(value, "Name")
                self.click("Save")
                error = self.app.find("Choose an unused alias.").get_name()
                self.record("refused", error=error)
                self.frame("empty.png" if value.isspace() else "duplicate.png")
        self.edit(new, "Name")
        self.click("Save")
        persisted("new alias", lambda s: any(item["alias"] == new for item in s["sources"]))
        self.app.find("Toggle columns for " + new + " (" + old + ")")
        self.record("renamed")

    def joined(self):
        left = self.text_file("A.csv", "id,n\n1,2\n")
        right = self.text_file("B.tsv", "id\tn\n1\t3\n")
        database = self.fixture("C.duckdb")
        self.launch(left, right, database, SEED)
        self.registered(3)
        self.record("registered")
        sql = ('SELECT a.id, a.n + b.n + c.n AS total FROM pondpilot.main."A" a '
               'JOIN pondpilot.main."B" b USING (id) JOIN "C".main.t c USING (id) ORDER BY a.id')
        self.query(sql)
        self.frame("before.png")
        self.rename("B", 'West "net"')
        self.query(sql.replace('"B"', '"West ""net"""'))
        self.frame()

    def invalid_alias(self):
        second = self.text_file("daily.csv", "id\n14\n")
        orders = self.text_file("orders.csv", "id\n7\n")
        self.launch(second, orders)
        self.registered(2)
        self.grid("orders", 1, "orders")
        self.record("registered")
        self.rename("daily", 'West "net"', invalid=True)
        self.query('SELECT id FROM pondpilot.main."West ""net"""')
        self.frame()

    def moved(self):
        path = self.text_file("original.csv", "id\n19\n23\n")
        moved = path.with_name("moved file.csv")
        self.launch(path)
        self.grid("original", 2, "original")
        self.record("registered")
        path.rename(moved)
        self.emit("moved", inputs=manifest(self.inputs))
        self.click("Refresh data explorer")
        self.app.find("!")
        self.click("Actions for original")
        self.click("Show error…")
        warning = self.app.find(lambda n: n.startswith("File unavailable.")).get_name()
        self.record("missing", warning=warning)
        self.frame("missing.png")
        self.click("Relink or replace…")
        self.relink(moved)
        persisted("new path", lambda s: any(item["path"] == str(moved) for item in s["sources"]))
        label = "original (moved file)"
        self.open(label, 2, "original")
        self.record("relinked")
        self.frame()
        self.quit()
        self.launch()
        self.open(label, 2, "original")
        self.record("restored")
        self.frame("reopened.png")

    def access(self):
        private = self.text_file("private/inside.csv", "id\n81\n")
        public = self.text_file("public.csv", "id\n54\n")
        folder = private.parent
        self.launch(public)
        self.add(folder)
        self.registered(2)
        self.edit("inside", "Filter by name")
        self.open("inside", 1, "inside")
        self.record("registered")
        self.quit()
        mode = folder.stat().st_mode & 0o777
        folder.chmod(0)
        try:
            assert not os.access(private, os.R_OK)
            self.emit("permission", path=str(folder), mode=folder.stat().st_mode & 0o777, read=False)
            self.launch()
            self.app.find("Toggle columns for public")
            self.edit("inside", "Filter by name")
            self.app.find("!")
            self.click("Actions for inside")
            self.click("Show error…")
            warning = self.app.find(lambda n: n.startswith("File unavailable.")).get_name()
            self.record("lost", warning=warning)
            self.frame("lost.png")
            self.press("Escape")
            self.click("Clear filter")
            self.query("SELECT id FROM pondpilot.main.public")
        finally:
            folder.chmod(mode)
        self.emit("permission", path=str(folder), mode=folder.stat().st_mode & 0o777, read=os.access(private, os.R_OK))
        self.add(folder)
        self.click("Refresh data explorer")
        self.edit("inside", "Filter by name")
        self.app.find("Toggle columns for inside")
        self.query("SELECT id FROM pondpilot.main.inside")
        self.record("restored")
        self.frame()

    def workbook(self):
        path = self.fixture("company.xlsx")
        self.launch(path)
        self.registered(2)
        self.edit("company", "Filter by name")
        self.app.find("Toggle columns for Products")
        self.open("Employees", 1, "company_Employees")
        self.record("registered")
        self.frame("before.png")
        replacement = self.fixture("changed.xlsx")
        replacement.replace(path)
        self.emit("replacement", inputs=manifest(self.inputs), replacement=digest(FIXTURES / "changed.xlsx"))
        self.click("Refresh data explorer")
        persisted("new sheet", lambda s: any(item["sheet"] == "Orders" for item in s["sources"])
                  and active(s)["cache"]["headers"] == ["id", "region"])
        for repeat in [False, True]:
            if repeat:
                self.launch()
                self.edit("company", "Filter by name")
            self.app.find("Toggle columns for Orders")
            self.open("Employees", 1, "company_Employees")
            self.frame("reopened.png" if repeat else "frame.png")
            self.open("Orders", 1, "company_Orders")
            self.record("restored" if repeat else "changed")
            self.query("SELECT view_name FROM duckdb_views() WHERE starts_with(view_name, 'company_') ORDER BY 1")
            if not repeat:
                self.quit()

    def fuzzy(self):
        self.text_file("work/quarter/sales_by_region.csv", "id\n3\n")
        self.text_file("work/quarter/users.json", '[{"id":2}]')
        catalog = self.fixture("catalog.duckdb")
        self.launch(catalog, SEED)
        self.add(self.inputs / "work")
        self.registered(3)
        self.app.find("›   work")
        self.app.find("›  catalog")
        self.record("collapsed")
        self.edit("SlSbYr", "Filter by name")
        self.app.find("Toggle columns for sales_by_region")
        self.app.find("Toggle columns for sales_by_region_totals")
        self.record("matched")
        self.frame()
        self.edit("no_such_object", "Filter by name")
        self.app.find("No matching data sources")
        self.record("absent")
        self.frame("empty.png")
        self.click("Clear filter")
        self.app.find("›   work")
        self.record("cleared")
        self.click("›   work")
        self.click("›   quarter")
        self.click("›  catalog")
        self.app.find("Toggle columns for users")
        self.app.find("Toggle columns for sales_by_region_totals")
        self.record("expanded")
        self.frame("expanded.png")

    def types(self):
        orders = self.text_file("orders.csv", "id\n7\n")
        people = self.text_file("people.json", '[{"id":2}]')
        catalog = self.fixture("catalog.duckdb")
        self.launch(people, catalog, orders)
        self.registered(3)
        self.grid("orders", 1, "orders")
        self.record("registered")
        self.click("Files")
        self.app.find("All file types")
        self.record("available")
        self.click("All file types")
        self.click("CSV")
        self.record("csv")
        self.click("JSON")
        self.record("both")
        self.frame("types.png")
        self.press("Escape")
        self.app.find("Toggle columns for orders")
        self.record("filtered")
        self.frame()
        self.click("Files")
        self.click("All file types")
        self.press("Escape")
        self.app.find("Clear filter")
        self.record("none")
        self.frame("none.png")
        self.click("Show all")
        self.app.find("Database actions for catalog")
        self.record("all")
        self.grid("orders", 1, "orders")
        self.frame("all.png")

    def names(self):
        orders = self.text_file("orders.csv", "unit price\n12\n")
        book = self.fixture("Summary.xlsx")
        self.launch(book, orders)
        self.registered(2)
        self.rename("orders", 'West "net"')
        self.click("›  Summary")
        for i, (label, kind) in enumerate([('West "net" (orders)', "BIGINT"), ("Sales Q1", "DOUBLE")]):
            for action in ["Copy name", "Copy full name"]:
                self.click("Actions for " + label)
                self.app.find(action)
                if action == "Copy name":
                    self.frame("sheet.png" if i else "frame.png")
                identifier = self.copied(action).decode()
                self.emit("clipboard", text=identifier)
            self.click("Toggle columns for " + label)
            self.emit("clipboard", text=self.copied("Copy unit price, " + kind).decode())
            self.click("Actions for " + label)
            self.click("Create a query")
            tab = active(persisted("new source script", lambda s: active(s)["info"]["kind"] == "script"
                         and active(s)["sql"] == "SELECT *\nFROM " + identifier))
            self.app.text(tab["sql"])
            self.emit("created", tab=tab_state(tab), sql=tab["sql"], headers=tab["cache"]["headers"],
                      versions=tab["info"]["versions"])
        self.frame("query.png")

    def diagnostics(self):
        # Exceed 20 MiB, then preserve every payload byte in 20,481 records.
        count = 20481
        part = "x" * 1024
        path = self.text_file("long.csv", "id,content\n1," + part * count + "\n")
        self.launch()
        self.add(path)
        self.click(lambda name: name.startswith("Cannot add files") and "long.csv" in name)
        details = self.copied("Copy details").decode()
        self.record("failure", message=details, inputs=manifest(self.inputs))
        self.frame("error.png")
        with path.open("w") as stream:
            print("id,content", file=stream)
            for i in range(1, count + 1):
                print(f"{i},{part}", file=stream)
        self.emit("repaired", inputs=manifest(self.inputs))
        self.add(path)
        self.registered(1)
        tab = active(persisted("repaired CSV", lambda s: active(s)["cache"]["total"] == count))
        self.app.find("Copy table")
        self.record("repaired", headers=tab["cache"]["headers"], total=tab["cache"]["total"])
        self.query("SELECT count(*) AS rows, count(DISTINCT id) AS ids, min(id) AS lo, max(id) AS hi, "
                   "sum(length(content)) AS bytes, bool_and(content = repeat('x', 1024)) AS intact FROM long")
        self.frame()

    def clipboard_import(self):
        self.launch()
        for i, (mode, data, issue, fixed) in enumerate([
            ("CSV", " ", "The clipboard is empty.", "id,n\n1,3\n"),
            ("TSV", "name\none", "Use tab-separated columns in the first row.", "id\tn\n2\t6\n"),
            ("JSON", '{"n":', "Paste a valid JSON object or array.", '[{"id":3,"n":9}]'),
        ]):
            for valid, text in [(False, data), (True, fixed)]:
                self.app.focus()
                with clipboard_text(text):
                    self.emit("supply", mode=mode, text=clipboard().decode())
                    self.click("Add data source")
                    self.click("Paste " + mode)
                    self.app.find("Import " + mode + " from clipboard")
                    if text.strip():
                        self.app.find(text.splitlines()[0])
                    else:
                        self.app.find("No clipboard text available")
                name = "corrected_" + mode.lower()
                self.edit(name, "Table name")
                self.click("Import")
                if valid:
                    self.grid(name, 1, name)
                    self.record("accepted", staging=manifest(FOLDER / "clipboard"))
                else:
                    message = self.app.find(issue).get_name()
                    self.record("invalid", message=message, staging=manifest(FOLDER / "clipboard"))
                    self.frame(f"invalid-{i}.png")
                    self.click("Cancel")
        self.query("SELECT table_name FROM duckdb_tables() WHERE NOT internal ORDER BY 1")
        self.frame()

    def selection(self, name, expected):
        self.app.focus()
        item = self.app.find(name)
        assert item.grab_focus()
        self.app.find(name, lambda n: n.get_state_set().contains(Atspi.StateType.FOCUSED))
        self.emit("focus", target=name)
        self.press("ctrl+a")
        target = f"{expected} selected    •••"
        self.app.find(target)
        self.record("selected", count=self.app.find(target).get_name())
        self.frame("frame.png" if expected == 3 else "filtered.png")
        self.click(target)
        self.emit("clipboard", text=self.copied("Copy full names").decode())
        self.app.find(target)
        assert self.app.find(name).grab_focus()
        self.press("Escape")
        until("selection released", lambda: target not in labels(self.app))
        self.record("cleared", selected=[n for n in labels(self.app) if " selected    •••" in n])

    def focus(self):
        self.text_file("tree/open/orders.csv", "n\n1\n")
        self.text_file("tree/open/report_a.csv", "n\n2\n")
        self.text_file("tree/open/report_b.csv", "n\n3\n")
        self.text_file("tree/closed/hidden.csv", "n\n4\n")
        self.launch()
        self.add(self.inputs / "tree")
        self.registered(4)
        self.click("›   tree")
        self.click("›   open")
        self.app.find("›   closed")
        self.selection("orders", 3)
        self.edit("report", "Filter by name")
        self.selection("report_a", 2)
        self.click("Clear filter")
        self.app.find("›   closed")
        assert self.app.find("SQL editor").grab_focus()
        self.app.find("SQL editor", lambda n: n.get_state_set().contains(Atspi.StateType.FOCUSED))
        self.emit("focus", target="SQL editor")
        self.press("ctrl+a")
        editor = self.app.find("SQL editor", lambda n: Atspi.Text.get_n_selections(n) == 1)
        span = Atspi.Text.get_selection(editor, 0)
        self.record("editor", sql=Atspi.Text.get_text(editor, 0, -1), span=[span.start_offset, span.end_offset],
                    selected=[n for n in labels(self.app) if " selected    •••" in n])
        self.frame("editor.png")

    def multi(self):
        from installed_grid import WaylandPointer, bounds, coords, point

        alpha = self.text_file("alpha.csv", "id\n1\n")
        beta = self.text_file("beta.csv", "id\n2\n")
        self.text_file("owned/child.csv", "id\n3\n")
        self.launch(alpha, beta, SEED)
        self.add(self.inputs / "owned")
        self.registered(3)
        self.click("›   owned")
        device = None if X11 else WaylandPointer()
        try:
            for count in [3, 2]:
                for name in (["alpha", "child", "beta"] if count == 3 else ["alpha", "beta"]):
                    button = self.app.find(name, lambda n: n.get_action_iface() and n.get_n_actions())
                    pos = coords(bounds(button))
                    point(device, pos, mod="ctrl")
                    self.emit("pointer", key="ctrl", target=name, position=pos)
                self.click(f"{count} selected    •••")
                self.app.find(f"2 of {count}")
                self.click("Remove selected…")
                message = self.app.find(f"Removing 2 of {count} selected sources.").get_name()
                self.record("confirmation", message=message)
                self.frame("frame.png" if count == 3 else "eligible.png")
                if count == 3:
                    self.click("Cancel")
                    self.click("3 selected    •••")
                    self.click("Clear selection")
                    self.record("cancelled")
                else:
                    self.click("Remove")
        finally:
            if device:
                device.close()
        self.registered(1)
        self.open("child", 1, "child")
        self.record("removed")
        self.frame("remaining.png")

    def lazy(self):
        path = self.fixture("wide.duckdb")
        path.chmod(0o444)
        self.launch(path, SEED)
        self.registered(1)
        self.app.find("›  wide")
        self.record("collapsed")
        self.click("›  wide")
        self.app.find("⌄  tail")
        everything = self.scrolled_tree("Toggle columns for t1024")
        self.record("expanded", everything, mode=path.stat().st_mode & 0o777,
                    columns=[n for n in labels(self.app) if n.startswith("Copy col_")])
        self.edit("t1024", "Filter by name")
        self.click("Toggle columns for t1024")
        self.app.find("Copy col_1025, INTEGER")
        columns = [n for n in labels(self.app) if n.startswith("Copy col_")]
        self.record("columns", columns=columns)
        from installed_grid import WaylandPointer, bounds, coords

        # AT-SPI exposes off-screen children too. Move the actual explorer
        # viewport to the last column before activating it and back to the table.
        device = None if X11 else WaylandPointer()
        try:
            start = coords(bounds(self.app.find("Toggle columns for t1024")))
            _, y, _, h = bounds(self.app.find("Filter by name"))
            top = y + h
            bottom = bounds(self.app.find("⌄  Queries"))[1]
            for down in [True, False]:
                if X11:
                    run("xdotool", "mousemove", str(start[0]), str(start[1]))
                    subprocess.run(["xdotool", "click", "--repeat", "1200", "--delay", "2",
                                    "5" if down else "4"], check=True, timeout=15)
                else:
                    device.move(*start)
                    device.deliver(3, 0, ((30000 if down else -30000) * 256) & 0xffffffff)
                target = "Copy col_1025, INTEGER" if down else "Actions for t1024"
                node = self.app.find(target)

                def visible():
                    box = bounds(node)
                    return box if top <= box[1] and box[1] + box[3] <= bottom else None

                rect = until("visible explorer target", visible)
                self.emit("scroll", down=down, position=start, target=target, bounds=rect, top=top, bottom=bottom)
                if down:
                    self.frame()
                    self.emit("clipboard", text=self.copied(target).decode())
        finally:
            if device:
                device.close()
        self.click("Actions for t1024")
        name = self.copied("Copy full name").decode()
        self.emit("clipboard", text=name)
        self.click("Actions for t1024")
        self.click("Create a query")
        tab = active(persisted("tail query", lambda s: active(s)["sql"] == "SELECT *\nFROM " + name))
        self.app.text(tab["sql"])
        self.emit("created", tab=tab_state(tab), sql=tab["sql"], headers=tab["cache"]["headers"],
                  versions=tab["info"]["versions"])
        self.query('SELECT "col_1025" FROM ' + name)
        self.frame("tail.png")

    def recency(self):
        a = self.fixture("a.b.duckdb")
        b = self.fixture("a.duckdb")
        self.launch(a, b, SEED)
        self.registered(2)
        for key in ['"a.b"."c"', '"a"."b.c"', '"a.b"."c"']:
            self.edit(key, "Filter by name")
            self.app.find("Toggle columns for events")
            self.open("events", 1, "events", key + '."events"')
            persisted("recent table", lambda s: active(s)["info"]["object"] == key + '."events"')
            self.record("access", access={k: str(v) for k, v in workspace()["table_access"].items()})
        self.quit()
        self.launch()
        self.app.find("Database actions for a.b")
        self.app.find("Database actions for a")
        self.press("ctrl+k")
        self.edit("/events", "Search or go to…")
        self.app.find(lambda n: n.startswith("events, "))
        self.record("ranked", options=[n for n in labels(self.app) if n.startswith("events, ")],
                    access={k: str(v) for k, v in workspace()["table_access"].items()})
        self.frame()
        self.press("Escape")

    def database_menu(self):
        name = 'quote "view"'
        schema = '"pondpilot"."north.zone"'
        table = schema + '."lines"'
        view = schema + '."quote ""view"""'
        attached = self.fixture("view.duckdb", "archive.duckdb")
        orders = self.text_file("orders.csv", "id\n11\n")
        self.launch(orders, attached, SEED)
        self.registered(2)
        self.query(f"CREATE SCHEMA {schema}; CREATE TABLE {table} AS SELECT 4 AS n; "
                   f"CREATE VIEW {view} AS SELECT * FROM {table}; SELECT n FROM {view}")
        self.app.find("Database actions for pondpilot")
        self.click("Compare datasets")
        self.app.find("Configure comparison")
        self.click("⌄  Queries")
        self.app.find("›  Queries")
        self.click("Local databases")
        for label in ["archive", "pondpilot"]:
            self.click("›  " + label)
            self.app.find("⌄  " + label)
        self.click("›  File Views")
        self.app.find("Toggle columns for orders")
        self.click("›  Comparisons")
        self.app.find("Comparison actions for Comparison")
        self.record("groups", entries=[n for n in labels(self.app) if n in ("VIEW", "TBL")
                    or n.startswith(("Comparison actions for ", "Schema actions for "))])
        self.frame("groups.png")
        for action in ["Copy name", "Copy full name"]:
            self.click("Schema actions for " + schema)
            self.emit("clipboard", text=self.copied(action).decode())
        for label in ["lines", "orders", "test_view", "Comparison", name]:
            self.click(("Comparison actions for " if label == "Comparison" else "Actions for ") + label)
            self.app.find("Copy name")
            self.record("actions", label=label, drops=[n for n in labels(self.app) if n.startswith("Drop ")])
            if label == name:
                self.emit("clipboard", text=self.copied("Copy full name").decode())
            else:
                self.press("Escape")
        self.click("Actions for " + name)
        self.click("Create a query")
        tab = active(persisted("quoted source query", lambda s: active(s)["sql"] == "SELECT *\nFROM " + view))
        self.app.text(tab["sql"])
        self.emit("created", tab=tab_state(tab), sql=tab["sql"], headers=tab["cache"]["headers"],
                  versions=tab["info"]["versions"])
        for cancel in [True, False]:
            self.click("Actions for " + name)
            self.click("Drop view…")
            self.app.find("Drop view?")
            self.record("confirm", subject=self.app.find(view).get_name())
            if cancel:
                self.frame()
                self.click("Cancel")
                self.app.find("Actions for " + name)
                self.record("cancelled")
            else:
                self.click("Drop view")
        until("view absent", lambda: "Actions for " + name not in labels(self.app)
              and "Actions for lines" in labels(self.app))
        self.record("dropped")
        self.query(f"SELECT n, id, value, (SELECT count(*) FROM duckdb_views() WHERE schema_name='north.zone') AS views "
                   f"FROM {table} CROSS JOIN pondpilot.main.orders CROSS JOIN archive.main.test_view")
        self.frame("intact.png")

    def remove_failure(self):
        saved = self.fixture("view.duckdb", "saved.duckdb")
        rates = self.text_file("rates.csv", "id\n8\n")
        pending = self.fixture("C.duckdb", "pending.duckdb")
        self.launch(rates, saved, SEED)
        self.registered(2)
        self.record("registered")
        self.quit()
        self.launch()
        self.click("Database actions for saved")
        self.click("Remove…")
        self.app.find("Remove selected sources?")
        self.click("Cancel")
        self.app.find("Database actions for saved")
        self.record("cancelled", handles=handles(self.app, [saved, pending]))
        escaped = str(pending).replace("'", "''")
        self.query(f"ATTACH '{escaped}' AS batch (READ_ONLY); SELECT n FROM batch.main.t", review=pending)
        self.app.find("Database actions for batch")
        self.click("Create new query")
        sql = "SELECT sum(i + j + n) FROM batch.main.t, range(10000000) a(i), range(500000) b(j)"
        self.edit(sql)
        self.click("Run all")
        self.app.find("Query running")
        reader = active(persisted("reader saved", lambda s: active(s)["sql"] == sql))
        self.record("pending", reader=tab_state(reader), sql=reader["sql"], status=self.app.find("Query running").get_name())
        failed = self.query("USE batch; DETACH batch", True, "Line 1, statement 2\n")
        self.app.find("Database actions for batch")
        # The failed statement can be visible before the preceding USE is
        # saved. Check the live selector and the same tab's persisted defaults.
        self.app.find(lambda n: selector(n) and "batch.main" in n)
        after = persisted("catalog after failed detach", lambda s: active(s)["info"]["id"] == failed["info"]["id"]
                          and active(s)["info"]["defaults"]["catalog"] == "batch")
        self.record("failed", handles=handles(self.app, [saved, pending]),
                    reader=self.app.find("Query running").get_name(), selected=active(after)["info"]["defaults"]["catalog"])
        self.frame()
        self.query("SELECT value, r.id, n FROM saved.main.test_view CROSS JOIN pondpilot.main.rates r CROSS JOIN batch.main.t")
        self.click(reader["info"]["name"])
        self.app.text(sql)
        self.click("Cancel")
        self.app.find("Query cancelled.")
        self.press("ctrl+w")
        persisted("reader closed", lambda s: not any(t["info"]["id"] == reader["info"]["id"] for t in s["tabs"]))
        self.click(failed["info"]["name"])
        self.app.text(failed["sql"])
        persisted("detach retry", lambda s: active(s)["info"]["id"] == failed["info"]["id"])
        self.record("closed", open=[t["info"]["id"] for t in workspace()["tabs"]])
        self.query("USE pondpilot; DETACH batch; SELECT value, id, "
                   "(SELECT count(*) FROM duckdb_databases() WHERE database_name='batch') AS attached "
                   "FROM saved.main.test_view CROSS JOIN pondpilot.main.rates", reuse=True)
        until("temporary attachment removed", lambda: "Database actions for batch" not in labels(self.app))
        self.record("detached", handles=handles(self.app, [saved, pending]))
        self.frame("recovered.png")

    def gtk_choose(self, pid, paths, title="Add data files", cancel=False, capture=""):
        def window():
            desktop = Atspi.get_desktop(0)
            for i in range(desktop.get_child_count()):
                app = desktop.get_child_at_index(i)
                if app and app.get_process_id() == pid:
                    for j in range(app.get_child_count()):
                        child = app.get_child_at_index(j)
                        if child and child.get_name() == title:
                            return child

        dialog = until("GTK data chooser", window)
        expected = {p.name for p in paths}

        def rows():
            names = {n.get_name(): n for n in walk(dialog) if n.get_name() in expected}
            return names if set(names) == expected else None

        names = until("GTK file labels", rows)
        selected = []
        action = "Cancel" if cancel else "Open"
        if not cancel:
            if X11:
                xid = run("xdotool", "search", "--onlyvisible", "--name", "^" + title + "$").splitlines()[0]
                run("xdotool", "windowfocus", xid)
            else:
                run("swaymsg", "-q", f"[pid={pid}] focus")
            cell = next(iter(names.values()))
            assert cell.grab_focus()
            # GTK groups the icon and filename under a composite cell.
            # Resolve the index in the table, not in that intermediate cell.
            for item in names.values():
                table = item.get_parent()
                while table and not table.get_table_iface():
                    item, table = table, table.get_parent()
                assert table
                row = table.get_row_at_index(item.get_index_in_parent())
                assert row >= 0
                table.add_row_selection(row)

            def selection():
                for row in names.values():
                    row.clear_cache()
                return [n for n, row in names.items() if row.get_state_set().contains(Atspi.StateType.SELECTED)]

            until("selected GTK files", lambda: len(selection()) == len(names))
            selected = selection()
        button = until("GTK " + action, lambda: next((n for n in walk(dialog)
                       if (n.get_name() == action or (not cancel and n.get_name() == "Select"))
                       and n.get_action_iface() and n.get_n_actions()), None))
        self.emit("chooser", title=dialog.get_name(), names=list(names), selected=selected, action=button.get_name())
        if capture:
            self.frame(capture)
        assert button.do_action(0)
        until("GTK dialog closed", lambda: not window())
        self.app.focus()

    def input_identity(self):
        first = self.text_file("Sales d'été 100%.csv", "id\n12\n")
        second = self.text_file("東京 Kai's.csv", "id\n17\n")
        alias = self.inputs / "Sales copy.csv"
        result = self.inputs / "Moved Kai's 東京.csv"
        with chooser(self.inputs) as pid:
            self.launch()
            self.emit("portal", pid=pid, backend=Path(f"/proc/{pid}/exe").readlink().name)
            self.click("Add data source")
            self.click("Add files")
            self.gtk_choose(pid, [first, second], cancel=True)
            self.app.find("Add files")
            self.record("cancelled")
            self.click("Add files")
            self.gtk_choose(pid, [first, second], capture="frame.png")
            self.registered(2)
            self.app.find("Actions for " + first.stem)
            self.record("selected")
            self.open(first.stem, 1, first.stem)
            self.open(second.stem, 1, second.stem)
            alias.hardlink_to(first)
            second.rename(result)
            self.emit("changed", inputs=manifest(self.inputs), linked=first.samefile(alias))
            self.click("Refresh data explorer")
            self.app.find("!")
            self.click("Actions for " + second.stem)
            self.click("File")
            self.click("Relink or replace…")
            self.gtk_choose(pid, [result], title="Relink file", capture="relink.png")
            # The old and new previews have the same tab, alias and row count.
            persisted("relinked input", lambda s: any(item["alias"] == second.stem and item["path"] == str(result)
                                                       for item in s["sources"]))
            self.open(second.stem + " (" + result.stem + ")", 1, second.stem)
            self.record("relinked")
            self.click("Export…")
            self.click("Advanced…")
            for path in [first, alias, result]:
                self.edit(path, "Destination")
                self.click("Export")
                message = self.app.find(lambda n: n.startswith("Choose a destination outside")).get_name()
                self.record("protected", message=message, inputs=manifest(self.inputs),
                            journal=(FOLDER / "workspace.export").exists())
            self.frame("protected.png")
            self.click("Cancel")
            self.click("Actions for " + first.stem)
            self.click("Remove…")
            self.click("Remove")
            self.registered(1)
            self.record("removed", linked=first.samefile(alias))
            self.frame("removed.png")

    def run(self):
        category, sep, key = self.case.partition(".")
        if category == "duck" or not sep:
            from installed_source_web import run as run_web

            run_web(self)
        elif category == "file":
            self.file(key)
        elif category == "ignore" or self.case == "source.ignore":
            self.ignored(key)
        elif category == "database":
            self.database(key)
        elif self.case == "source.open-cli":
            self.sample()
        elif self.case == "source.join":
            self.joined()
        elif self.case == "source.alias-failure":
            self.invalid_alias()
        elif self.case == "source.move":
            self.moved()
        elif self.case == "source.no-access":
            self.access()
        elif self.case == "source.workbook-change":
            self.workbook()
        elif self.case == "source.fuzzy":
            self.fuzzy()
        elif self.case == "source.type-filter":
            self.types()
        elif self.case == "source.copy-name":
            self.names()
        elif self.case == "source.csv-diagnostics":
            self.diagnostics()
        elif self.case == "source.clipboard-invalid":
            self.clipboard_import()
        elif self.case == "source.tree-focus":
            self.focus()
        elif self.case == "source.multi-delete":
            self.multi()
        elif self.case == "source.lazy":
            self.lazy()
        elif self.case == "source.recency":
            self.recency()
        elif self.case == "source.database-menu":
            self.database_menu()
        elif self.case == "source.remove-failure":
            self.remove_failure()
        elif self.case == "source.input-identity":
            self.input_identity()
        else:
            raise ValueError("Unknown source case " + self.case)
        self.quit()


def main():
    assert __debug__ and Path(os.environ["XDG_STATE_HOME"]) == FOLDER.parent
    assert Path.home() == ROOT.parent / "Offline User's 100%"
    assert os.environ["AT_SPI_BUS_ADDRESS"] == "unix:path=/runtime/a11y.sock"
    assert not FOLDER.exists() and "LD_LIBRARY_PATH" not in os.environ
    headers = json.loads(REQUEST.read_bytes())[MODE]
    SEED.write_text(SEED_SQL)
    Atspi.init()
    Atspi.set_timeout(1000, 1500)
    SqlApp.bus = Gio.DBusConnection.new_for_address_sync(
        os.environ["AT_SPI_BUS_ADDRESS"],
        Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT | Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION,
        None, None,
    )
    try:
        for case, header in headers.items():
            assert header["id"] == case and re.fullmatch(r"[a-z0-9][a-z0-9.-]+", case)
            if FOLDER.exists():
                FOLDER.rename(ROOT / (case + "-previous"))
            print("  observing", case, flush=True)
            probe = ImportCase(header)
            try:
                probe.run()
            except Exception as exc:
                import traceback

                traceback.print_exc()
                if probe.app and probe.app.process.poll() is None:
                    print("  controls", [n[:120] for n in labels(probe.app)][:140])
                print("  interrupted", case, str(exc))
                probe.frame("interrupted.png" if (probe.folder / "frame.png").exists() else "frame.png")
                probe.emit("interrupted", reason=str(exc) or type(exc).__name__)
                kill_apps()
    finally:
        kill_apps()
        SqlApp.bus.close_sync(None)
        Atspi.exit()


if __name__ == "__main__":
    main()

