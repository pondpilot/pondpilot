"""Private installed-app SQL runner. The host sends input only and checks the observations."""

import ctypes
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import struct
import time

from installed_evidence import MODE, REQUEST, installed_process, mapped_driver, screenshot
from workspace import (
    App, Atspi, EDITOR, FOLDER, STATE, X11, active, keys, kill_apps,
    clipboard_text, locked, persisted, run, until, workspace,
)
from gi.repository import Gio


ROOT = Path.cwd()
SEED = ROOT / "Probe.sql"
GUARDED = ROOT / "guarded.csv"
APPROVED = ROOT / "approved.duckdb"
DECLINED = ROOT / "service0.duckdb"
IMPORT = ROOT / "unapproved"
PLAN = Path("../sql.json")
SEED_SQL = "SELECT 99 AS not_run"
QUERY_ERROR = re.compile(r"Line \d+, statement \d+\n|Catalog Error: SET schema:")


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def fixtures():
    paths = [GUARDED, SEED, APPROVED, DECLINED, *sorted(IMPORT.glob("*"))]
    return {str(path.relative_to(ROOT)): digest(path) for path in paths if path.is_file()}


class FileWatch:
    """Observe transient file operations, even when no file survives a test."""

    def __init__(self, *, readonly=()):
        self.readonly = readonly
        libc = ctypes.CDLL(None, use_errno=True)
        self.fd = libc.inotify_init1(os.O_NONBLOCK | os.O_CLOEXEC)
        assert self.fd >= 0
        # IN_CREATE, IN_MOVED_TO, IN_MODIFY, IN_DELETE and IN_OPEN
        # For read-only inputs allow reads but also catch IN_ATTRIB,
        # IN_CLOSE_WRITE and IN_MOVED_FROM, including temporary sidecars.
        self.root = libc.inotify_add_watch(self.fd, os.fsencode(ROOT), 0x3CE if readonly else 0x3A2)
        assert self.root >= 0
        if not readonly and IMPORT.exists():
            # IN_ACCESS, IN_OPEN, IN_MODIFY, IN_DELETE and IN_CREATE
            assert libc.inotify_add_watch(self.fd, os.fsencode(IMPORT), 0x323) >= 0

    def finish(self):
        events = []
        try:
            while True:
                data = os.read(self.fd, 65536)
                offset = 0
                while offset < len(data):
                    watch, mask, _, size = struct.unpack_from("iIII", data, offset)
                    offset += 16
                    name = os.fsdecode(data[offset:offset + size].rstrip(b"\0"))
                    relevant = (name.startswith(self.readonly) if self.readonly else
                                name in ("unapproved", "unapproved.csv", DECLINED.name))
                    if watch != self.root or relevant:
                        events.append([name, mask])
                    offset += size
        except BlockingIOError:
            return events
        finally:
            os.close(self.fd)


class SqlApp(App):
    # Walking every child through a separate bus request can take longer
    # than the entire query while progress updates rebuild the live tree.
    # Read this process's AT-SPI cache in one call. Resolve actions against
    # the live collection and still use the real focus, text and action APIs.
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.root = until("installed AT-SPI root", lambda: next(self.nodes(), None))
        kind = Atspi.CollectionMatchType.ALL
        self.rule = Atspi.MatchRule.new(None, kind, None, kind, None, kind, None, kind, False)

    def snapshot(self, *, include_unnamed=False):
        assert self.process.poll() is None
        result = self.bus.call_sync(
            self.root.app.bus_name, "/org/a11y/atspi/cache", "org.a11y.atspi.Cache",
            "GetItems", None, None, Gio.DBusCallFlags.NONE, 3000, None,
        )
        # A large result can have thousands of nodes. Unpacking every
        # interface, state and parent can take longer than a page read.
        # Decode just the accessible name and object path from each item.
        items = result.get_child_value(0)
        names = {}
        for i in range(items.n_children()):
            item = items.get_child_value(i)
            name = item.get_child_value(6).get_string()
            if name or include_unnamed:
                path = item.get_child_value(0).get_child_value(1).get_string()
                names[path] = name
        return names

    def live_nodes(self):
        order = Atspi.CollectionSortOrder.CANONICAL
        return Atspi.Collection.get_matches(self.root, self.rule, order, 0, True)

    def find(self, name, predicate=lambda n: True):
        def match():
            names = self.snapshot()
            paths = {p for p, n in names.items() if (name(n) if callable(name) else name == n)}
            if paths:
                for node in self.live_nodes():
                    if node.path in paths and node.get_name() == names[node.path] and predicate(node):
                        return node

        return until(f"installed control {name}", match)


def labels(app):
    # The ATK cache can retain detached objects from a closed modal or a
    # previous tab. Only current descendants describe the visible window.
    names = app.snapshot()
    return [names[node.path] for node in app.live_nodes() if node.path in names]


def selector(name):
    return re.fullmatch(r"(?:Session database and schema \w+\.\w+|\w+\.\w+  ▾)", name) is not None


def show_run(app, name):
    # The button stands for one way to run. The other is in its menu.
    if isinstance(name, str) and name.startswith("Run ") and name != "Run options":
        names = labels(app)
        if name not in names and "Run options" in names:
            click(app, "Run options")


def click(app, name):
    show_run(app, name)
    # A disabled control accepts the action and ignores it. The query buttons
    # stay disabled until the database opens, which can follow the first frame.
    node = app.find(name, lambda n: n.get_action_iface() and n.get_n_actions()
                    and n.get_state_set().contains(Atspi.StateType.ENABLED))
    target = node.get_name()
    assert node.do_action(0)
    return target


def tab_state(tab):
    info = tab["info"]
    return dict(tab=info["id"], name=info["name"], defaults=info["defaults"],
                recent=str(info["recent"]), runs=sum(v["kind"] == "run" for v in info["versions"]),
                document=hashlib.sha256(tab["sql"].encode()).hexdigest())


def observation(app, names=None):
    names = names or labels(app)
    saved = workspace()
    tab = active(saved)
    grid = next((n for n in names if n.startswith("Result grid.")), None)
    error = next((n for n in names if QUERY_ERROR.match(n)), None)
    notice = [n for n in names if n in ("Query running", "Query cancelled.", "Session reset",
               "Saved preview", "Enter SQL to run", "Enter a SQL statement.", "No SQL statements found",
               "No SQL statements found.", "Attachment cancelled. No statements ran.")
              or n.startswith("An idle session was released")]
    cache = {k: tab["cache"][k] for k in ("headers", "types", "rows", "total")}
    databases = sorted(n.removeprefix("Database actions for ") for n in names
                       if n.startswith("Database actions for "))
    handles = set()
    for fd in Path(f"/proc/{app.process.pid}/fd").iterdir():
        try:
            path = fd.readlink()
        except FileNotFoundError:
            continue
        if path in (APPROVED, DECLINED):
            handles.add(path.name)
    return dict(**tab_state(tab), selector=next((n for n in names if selector(n)), None),
                usedSessionState=tab["info"]["used_session_state"],
                grid=grid, error=error, notice=notice, cache=cache, databases=databases,
                handles=sorted(handles), order=tab["cache"]["order"],
                sources=[[source["alias"], Path(source["path"]).name] for source in saved["sources"]])


def selected(name):
    return re.fullmatch(r"\d+ selected", name) is not None


def select_text(app, editor, command):
    keys("ctrl+End")
    if command.get("middle"):
        keys("Up", "End")
        app.find(lambda n: n.startswith("Ln 2, Col "))
    if command["button"] == "Run selection":
        # Expanded fixture paths can wrap. Home goes to the visual row
        # first, then to the logical line. Keep the anchor at the end.
        if X11:
            keys("shift+Home", "shift+Home")
            if command.get("multiline"):
                keys("shift+Up")
        else:
            extra = ["-k", "Up"] if command.get("multiline") else []
            run("wtype", "-M", "shift", "-k", "Home", "-k", "Home", *extra, "-m", "shift")
        app.find(selected)
        editor = app.find(EDITOR)
    return editor_observation(editor, command["button"] == "Run selection")


def editor_observation(editor, copy):
    editor.clear_cache()
    text = Atspi.Text.get_text(editor, 0, -1)
    selection = None
    if Atspi.Text.get_n_selections(editor):
        span = Atspi.Text.get_selection(editor, 0)
        selection = [span.start_offset, span.end_offset]
    actual = dict(text=text, selection=selection, caret=Atspi.Text.get_caret_offset(editor))
    if copy:
        # The editor can render a selection while exposing an obsolete AT-SPI
        # cursor after a tab switch. Retain both independent observations.
        getter = ("xclip", "-selection", "clipboard", "-out") if X11 else (
            "wl-paste", "--no-newline",
        )
        with clipboard_text("selection pending"):
            keys("ctrl+c")

            def copied():
                value = run(*getter, check=False)
                return value if value != b"selection pending" else None

            actual["copied"] = until("selected SQL on clipboard", copied).decode()
    return actual


def extensions(process):
    # httpfs is already bundled and loaded by the trusted host. A script
    # cannot acquire, replace or load an extension of its own.
    maps = Path(f"/proc/{process.pid}/maps").read_text()
    mapped = sorted({Path(line.split()[-1]).name for line in maps.splitlines()
                     if ".duckdb_extension" in line})
    home = Path.home() / ".duckdb"
    return dict(mapped=mapped, files={str(p.relative_to(home)): digest(p)
                                     for p in home.rglob("*") if p.is_file()})


def query(app, command, folder):
    before = tab_state(active(workspace()))
    # Escape only the two trusted fixture paths as SQL literals. The host
    # validator checks both the expansion and the explicit consent UI.
    text = command["text"]
    for path in (APPROVED, DECLINED):
        text = text.replace(path.name, str(path).replace("'", "''"))
    button = command["button"]
    field = app.find(EDITOR)
    assert field.grab_focus()
    until("editor focus", lambda: field.get_state_set().contains(Atspi.StateType.FOCUSED))
    with clipboard_text(text):
        keys("ctrl+a", "ctrl+v")
        until("editor paste", lambda: Atspi.Text.get_text(field, 0, -1) == text)
    editor = select_text(app, field, command)
    details = {}
    if command.get("extensions"):
        details["prior"] = extensions(app.process)
    target = click(app, button)
    if command.get("approval"):
        def review():
            names = labels(app)
            if "Review database access" in names:
                return names
            if any(QUERY_ERROR.match(n) for n in names):
                return ["Denied"]

        dialog = until("attachment review", review)
        if dialog != ["Denied"]:
            shown = next(n for n in dialog if str(APPROVED) in n or str(DECLINED) in n)
            approval = dict(path=shown, pending=tab_state(active(workspace())))
            if command.get("review"):
                approval["frame"] = screenshot(folder / command["review"])
            approval["action"] = click(app, command["approval"])
            details["approval"] = approval
    names = None
    if command.get("approval") == "Cancel":
        app.find("Attachment cancelled. No statements ran.")
        persisted("cancelled document", lambda s: active(s)["sql"] == text)
    elif command.get("busy"):
        app.find("Query running")
        app.find("Cancel")
        persisted("running SQL", lambda s: active(s)["sql"] == text
                  and str(active(s)["info"]["recent"]) != before["recent"])
    elif command.get("empty"):
        app.find(lambda n: n.startswith(("Enter SQL to run", "Enter a SQL statement.",
                                          "No SQL statements found")))
        persisted("blank document", lambda s: active(s)["sql"] == text)
    else:
        persisted("fresh execution", lambda s: active(s)["sql"] == text
                  and str(active(s)["info"]["recent"]) != before["recent"])
        # The query-start save is allowed to precede the async result save.
        def settled():
            names = labels(app)
            if "Run all" not in names:
                return False
            cache = active(workspace())["cache"]
            if any(n.startswith("Result grid.") for n in names):
                return cache["headers"] and names
            if not cache["headers"] and any(QUERY_ERROR.match(n) for n in names):
                return names

        names = until("completed grid or visible error", settled)
    if command.get("extensions"):
        details["after"] = extensions(app.process)
    if command.get("multiline"):
        details["offsets"] = [n for n in names if n.startswith("Selection offset ")]
        details["durations"] = [n.strip() for n in names if re.fullmatch(r"\s*\d+ ms\s*", n)]
    return dict(before=before, editor=editor, target=target, **observation(app, names), **details)


def command_result(app, command, folder):
    op = command["op"]
    if op == "query":
        return query(app, command, folder)
    before = tab_state(active(workspace()))
    details = {}
    if op == "tab":
        target = click(app, command["target"] + (".sql" if command.get("explorer") else ""))
        persisted("tab switch", lambda s: active(s)["info"]["id"] != before["tab"])
        app.find(EDITOR)
    elif op == "refresh":
        target = click(app, "Refresh")
        app.find(lambda n: n.startswith("Result grid."))
    elif op == "highlight":
        target = click(app, "Show in editor")
        editor = app.find(EDITOR, lambda n: n.get_state_set().contains(Atspi.StateType.FOCUSED))
        details["editor"] = editor_observation(editor, True)
    elif op == "explanation":
        target = click(app, command["target"])
        details["dialog"] = app.find("Database and schema").get_name()
        visible = labels(app)
        details["explanation"] = [n for n in visible if n.startswith("Temporary tables,")]
        details["current"] = [node.get_name() for node in app.live_nodes()
                              if re.fullmatch(r"\w+\.\w+", node.get_name() or "")
                              and node.get_state_set().contains(Atspi.StateType.SELECTED)]
        details["frame"] = screenshot(folder / command["frame"])
        keys("Escape")
        until("dismiss session notice", lambda: "Database and schema" not in labels(app))
        details["dismiss"] = "Escape"
    elif op == "tree":
        catalog = command["target"]
        app.find("Database actions for " + catalog)
        collapsed = "›  " + catalog
        if collapsed in labels(app):
            details["expanded"] = click(app, collapsed)
        target = app.find("⌄  " + catalog).get_name()
        app.find("Toggle columns for " + command["table"])
        visible = labels(app)
        details["entries"] = [n for n in visible if n.startswith(("Diagram of ", "Toggle columns for "))]
    elif op == "sort":
        grid = app.find(lambda n: n.startswith("Result grid."))
        assert grid.grab_focus()
        app.find(lambda n: n.startswith("Result grid."), lambda n: n.get_state_set().contains(Atspi.StateType.FOCUSED))
        if X11:
            keys("alt+Down")
        else:
            run("wtype", "-M", "alt", "-k", "Down", "-m", "alt")
        persisted("grid order", lambda s: active(s)["cache"]["order"])
        app.find(lambda n: n.startswith("Result grid."))
        target = "Alt+Down"
    elif op == "export":
        from installed import choose_csv

        path = ROOT / "snapshot.csv"
        assert not path.exists()
        choose_csv(app, path)
        until("snapshot export", path.is_file)
        app.find(lambda n: n.startswith("Result grid."))
        details["csv"] = digest(path)
        shutil.copyfile(path, folder / path.name)
        target = "Export"
    elif op == "choose":
        opener = click(app, selector)
        app.find("Database and schema")
        target = [opener, click(app, command["target"])]
        app.find(lambda name: selector(name) and command["target"] in name)
        persisted("catalog selector", lambda s: active(s)["info"]["defaults"]["catalog"]
                  == command["target"].split(".")[0])
    elif op == "cancel":
        app.find("Query running")
        app.find("Cancel")
        if command["target"] == "Alt+Q":
            app.focus()
            if X11:
                keys("alt+q")
            else:
                run("wtype", "-M", "alt", "-k", "q", "-m", "alt")
            target = "Alt+Q"
            try:
                until("shortcut cancellation", lambda: "Query cancelled." in labels(app), timeout=2)
            except AssertionError:
                target += " then " + click(app, "Cancel")
        else:
            target = click(app, "Cancel")
        app.find("Query cancelled.")
        app.find("Run all")
    else:
        raise ValueError("Unexpected action " + op)
    return dict(before=before, target=target, **observation(app), **details)


def run_case(header, trials):
    folder = Path("evidence") / header["id"]
    folder.mkdir(parents=True)
    log = folder / "input.log"
    log.write_text(json.dumps(header) + "\n")

    def event(op, **data):
        with log.open("a", encoding="utf-8") as stream:
            print(json.dumps(dict(ns=time.monotonic_ns(), event=op, **data), ensure_ascii=False), file=stream)

    for index, trial in enumerate(trials):
        if FOLDER.exists():
            # An isolated profile per trial, including each selection and
            # each failing mutation. Keep earlier profiles until uninstall.
            FOLDER.rename(ROOT / (header["id"] + "-" + str(index) + "-previous"))
        paths = [GUARDED, SEED] if trial["fixture"] != "script" else [SEED]
        if trial["fixture"] == "import":
            IMPORT.mkdir()
            (IMPORT / "schema.sql").write_text("CREATE TABLE should_not_load(i INTEGER);")
            (IMPORT / "load.sql").write_text("INSERT INTO should_not_load VALUES (77);")
        start = fixtures()
        watch = FileWatch()
        app = None
        try:
            for step, command in enumerate(trial["commands"]):
                op = command["op"]
                if op == "launch":
                    fresh = not FOLDER.exists()
                    inputs = paths if fresh else []
                    app = SqlApp("probe", *inputs)
                    app.find(EDITOR)
                    app.focus()
                    persisted("workspace ready", lambda s: len(s["tabs"]) > 0)
                    if fresh:
                        app.text(SEED_SQL)
                    actual = installed_process(app.process, header, inputs)
                    event(op, fresh=fresh, inputs=start, approved=str(APPROVED), **actual, **observation(app))
                elif op == "quit":
                    driver = mapped_driver(app.process)
                    app.quit()
                    event(op, driver=driver, exit=app.process.returncode, lock=locked(),
                          workspace=digest(STATE), database=digest(FOLDER / "pondpilot.db"))
                else:
                    actual = command_result(app, command, folder)
                    if "frame" in command and "frame" not in actual:
                        actual["frame"] = screenshot(folder / command["frame"])
                    event(op, **actual)
        except Exception as exc:
            if app and app.process.poll() is None:
                try:
                    print("  controls", [n[:120] for n in labels(app)])
                except Exception as diagnostic:
                    print("  controls unavailable", str(diagnostic))
            print("  interrupted", header["id"], index, step, str(exc))
            # A dialog screenshot or export may already have been captured
            # before the rest of this step failed. Keep it with the failure.
            pending = [command.get("frame"), command.get("review")]
            if op == "export":
                pending.append("snapshot.csv")
            partial = {name: digest(folder / name) for name in pending if name and (folder / name).is_file()}
            name = "frame.png" if not (folder / "frame.png").exists() else "interrupted-" + str(index) + ".png"
            event("interrupted", step=step, reason=str(exc) or type(exc).__name__,
                  name=name, frame=screenshot(folder / name), partial=partial)
            kill_apps()
        finally:
            paths_touched = watch.finish()
        event("closed", inputs=fixtures(), touched=paths_touched,
              output=(ROOT / "unapproved.csv").exists(), directory=IMPORT.exists())
        if IMPORT.is_dir():
            shutil.rmtree(IMPORT)
        (ROOT / "unapproved.csv").unlink(missing_ok=True)
        (ROOT / "snapshot.csv").unlink(missing_ok=True)


def main():
    assert __debug__ and Path(os.environ["XDG_STATE_HOME"]) == FOLDER.parent
    assert Path.home() == ROOT.parent / "Offline User's 100%"
    assert os.environ["AT_SPI_BUS_ADDRESS"] == "unix:path=/runtime/a11y.sock"
    assert not FOLDER.exists() and "LD_LIBRARY_PATH" not in os.environ
    headers = json.loads(REQUEST.read_bytes())[MODE]
    plan = json.loads(PLAN.read_bytes())
    assert list(headers) == list(plan) and plan
    GUARDED.write_text("witness\n17\n")
    SEED.write_text(SEED_SQL)
    Atspi.init()
    Atspi.set_timeout(1000, 1500)
    SqlApp.bus = Gio.DBusConnection.new_for_address_sync(
        os.environ["AT_SPI_BUS_ADDRESS"],
        Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT | Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION,
        None, None,
    )
    try:
        for case, trials in plan.items():
            assert headers[case]["id"] == case and re.fullmatch(r"[a-z0-9][a-z0-9.-]+", case)
            print("  observing", case, flush=True)
            run_case(headers[case], trials)
    finally:
        kill_apps()
        SqlApp.bus.close_sync(None)
        Atspi.exit()


if __name__ == "__main__":
    main()
