"""Drive Task 14 through the installed app, AT-SPI and the private display."""

import ctypes
import fcntl
import json
import os
from pathlib import Path
import re
import select
import shutil
import signal
import subprocess
import sys
import time


def prepare(work, cli):
    # Reuse the Playwright-equivalent databases. All fixture writers run on
    # the host, outside the private installed application's executable path.
    tests = Path(__file__).resolve().parents[1]
    env = dict(HOME=str(work), TMPDIR=str(work / "tmp"), PATH=str(Path(cli).parent) + ":/usr/bin:/bin")
    directory = subprocess.check_output(["bash", tests / "schema-fixtures.sh"], env=env,
                                        text=True, timeout=60).strip()
    fixtures = work / "schema-fixtures"
    Path(directory).rename(fixtures)
    cases = json.loads((work / "request.json").read_bytes())["x11"]

    def database(name, sql):
        subprocess.run([cli, "-no-agent", "-no-init", "-batch", "-bail", fixtures / (name + ".duckdb")],
                       input=sql, env=env, text=True, check=True, timeout=60, stdout=subprocess.DEVNULL)

    (fixtures / "Entry.sql").write_text("SELECT 1 AS waiting")
    if "schema.loading" in cases or "schema.cancel" in cases:
        slow = fixtures / "slow"
        slow.mkdir()
        # A batch validates its files before binding them. The CSV provides
        # time to observe that validation and defer the subsequent ATTACH.
        with (slow / "buffer.csv").open("w") as stream:
            stream.write(",".join(f"k{i}" for i in range(80)) + "\n")
            stream.write((",".join(["12345"] * 80) + "\n") * 18000)
        shutil.copyfile(fixtures / "large_schema.duckdb", slow / "large_schema.duckdb")
    if "schema.scope" in cases:
        import openpyxl
        database("archive", "CREATE VIEW history.summary AS SELECT id FROM history.users;")
        book = openpyxl.Workbook()
        book.active.title = "Team"
        book.active.append(["name"])
        book.active.append(["Ada"])
        other = book.create_sheet("Office")
        other.append(["city"])
        other.append(["Riga"])
        book.save(fixtures / "company.xlsx")
        batch = fixtures / "batch"
        batch.mkdir()
        (batch / "west.csv").write_text("id,region\n1,West\n")
        (batch / "east.csv").write_text("id,region\n2,East\n")
    if "schema.selection" in cases:
        database("pair", "CREATE SCHEMA history; CREATE TABLE recent(id INTEGER);"
                 "CREATE TABLE history.prior(id INTEGER);")
        for name in ["north", "south"]:
            folder = fixtures / name
            folder.mkdir()
            for i in [1, 2]:
                (folder / f"{name}_{i}.csv").write_text(f"id,region\n{i},{name}\n")
    if "schema.edges" in cases:
        # DuckDB cannot ADD FOREIGN KEY after creating the referenced table.
        # Exercise the A-B-C triangle, a directed loop, parallel links and
        # a separate component. A directed three-cycle uses the Blood fixture.
        database("edges", """
            CREATE TABLE a(id INTEGER PRIMARY KEY, parent INTEGER REFERENCES a(id));
            CREATE TABLE b(id INTEGER PRIMARY KEY, owner INTEGER REFERENCES a(id),
                           reviewer INTEGER REFERENCES a(id));
            CREATE TABLE c(id INTEGER PRIMARY KEY, project INTEGER REFERENCES b(id),
                           author INTEGER REFERENCES a(id));
            CREATE TABLE isolated(id INTEGER PRIMARY KEY);
        """)
    if "schema.refresh" in cases:
        database("evolving", "CREATE TABLE initial_table(id INTEGER PRIMARY KEY);"
                 "CREATE TABLE obsolete(fk INTEGER REFERENCES initial_table(id));")

    if "duck.schema-catalog" in cases:
        database("shadow", "CREATE VIEW sample_data AS SELECT 1::INT AS decoy;")


def rewrite():
    # Independent DuckDB client. The application must have closed its
    # original read-only attachment before this writer can take the lock.
    library = (Path.home() / ".local/bin/pondpilot").resolve().parents[1] / "lib/libduckdb.so"
    db = ctypes.CDLL(str(library))
    db.duckdb_library_version.restype = ctypes.c_char_p
    handle = ctypes.c_void_p()
    connection = ctypes.c_void_p()
    path = Path.cwd() / "inputs/schema.refresh/evolving.duckdb"
    assert db.duckdb_open(os.fsencode(path), ctypes.byref(handle)) == 0
    try:
        assert db.duckdb_connect(handle, ctypes.byref(connection)) == 0
        try:
            sql = "BEGIN; DROP TABLE obsolete; CREATE TABLE replacement(id BIGINT, note VARCHAR); COMMIT;"
            assert db.duckdb_query(connection, sql.encode(), None) == 0
            print(json.dumps(dict(pid=os.getpid(), engine=db.duckdb_library_version().decode(), sql=sql)))
        finally:
            db.duckdb_disconnect(ctypes.byref(connection))
    finally:
        db.duckdb_close(ctypes.byref(handle))


if __name__ == "__main__" and sys.argv[1:] == ["--write"]:
    rewrite()
    sys.exit(0)


if __name__ == "__main__" and sys.argv[1:2] == ["--prepare"]:
    prepare(Path(sys.argv[2]), sys.argv[3])
    sys.exit(0)


from installed_evidence import MODE, REQUEST, installed_process, mapped_driver, screenshot  # noqa: E402
from installed_grid import GridApp, WaylandPointer, bounds, coords, focused, point, press  # noqa: E402
from installed_sql import SqlApp, digest, labels  # noqa: E402
from workspace import (  # noqa: E402
    Atspi, FOLDER, OWNER, STATE, X11, active, clipboard_text, kill_apps, locked, persisted, run, until, workspace,
)
from gi.repository import Gio  # noqa: E402


ROOT = Path.cwd()
FIXTURES = ROOT.parent / "schema-fixtures"
DIAGRAM = "Schema diagram, "
CARD = re.compile(r'^(?:File|Table|View) ".+", \d+ columns?')
LOADING = "Loading schema…"


def manifest(parent):
    return {str(p.relative_to(parent)): digest(p) for p in sorted(parent.rglob("*")) if p.is_file()}


def handles(process, parent):
    result = []
    for fd in Path(f"/proc/{process.pid}/fd").iterdir():
        try:
            target = fd.readlink()
        except FileNotFoundError:
            continue
        if target.parent == parent:
            result.append(target.name)
    return sorted(result)


def saved_state():
    saved = workspace()
    info = active(saved)["info"]
    return dict(tab=info["id"], kind=info["kind"], config=info["schema_view"],
                diagrams=[t["info"]["id"] for t in saved["tabs"] if t["info"]["kind"] == "schema"],
                sources=[{key: s[key] for key in ("path", "alias", "sheet")} for s in saved["sources"]])


def measure(node):
    state = node.get_state_set()
    flags = [flag for flag in ("ENABLED", "READ_ONLY", "SELECTED", "CHECKED", "FOCUSED")
             if state.contains(getattr(Atspi.StateType, flag))]
    return dict(name=node.get_name(), description=node.get_description() or "",
                rect=bounds(node), role=node.get_role_name(), flags=flags)


def live(app, match):
    # The snapshot comes from the app. get_name() can return a name this client
    # cached before a background refresh changed the button. Ask again before
    # treating the two as different controls, and start over if they still differ.
    for _ in range(8):
        names = app.snapshot()
        nodes, settled = [], True
        for node in app.live_nodes():
            name = names.get(node.path)
            if name is None or not match(name):
                continue
            if node.get_name() != name:
                node.clear_cache()
                settled = settled and node.get_name() == name
            nodes.append(node)
        if settled:
            return nodes
        time.sleep(0.05)
    return nodes


def diagram(app):
    # Do not infer any table, column, coordinate or selected flag from the
    # workspace. These are descendants of the currently mapped AT-SPI window.
    def relevant(name):
        return (CARD.match(name) or name.startswith((
            DIAGRAM, "Minimap.", "Large schema", "Incomplete metadata", "Catalog refresh failed.",
            "Could not load schema", "No tables", "↓  Vertical", "→  Horizontal", "Loading",
        )) or name.endswith("  ↓") or re.fullmatch(r"\d+%", name)
                or name in ("Lock", "Map", "Refresh", "Retry", "Refresh schema"))

    return [measure(node) for node in live(app, relevant)]


def button(app, label, description=None):
    node = app.find(label, lambda n: n.get_action_iface() and n.get_n_actions()
                    and (description is None or n.get_description() == description))
    observed = measure(node)
    assert node.do_action(0)
    return observed


def described(app, prefix):
    def action():
        for node in live(app, lambda n: n == "+" or n.endswith(("  ↓", "   ›"))):
            if (node.get_description() or "").startswith(prefix) and node.get_action_iface() and node.get_n_actions():
                target = measure(node)
                assert node.do_action(0)
                return target
    return until("accessible action " + prefix, action)


class ReadGate:
    """Hold a real fixture read with a Linux file lease, leaving the UI free."""

    def __init__(self, path):
        self.pending = False
        self.file = path.open("r+b")
        self.previous = signal.signal(signal.SIGIO, self.break_requested)
        try:
            fcntl.fcntl(self.file, fcntl.F_SETLEASE, fcntl.F_WRLCK)
        except OSError:
            self.file.close()
            signal.signal(signal.SIGIO, self.previous)
            raise

    def break_requested(self, *_):
        self.pending = True

    def close(self):
        if self.file.closed:
            return
        try:
            fcntl.fcntl(self.file, fcntl.F_SETLEASE, fcntl.F_UNLCK)
        finally:
            self.file.close()
            signal.signal(signal.SIGIO, self.previous)


class Case:
    def __init__(self, header, device):
        self.header = header
        self.case = header["id"]
        self.device = device
        self.recent = None
        self.original_mode = None
        self.retry = None
        self.app = None
        self.gate = None
        self.inputs = ROOT / "inputs" / self.case
        self.inputs.mkdir(parents=True)
        self.folder = Path("evidence") / self.case
        self.folder.mkdir(parents=True)
        self.log = self.folder / "input.log"
        self.log.write_text(json.dumps(header) + "\n")
        if FOLDER.exists():
            FOLDER.rename(ROOT / ("prior-" + self.case))

    def emit(self, event, **data):
        with self.log.open("a", encoding="utf-8") as stream:
            print(json.dumps(dict(ns=time.monotonic_ns(), event=event, **data), ensure_ascii=False), file=stream)

    def launch(self, command):
        paths = []
        for name in command.get("files", []):
            assert re.fullmatch(r"[A-Za-z_]+\.\w+|[a-z]+", name)
            path = self.inputs / name
            original = FIXTURES / name
            if original.is_dir():
                shutil.copytree(original, path)
            else:
                shutil.copyfile(original, path)
            paths.append(path)
        inputs = manifest(self.inputs)
        previous = digest(STATE) if STATE.exists() else None
        self.app = GridApp(self.case, *paths)
        self.app.find("Search data sources")
        self.app.focus()
        empty = None
        if "empty.duckdb" in inputs:
            empty = measure(self.app.find(lambda n: n.startswith("Skipped empty database")))
            persisted("empty source list", lambda s: s["tabs"] and not s["sources"])
        else:
            wanted = {str(self.inputs / name) for name in inputs if not name.endswith(".sql")}
            persisted("saved inputs", lambda s: s["tabs"] and wanted <= {item["path"] for item in s["sources"]})
        if "Entry.sql" in inputs:
            self.app.find("SQL editor")
            self.recent = active(workspace())["info"]["recent"]
        data = dict(**installed_process(self.app.process, self.header, paths), cwd=str(ROOT),
                    driver=mapped_driver(self.app.process), owner=digest(OWNER), lock=locked(),
                    inputs=inputs, skipped=empty, previous=previous)
        if not paths:
            self.ready()
            data.update(self.observe())
        return data

    def quit(self):
        driver = mapped_driver(self.app.process)
        state = saved_state()
        self.app.quit()
        data = dict(exit=self.app.process.returncode, pid=self.app.process.pid, driver=driver,
                    lock=locked(), owner=OWNER.exists(), database=digest(FOLDER / "pondpilot.db"),
                    workspace=digest(STATE), state=state, closed=saved_state(), inputs=manifest(self.inputs))
        self.app = None
        return data

    def ready(self):
        self.app.find("Refresh", lambda n: n.get_description() == "Refresh schema, F5"
                      and n.get_state_set().contains(Atspi.StateType.ENABLED))
        persisted("active schema", lambda s: active(s)["info"]["kind"] == "schema")

    def observe(self):
        state = saved_state()
        # A repaint can replace accessible children while the tree is read, which
        # drops a node from one reading. Take the first two that agree.
        view = diagram(self.app)
        for _ in range(8):
            time.sleep(0.05)
            again = diagram(self.app)
            if again == view:
                break
            view = again
        return dict(state=state, view=view)

    def open(self, command):
        app = self.app
        kind = command["kind"]
        if kind == "all":
            actions = [button(app, "Schema diagram")]
        else:
            database = kind == "database"
            actions = [button(app, ("Database actions for " if database else "Actions for ") + command["target"]),
                       button(app, "Show schema" if database else "Show schema")]
        if self.gate:
            app.find("Loading…")
            persisted("pending schema", lambda s: active(s)["info"]["kind"] == "schema")
            return dict(actions=actions, pending=self.gate.pending, **self.observe())
        self.ready()
        return dict(actions=actions, tree=[name for name in labels(app)
                                            if name.startswith(("Database actions for ", "Actions for ",
                                                                "Skipped empty database", "Drop files"))],
                    **self.observe())

    def inspect(self, command):
        app = self.app
        table = command["table"]
        actions = [button(app, "Tables", "Find or select objects")]
        if command.get("search"):
            # The global search shortcut and the diagram filter share a name.
            entry = app.find("Search", lambda n: n.get_state_set().contains(Atspi.StateType.EDITABLE))
            assert entry.grab_focus()
            until("schema filter focus", lambda: focused(entry))
            with clipboard_text(command["search"]):
                press("ctrl+v")
                until("schema filter input", lambda: Atspi.Text.get_text(entry, 0, -1) == command["search"])
            actions.append(dict(**measure(entry), text=Atspi.Text.get_text(entry, 0, -1)))
        actions.append(button(app, table))
        self.ready()
        persisted("selected table", lambda s: active(s)["info"]["schema_view"]["selected"]["table"] == table)
        view = self.observe()
        actions.append(described(app, "Inspect selection"))
        app.find("Select a column to see it in the diagram.")
        title = measure(app.find(table))
        columns = [measure(n) for n in live(app, lambda text: "  " in text)
                   if n.get_description() == "Show column in diagram"]
        actions.append(button(app, "←  Diagram"))
        self.ready()
        return dict(actions=actions, title=title, columns=columns, **view)

    def link(self, command):
        app = self.app
        before = saved_state()["config"]["selected"]
        actions = [button(app, "Links", "Browse relationships")]
        app.find("Select a relationship to see both columns. From and To focus each endpoint.")
        rows = [measure(n) for n in live(app, lambda text: "  →  " in text)
                if n.get_description() == "Center relationship in diagram"]
        label = command["label"]
        if command["side"] == "link":
            actions.append(button(app, label))
        else:
            row = app.find(label).get_parent()
            endpoint = "From" if command["side"] == "source" else "To"
            node = next(row.get_child_at_index(i) for i in range(row.get_child_count())
                        if row.get_child_at_index(i).get_name() == endpoint)
            actions.append(measure(node))
            assert node.do_action(0)
        self.ready()
        persisted("relationship navigation", lambda s: active(s)["info"]["schema_view"]["selected"] != before)
        if command.get("fit"):
            actions.append(button(app, "Fit"))
            persisted("relationship fit", lambda s: active(s)["info"]["schema_view"]["zoom"] == 0)
        return dict(actions=actions, links=rows, **self.observe())

    def selected(self, command):
        app = self.app
        before = active(workspace())["info"]["id"]
        actions = []
        names = labels(app)
        # On a short display the last table starts below the explorer's
        # clipping boundary. Give the tree the full pane before real clicks.
        if "⌄  Queries" in names:
            actions.append(button(app, "⌄  Queries"))
            app.find("›  Queries")
        if "›  pair" in names:
            actions.append(button(app, "›  pair"))
        first = command["targets"][0]
        target = app.find(first, lambda n: n.get_action_iface() and n.get_n_actions())
        assert target.grab_focus()
        until("tree keyboard focus", lambda: focused(target))
        press("Escape")
        until("old tree selection cleared", lambda: not any(" selected    •••" in n for n in labels(app)))
        for name in command["targets"]:
            node = app.find(name, lambda n: n.get_action_iface() and n.get_n_actions()
                            and not n.get_state_set().contains(Atspi.StateType.SELECTED))
            # The second selection inserts the multi-action bar above the
            # tree, so record the target's bounds before it moves.
            original = measure(node)
            start = coords(original["rect"])
            point(self.device, start, mod="ctrl")
            marked = app.find(name, lambda n: n.get_state_set().contains(Atspi.StateType.SELECTED))
            actions.append(dict(**original, modifier="ctrl", point=start, marked=measure(marked)))
        actions.append(button(app, f"{len(command['targets'])} selected    •••"))
        actions.append(button(app, "Show schema"))
        persisted("new contextual schema", lambda s: active(s)["info"]["id"] != before)
        self.ready()
        return dict(actions=actions, **self.observe())

    def mark(self, command):
        app = self.app
        actions = [button(app, "Tables", "Find or select objects")]
        for table in command["tables"]:
            actions.append(described(app, "Include " + table + " in selection"))
        actions.append(button(app, "Show " + str(len(command["tables"])), "Show marked objects"))
        self.ready()
        persisted("marked selection", lambda s: active(s)["info"]["schema_view"]["objects"])
        return dict(actions=actions, **self.observe())

    def pointer(self, command):
        app = self.app
        op = command["op"]
        before = saved_state()["config"]
        frame = bounds(app.find(lambda name: name.startswith(DIAGRAM)))
        x, y, w, h = frame
        if op == "drag":
            node = app.find(lambda name: name.startswith("Table " + command["table"] + ", "))
            nx, ny, nw, _ = bounds(node)
            start = [nx + nw // 2, ny + max(2, int(nw * 20 / 292))]
        elif op == "wheel":
            start = [x + int(w * 0.31), y + int(h * 0.34)]
        elif op == "map":
            start = [x + w - 90, y + h - 59]
        else:
            start = [x + 9, y + 12]
        end = None
        if "delta" in command:
            end = [a + b for a, b in zip(start, command["delta"])]
        app.focus()
        point(self.device, start, end, hover=op == "wheel")
        if op == "wheel":
            if X11:
                run("xdotool", "click", "4")
            else:
                self.device.deliver(3, 0, (-10 * 256) & 0xffffffff)
        persisted("saved camera", lambda s: active(s)["info"]["schema_view"] != before)
        return dict(start=start, end=end, **self.observe())

    def query(self, command):
        app = self.app
        app.edit(command["text"])
        target = button(app, "Run all")
        app.find(lambda name: name.startswith("Result grid."))
        saved = persisted("saved catalog query", lambda s: active(s)["sql"] == command["text"]
                          and active(s)["cache"]["headers"] and
                          active(s)["info"]["recent"] != self.recent)
        tab = active(saved)
        self.recent = tab["info"]["recent"]
        result = {key: tab["cache"][key] for key in ("headers", "rows", "total", "types")}
        return dict(actions=[target], result=result, defaults=tab["info"]["defaults"],
                    editor=Atspi.Text.get_text(app.find("SQL editor"), 0, -1),
                    grid=measure(app.grid()), visible=app.view())

    def delay(self):
        source = self.inputs / "slow"
        shutil.copytree(FIXTURES / "slow", source)
        before = manifest(self.inputs)
        app = self.app
        actions = [button(app, "Add data source"), button(app, "Open by path")]
        app.edit(str(source), "File or folder path")
        # File permission checks deliberately use O_NONBLOCK. Hold the
        # database read only after the preceding CSV has begun binding.
        libc = ctypes.CDLL(None, use_errno=True)
        fd = libc.inotify_init1(os.O_CLOEXEC | os.O_NONBLOCK)
        assert fd >= 0
        try:
            assert libc.inotify_add_watch(fd, os.fsencode(source / "buffer.csv"), 1) >= 0  # IN_ACCESS
            actions.append(button(app, "Open"))
            assert select.select([fd], [], [], 10)[0], "no CSV metadata read"
            self.gate = ReadGate(source / "large_schema.duckdb")
            until("waiting database reader", lambda: self.gate.pending)
        finally:
            os.close(fd)
        return dict(actions=actions, inputs=before, pending=self.gate.pending,
                    path=str(source), lease=fcntl.fcntl(self.gate.file, fcntl.F_GETLEASE))

    def act(self, command):
        op = command["op"]
        if op == "launch":
            return self.launch(command)
        if op == "quit":
            return self.quit()
        if op == "open":
            return self.open(command)
        if op == "inspect":
            return self.inspect(command)
        if op == "link":
            return self.link(command)
        if op == "selected":
            return self.selected(command)
        if op == "mark":
            return self.mark(command)
        if op in ("drag", "wheel", "map", "pan"):
            return self.pointer(command)
        if op == "key":
            app = self.app
            app.focus()
            target = app.find(lambda name: name.startswith(DIAGRAM))
            assert target.grab_focus()
            until("focus on diagram", lambda: focused(target))
            before = saved_state()["config"]
            action = measure(target)
            press(command["key"])
            persisted("keyboard selection", lambda s: active(s)["info"]["schema_view"] != before)
            return dict(actions=[action], key=command["key"], **self.observe())
        if op == "query":
            return self.query(command)
        if op == "delay":
            return self.delay()
        if op == "write":
            assert self.app is None and not locked()
            before = manifest(self.inputs)
            proc = subprocess.run([sys.executable, "-B", __file__, "--write"], check=True,
                                  capture_output=True, text=True, timeout=15)
            return dict(writer=json.loads(proc.stdout), exit=proc.returncode,
                        lock=locked(), before=before, after=manifest(self.inputs))
        if op == "permission":
            assert self.case == "schema.denied" and command["target"] == "single_table.duckdb"
            path = self.inputs / command["target"]
            mode = path.stat().st_mode & 0o777
            if command["grant"]:
                # Resolve Retry while access is still denied. Invoke it right
                # after restoring permissions, before the next file watcher tick.
                retry = self.app.find("Retry", lambda n: n.get_description() == "Retry schema refresh")
                self.retry = (retry, measure(retry))
                path.chmod(self.original_mode)
                self.original_mode = None
            else:
                self.original_mode = mode
                path.chmod(0)
            return dict(file=path.name, before=mode, readable=os.access(path, os.R_OK),
                        mode=path.stat().st_mode & 0o777)
        if op == "release":
            gate = self.gate
            gate.close()
            self.gate = None
            self.ready()
            self.app.find("Database actions for large_schema")
            persisted("completed late catalog", lambda s: any(v["alias"] == "large_schema" for v in s["sources"]))
            # The late catalog refreshes the diagram once. Judge what follows.
            self.ready()
            first = diagram(self.app)
            time.sleep(0.5)
            return dict(first=first, handles=handles(self.app.process, self.inputs / "slow"),
                        released=gate.file.closed, **self.observe())
        app = self.app
        before = saved_state()["config"]
        if op == "scope":
            target = command["target"].replace("$INPUT", str(self.inputs))
            actions = [described(app, "Change schema scope, "), button(app, target, "Show schema")]
        elif op == "refresh":
            if command["target"] == "Retry":
                retry, control = self.retry
                assert retry.do_action(0)
                actions = [control]
                self.retry = None
            else:
                actions = [button(app, "Refresh", "Refresh schema, F5")]
            time.sleep(0.25)
        elif op == "click":
            actions = [button(app, command["target"])]
        else:
            raise ValueError("Unknown schema action " + op)
        if op != "refresh":
            persisted("changed schema config", lambda s: active(s)["info"]["schema_view"] != before)
        if self.gate:
            app.find("Loading…")
            return dict(actions=actions, pending=self.gate.pending, **self.observe())
        self.ready()
        extra = {}
        if self.case == "schema.denied":
            path = self.inputs / "single_table.duckdb"
            extra = dict(readable=os.access(path, os.R_OK), handles=handles(app.process, self.inputs))
        return dict(actions=actions, **extra, **self.observe())

    def run(self, commands):
        try:
            for step, command in enumerate(commands):
                data = self.act(command)
                if "frame" in command:
                    data["frame"] = screenshot(self.folder / command["frame"])
                self.emit(command["op"], command=command, **data)
        except Exception as exc:
            print("  interrupted", self.case, step, command["op"], repr(exc))
            frame = "interrupted.png" if (self.folder / "frame.png").exists() else "frame.png"
            self.emit("interrupted", step=step, reason=str(exc) or type(exc).__name__,
                      name=frame, frame=screenshot(self.folder / frame))
        finally:
            if self.gate:
                self.gate.close()
            kill_apps()
            if self.original_mode is not None:
                (self.inputs / "single_table.duckdb").chmod(self.original_mode)


def main():
    assert __debug__ and Path(os.environ["XDG_STATE_HOME"]) == FOLDER.parent
    assert Path.home() == ROOT.parent / "Offline User's 100%" and ROOT.name == MODE + "-schema"
    assert os.environ["AT_SPI_BUS_ADDRESS"] == "unix:path=/runtime/a11y.sock"
    assert not FOLDER.exists() and "LD_LIBRARY_PATH" not in os.environ
    headers = json.loads(REQUEST.read_bytes())[MODE]
    plan = json.loads(Path("../schema.json").read_bytes())
    assert list(headers) == list(plan) and plan
    device = None if X11 else WaylandPointer()
    Atspi.init()
    Atspi.set_timeout(1000, 1500)
    SqlApp.bus = Gio.DBusConnection.new_for_address_sync(
        os.environ["AT_SPI_BUS_ADDRESS"],
        Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT | Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION,
        None, None,
    )
    try:
        for case, commands in plan.items():
            assert headers[case]["id"] == case and re.fullmatch(r"[a-z0-9][a-z0-9.-]+", case)
            print("  observing", case, flush=True)
            Case(headers[case], device).run(commands)
    finally:
        kill_apps()
        SqlApp.bus.close_sync(None)
        Atspi.exit()
        if device:
            device.close()


if __name__ == "__main__":
    main()
