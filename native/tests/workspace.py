"""Linux end-to-end workspace tests. Run only through workspace.sh."""

from contextlib import contextmanager
import fcntl
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import time

import gi

gi.require_version("Atspi", "2.0")
from gi.repository import Atspi, GLib  # noqa: E402 - select the typelib before importing it


X11 = os.environ["XDG_SESSION_TYPE"] == "x11"
FOLDER = Path.cwd() / "state" / "pondpilot"
STATE = FOLDER / "workspace.json"
OWNER = FOLDER / "workspace.owner"
REQUEST = FOLDER / "workspace.takeover"
SAMPLE = (Path("../share/pondpilot/sample-data") / "regional_sales_metrics_2024.csv").resolve()
REGIONS = Path.cwd() / "regions.csv"
WELCOME = "Welcome to PondPilot"
GUIDE = "Start data analysis with quick actions"
EDITOR = "SQL editor"
THEME = "Switch light or dark mode"
JOIN = (
    "SELECT r.leader, count(*) AS count, sum(total_revenue) AS revenue "
    "FROM pondpilot.main.regional_sales_metrics_2024 s "
    "JOIN pondpilot.main.regions r USING (region) GROUP BY 1"
)
EVIDENCE = "SELECT count(*) AS n, sum(v) AS total FROM evidence"
LONG_QUERY = (
    "INSERT INTO evidence VALUES(45); "
    "SELECT sum(i + j) FROM range(10000000) t(i), range(500000) s(j)"
)
APPS = []


def until(label, predicate, timeout=12):
    deadline = time.monotonic() + timeout
    last_error = None
    while time.monotonic() < deadline:
        context = GLib.MainContext.default()
        while context.pending():
            context.iteration(False)
        try:
            result = predicate()
            if result:
                return result
        except GLib.Error as exc:
            # The compositor can replace the window (and AT-SPI root) while
            # inspecting it, particularly during a reset or handoff.
            last_error = exc
        time.sleep(0.05)
    raise AssertionError(f"Timed out waiting for {label}") from last_error


def workspace():
    return json.loads(STATE.read_bytes())


def active(saved):
    return saved["tabs"][saved["active"]]


def persisted(label, predicate):
    def read():
        if STATE.exists():
            saved = workspace()
            if predicate(saved):
                return saved

    return until(label, read)


def saved_tab(sql):
    return active(persisted(f"saved SQL {sql!r}", lambda s: active(s)["sql"] == sql))


def version(tab, kind, sql):
    return any(v["kind"] == kind and v["content"] == sql for v in tab["info"]["versions"])


def locked():
    with (FOLDER / "workspace.lock").open("rb") as handle:
        try:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return True
        return False


def walk(node):
    yield node
    for index in range(node.get_child_count()):
        child = node.get_child_at_index(index)
        # A repaint can briefly leave a gap. Do not report a control as missing.
        for _ in range(4):
            if child is not None or index >= node.get_child_count():
                break
            time.sleep(0.005)
            child = node.get_child_at_index(index)
        if child is not None:
            yield from walk(child)


def run(*args, check=True):
    return subprocess.run(args, check=check, capture_output=True, timeout=5).stdout


def sway_focused(node, pid):
    if node.get("pid") == pid and node.get("app_id") == "pondpilot" and node.get("focused"):
        return True
    return any(sway_focused(child, pid) for child in node["nodes"] + node["floating_nodes"])


def keys(*shortcuts):
    for shortcut in shortcuts:
        if X11:
            run("xdotool", "key", "--clearmodifiers", shortcut)
        elif shortcut.startswith("ctrl+"):
            run("wtype", "-M", "ctrl", "-k", shortcut[5:], "-m", "ctrl")
        else:
            run("wtype", "-k", shortcut)


@contextmanager
def clipboard_text(text):
    if X11:
        sender = ["xclip", "-selection", "clipboard", "-in", "-quiet"]
        getter = ["xclip", "-selection", "clipboard", "-out"]
    else:
        sender = ["wl-copy", "--foreground", "--type", "text/plain;charset=utf-8"]
        getter = ["wl-paste", "--type", "text/plain;charset=utf-8", "--no-newline"]
    with subprocess.Popen(sender, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) as clip:
        try:
            clip.stdin.write(text.encode())
            clip.stdin.close()
            until("clipboard ownership", lambda: run(*getter, check=False) == text.encode())
            yield
        finally:
            clip.terminate()


class App:
    def __init__(self, label, *args, env=None, pass_fds=()):
        self.label = label
        with Path(f"{label}.log").open("wb") as log:
            self.process = subprocess.Popen(["../bin/pondpilot", *args], stdout=log, stderr=log,
                                            env=env, pass_fds=pass_fds)
        APPS.append(self)

    def nodes(self):
        assert self.process.poll() is None, f"{self.label} exited with {self.process.returncode}"
        desktop = Atspi.get_desktop(0)
        for index in range(desktop.get_child_count()):
            app = desktop.get_child_at_index(index)
            if app is not None and app.get_process_id() == self.process.pid:
                yield from walk(app)

    def find(self, name, predicate=lambda n: True):
        def match():
            for node in self.nodes():
                label = node.get_name() or ""
                if (name(label) if callable(name) else label == name) and predicate(node):
                    return node

        return until(f"{self.label} {name}", match)

    def click(self, name):
        node = self.find(name, lambda n: n.get_action_iface() and n.get_n_actions())
        assert node.do_action(0), f"Action failed on {name!r}"

    def focus(self):
        # Focus the correct process explicitly during two-window takeovers.
        pid = str(self.process.pid)
        if X11:
            windows = until("X11 window", lambda: run(
                "xdotool", "search", "--all", "--onlyvisible", "--pid", pid, "--name", "^PondPilot$", check=False
            ).splitlines())
            assert len(windows) == 1
            run("xdotool", "windowfocus", windows[0])
            until("X11 focus", lambda: run("xdotool", "getwindowfocus").strip() == windows[0])
        else:
            # The accessibility tree can precede Sway's first mapped frame.
            until("Wayland window", lambda: subprocess.run(
                ["swaymsg", "-q", f"[pid={pid}] focus"], capture_output=True, timeout=5
            ).returncode == 0)
            until("Wayland focus", lambda: sway_focused(json.loads(run("swaymsg", "-r", "-t", "get_tree")), int(pid)))

    def text(self, sql, field=EDITOR):
        self.find(field, lambda n: Atspi.Text.get_text(n, 0, -1) == sql)

    def edit(self, text, field=EDITOR, save=False):
        self.paste_and_check(text, field, "ctrl+s" if save else None)

    def paste_and_check(self, text, field, shortcut):
        self.focus()
        if field == "Filter by name" and not any(n.get_name() == field for n in self.nodes()):
            # The search of the explorer is an icon until it is needed.
            assert self.find("Search explorer").do_action(0)
        assert self.find(field).grab_focus()
        self.find(field, lambda n: n.get_state_set().contains(Atspi.StateType.FOCUSED))
        with clipboard_text(text):
            keys("ctrl+a", "ctrl+v")
            if shortcut:
                keys(shortcut)
            self.text(text, field)

    def query(self, sql, headers, rows):
        self.edit(sql)
        keys("ctrl+Return")
        return self.saved_result(sql, headers, rows)

    def saved_result(self, sql, headers, rows):
        result = persisted(
            f"{sql!r} to produce {rows}",
            lambda s: active(s)["sql"] == sql and active(s)["cache"]["headers"] == headers
            and active(s)["cache"]["rows"] == rows,
        )
        return active(result)

    def quit(self):
        self.focus()
        keys("ctrl+q")
        self.closed()

    def closed(self):
        assert self.process.wait(timeout=10) == 0, f"{self.label} exited with {self.process.returncode}"


class Interrupted(App):
    def __init__(self, label, target):
        super().__init__(label, env=dict(os.environ, LD_PRELOAD=str(Path("../bin/crash.so").resolve()),
                                        POND_CRASH_AT=str(target)))

    @staticmethod
    def arm():
        Path("interrupt").touch(exist_ok=False)

    def interrupted(self):
        assert self.process.wait(timeout=12) == -signal.SIGKILL
        assert not Path("interrupt").exists() and not locked()


def create_sources(app):
    app.click("Add data source")
    app.click("Try sample sales data")
    saved = persisted("sales preview", lambda s: active(s)["cache"]["total"] == 36)
    assert active(saved)["cache"]["rows"][0][:3] == ["2024-01", "North", "54774"]
    assert saved["sources"][0]["path"] == str(SAMPLE)
    app.click("Add data source")
    app.click("Open by path")
    app.edit(str(REGIONS), "File or folder path")
    app.click("Open")
    saved = persisted("regions preview", lambda s: active(s)["cache"]["rows"] == [["North", "Sam"]])
    assert [(x["path"], x["alias"]) for x in saved["sources"]] == [
        (str(SAMPLE), "regional_sales_metrics_2024"), (str(REGIONS), "regions")
    ]


def setup_workspace():
    app = App("welcome")
    app.find(WELCOME)
    app.click("Get started")
    app.find(GUIDE)
    persisted("onboarding acknowledgement", lambda s: s["onboarded"])
    app.quit()
    assert not locked() and not OWNER.exists()
    assert FOLDER.stat().st_mode & 0o777 == 0o700
    assert STATE.stat().st_mode & 0o777 == 0o600

    app = App("join")
    app.find(GUIDE)
    assert WELCOME not in [n.get_name() for n in app.nodes()]
    create_sources(app)
    app.click("Create new query")
    app.text("")
    app.edit(JOIN, save=True)
    tab = saved_tab(JOIN)
    assert version(tab, "manual", JOIN)
    keys("ctrl+Return")
    app.find("799,080")
    saved = persisted("joined rows", lambda s: active(s)["cache"]["rows"] == [["Sam", "12", "799080"]])
    assert active(saved)["cache"]["headers"] == ["leader", "count", "revenue"]
    app.quit()
    app = App("history")
    app.text(JOIN)
    app.find("799,080")
    assert active(workspace())["info"]["id"] == tab["info"]["id"]
    app.click("History")
    app.find("Version history")
    app.find(lambda name: " UTC   manual, 1 line" in name)
    app.find("This version matches the working copy.")
    app.click("Close version history")
    app.text(JOIN)
    changed = "CREATE TABLE must_not_run AS SELECT 1"
    app.edit(changed)
    saved_tab(changed)
    app.click("History")
    app.click(lambda name: " UTC   manual, 1 line" in name)
    app.find("1−")
    app.find(JOIN)
    app.find("1+")
    app.find(changed)
    app.click("Restore")
    app.find("Restore this version?")
    app.click("Restore")
    app.text(JOIN)
    restored = saved_tab(JOIN)
    assert version(restored, "restored", JOIN)
    assert any(v["content"] == changed for v in restored["info"]["versions"])
    print("  first launch, sample and local files, fully qualified join, restart, history diff and restore passed")
    return app


def query_sessions(app):
    setup = (
        "CREATE TABLE evidence(v INTEGER); INSERT INTO evidence VALUES(7); "
        "CREATE TEMP TABLE per_tab AS SELECT 10 AS v; SET VARIABLE p = 1; "
        "SELECT v + getvariable('p') AS total FROM per_tab"
    )
    # Submit before the accessibility read. An autosave during that read
    # would own the version, since Run deduplicates identical SQL.
    app.paste_and_check(setup, EDITOR, "ctrl+Return")
    first = app.saved_result(setup, ["total"], [["11"]])
    assert version(first, "run", setup)
    app.click("Create new query")
    app.text("")
    other = (
        "CREATE TEMP TABLE per_tab AS SELECT 20 AS v; SET VARIABLE p = 2; "
        "SELECT v + getvariable('p') AS total FROM per_tab"
    )
    second = app.query(other, ["total"], [["22"]])
    assert first["info"]["id"] != second["info"]["id"]
    app.click("query")
    app.text(setup)
    check = "SELECT v + getvariable('p') AS first_tab FROM per_tab"
    app.query(check, ["first_tab"], [["11"]])
    app.click("query_1")
    app.text(other)
    app.edit("INSERT INTO evidence VALUES(99);" + "\nSELECT * FROM missing_relation;")
    keys("ctrl+Return")
    app.find(lambda name: name.startswith("Line 2, statement 2\n") and "missing_relation" in name)
    app.query(EVIDENCE, ["n", "total"], [["1", "7"]])
    app.edit(LONG_QUERY)
    keys("ctrl+Return")
    app.find("Query running")
    app.click("query")
    app.text(check)
    app.query("SELECT v + getvariable('p') AS while_busy FROM per_tab", ["while_busy"], [["11"]])
    app.find("Query running")
    app.click("query_1")
    app.text(LONG_QUERY)
    app.click("Cancel")
    app.find("Query cancelled.")
    app.query(EVIDENCE, ["n", "total"], [["1", "7"]])
    print("  per-tab variables and temporary tables, concurrent query, error and cancel rollback passed")


def handoff(source, target, text, busy=False, saving=False):
    before = OWNER.read_bytes()
    assert locked() and before and not REQUEST.exists()
    target.find("PondPilot is already open")
    target.click("Take over")
    if busy or saving:
        # Sway tiles both windows. The status bar ellipsizes long messages
        # at half width, whereas the modal has room for the full text.
        source.find(lambda name: name.startswith("Waiting for running work to finish"))
        target.find("Waiting for the first window to finish saving…")
        assert locked() and OWNER.read_bytes() == before and REQUEST.read_bytes() == before
        if busy:
            source.find("Query running")
            source.click("Cancel")
        if saving:
            source.text(text)
            Path("paused").unlink()
    source.find("Take over")
    target.text(text)
    target.find("●   DuckDB", lambda n: n.get_description() == "3 objects")
    assert locked() and OWNER.read_bytes() != before and not REQUEST.exists()
    assert active(workspace())["sql"] == text


def takeover_and_recovery(app):
    before = OWNER.read_bytes()
    other = Interrupted("takeover", STATE)
    other.find("Take over")
    assert OWNER.read_bytes() == before
    app.edit(LONG_QUERY)
    keys("ctrl+Return")
    app.find("Query running")
    handoff(app, other, LONG_QUERY, busy=True)
    other.query(EVIDENCE, ["n", "total"], [["1", "7"]])
    # Pause just before autosave publishes the first edit. The owner must
    # still accept a second edit, hold the lock and hand off only the latest.
    other.find("Saved locally")
    before_save = STATE.read_bytes()
    Path("pause").touch(exist_ok=False)
    older = "INSERT INTO evidence VALUES(555)"
    other.edit(older)
    until("autosave awaiting rename", Path("paused").is_file)
    staged, = FOLDER.glob(".workspace.json.blood-tmp-*")
    assert active(json.loads(staged.read_bytes()))["sql"] == older
    pending = "INSERT INTO evidence VALUES(666)"
    other.edit(pending)
    assert STATE.read_bytes() == before_save
    handoff(other, app, pending, saving=True)
    assert not staged.exists()
    other.click("Close this window")
    other.closed()
    assert locked()

    # Kill only after the UI acknowledged the autosave. The unexecuted
    # mutation must remain editable without running during recovery.
    unrun = "INSERT INTO evidence VALUES(777)"
    # Autosave checkpoints are coalesced for one second after a version.
    last = active(workspace())["info"]["versions"][-1]["time"]
    until("next autosave interval", lambda: time.time_ns() > last + 1_000_000_000)
    app.edit(unrun)
    tab = saved_tab(unrun)
    assert version(tab, "auto", unrun)
    app.find("Saved locally")
    stale = OWNER.read_bytes()
    app.process.kill()
    assert app.process.wait(timeout=5) == -signal.SIGKILL
    assert not locked() and OWNER.read_bytes() == stale
    app = App("recovered")
    app.text(unrun)
    assert locked() and OWNER.read_bytes() != stale
    assert active(workspace())["info"]["id"] == tab["info"]["id"]
    app.find("●   DuckDB", lambda n: n.get_description() == "3 objects")
    app.query(EVIDENCE, ["n", "total"], [["1", "7"]])
    app.query(JOIN, ["leader", "count", "revenue"], [["Sam", "12", "799080"]])
    print("  takeover during query and blocked autosave, crash after autosave and no SQL replay passed")
    return app


def save_failure(app):
    app.find("Saved locally")
    old = STATE.read_bytes()
    edit = "SELECT 'pending' AS saved_value"
    FOLDER.chmod(0o500)
    try:
        app.edit(edit, save=True)
        app.find("Save failed")
        keys("ctrl+q")
        app.find("Your changes could not be saved")
        assert STATE.read_bytes() == old
        app.click("Cancel")
        app.text(edit)
    finally:
        FOLDER.chmod(0o700)
    app.focus()
    keys("ctrl+s")
    app.find("Saved locally")
    saved_tab(edit)
    print("  permission failure, close guard, cancellation and retry passed")


def saved_data(app):
    app.click("Settings")
    app.click("Saved Data")
    app.find("Persistent")


def reset(app):
    sentinel = FOLDER / "unrelated.db"
    sentinel.write_bytes(b"external")
    before = workspace()
    saved_data(app)
    app.click("Checkpoint")
    app.find("Workspace database checkpointed")
    cookie = OWNER.read_bytes()
    app.click("Clear Database")
    app.find("Clear the PondPilot database?")
    app.click("Clear database")
    app.text(active(before)["sql"])
    app.find("●   DuckDB", lambda n: n.get_description() == "2 objects")
    assert locked() and OWNER.read_bytes() != cookie
    after = workspace()
    assert after["sources"] == before["sources"]
    assert [(x["sql"], x["info"]["id"], x["info"]["versions"]) for x in after["tabs"]] == [
        (x["sql"], x["info"]["id"], x["info"]["versions"]) for x in before["tabs"]
    ]
    app.query(
        "SELECT count(*) AS remaining FROM duckdb_tables() WHERE table_name='evidence'",
        ["remaining"], [["0"]],
    )
    app.query(JOIN, ["leader", "count", "revenue"], [["Sam", "12", "799080"]])
    assert sentinel.read_bytes() == b"external" and not list(FOLDER.glob("*.reset"))
    saved_data(app)
    cookie = OWNER.read_bytes()
    app.click("Clear all")
    app.find("Clear all PondPilot data?")
    app.click("Clear app data")
    app.find(WELCOME)
    assert locked() and OWNER.read_bytes() != cookie
    after = persisted("cleared workspace", lambda s: not s["onboarded"])
    assert not after["sources"] and not after["closed"]
    assert len(after["tabs"]) == 1 and active(after)["info"]["kind"] == "guide"
    assert sentinel.read_bytes() == b"external" and not list(FOLDER.glob("*.reset"))
    app.quit()
    print("  checkpoint, clear database and clear all with separate confirmations passed")


def unreadable(label, body):
    STATE.write_bytes(body)
    db = FOLDER / "pondpilot.db"
    before = db.read_bytes()
    app = App(label)
    app.click("Get started")
    app.find("Saving disabled")
    app.click("New query")
    app.edit("SELECT 'cannot persist'", save=True)
    keys("ctrl+q")
    app.find("Your changes could not be saved")
    app.click("Discard and close")
    app.closed()
    assert STATE.read_bytes() == body and db.read_bytes() == before
    assert not (FOLDER / "workspace.before-v1.json").exists()
    print(f"  {label} metadata and existing database preserved")


def migration():
    regions = "SELECT count(*) AS regions FROM data"
    sales = "SELECT count(*) AS sales FROM data"
    original = json.dumps({
        "tabs": [{"path": str(REGIONS), "sql": regions}, {"path": str(SAMPLE), "sql": sales}],
        "active": 1, "light": True,
    }).encode()
    STATE.write_bytes(original)
    backup = FOLDER / "workspace.before-v1.json"
    Interrupted.arm()
    Interrupted("migrating", backup).interrupted()
    assert STATE.read_bytes() == backup.read_bytes() == original
    app = App("prototype")
    app.text(sales)
    app.find("●   DuckDB", lambda n: n.get_description() == "2 objects")
    saved = persisted("migrated metadata", lambda s: s.get("version") == 1 and len(s["sources"]) == 2)
    assert backup.read_bytes() == original
    assert saved["active"] == 1 and saved["light"]
    ids = [tab["info"]["id"] for tab in saved["tabs"]]
    assert len(set(ids)) == 2 and all(ids)
    assert [tab["info"]["binding"] for tab in saved["tabs"]] == ["regions", "regional_sales_metrics_2024"]
    app.find("36 rows")
    app.query(sales, ["sales"], [["36"]])
    app.click("query")
    app.text(regions)
    app.find("Sam")
    app.query(regions, ["regions"], [["1"]])
    app.quit()

    # A process died after staging metadata but before committing an app
    # reset. Recovery must restore it before handling command-line files.
    STATE.rename(FOLDER / "workspace.json.reset")
    (FOLDER / "workspace.reset").write_text("prepare-app")
    path = Path.cwd() / "never execute.sql"
    sql = "CREATE TABLE imported AS SELECT 10"
    path.write_text(sql)
    app = App("interrupted-reset", path)
    app.text(sql)
    app.find("●   DuckDB", lambda n: n.get_description() == "2 objects")
    saved = persisted("imported command-line SQL", lambda s: active(s)["sql"] == sql)
    assert [tab["info"]["id"] for tab in saved["tabs"][:2]] == ids
    assert not list(FOLDER.glob("*.reset")) and backup.read_bytes() == original
    app.query("SELECT count(*) AS ran FROM duckdb_tables() WHERE table_name='imported'", ["ran"], [["0"]])
    app.quit()
    assert path.read_text() == sql
    print("  SIGKILL after migration backup, both data bindings, interrupted reset and SQL import passed")


def crash_recovery():
    db = FOLDER / "pondpilot.db"
    backup = (FOLDER / "workspace.before-v1.json").read_bytes()
    sentinel = FOLDER / "separate.duckdb"
    other_db = db.read_bytes()
    sentinel.write_bytes(other_db)
    app = Interrupted("saving", STATE)
    app.find(EDITOR)
    known = "SELECT 42 AS acknowledged"
    app.edit(known, save=True)
    assert version(saved_tab(known), "manual", known)
    app.find("Saved locally")
    before = STATE.read_bytes()
    app.arm()
    keys("a")
    app.interrupted()
    assert STATE.read_bytes() == before
    staged = list(FOLDER.glob(".workspace.json.blood-tmp-*"))
    assert len(staged) == 1 and active(json.loads(staged[0].read_bytes()))["sql"] == known + "a"
    for name in ["workspace.owner", "workspace.before-v1.json", "workspace.reset"]:
        stale = FOLDER / f".{name}.blood-tmp-19-523"
        stale.write_bytes(b"unfinished")
        staged.append(stale)
    clip = FOLDER / "clipboard"
    clip.mkdir(mode=0o700, exist_ok=True)
    staged.append(clip / ".clipboard_5.csv.blood-tmp-19-523")
    staged[-1].write_bytes(b"incomplete")
    # Another process can be preparing a takeover even under this lock.
    near = [FOLDER / name for name in [
        ".workspace.json.blood-tmp-19-523.keep", ".workspace.json.blood-tmp-19-",
        ".workspace.json.blood-tmp-x-523", ".separate.duckdb.blood-tmp-19-523",
        ".workspace.takeover.blood-tmp-19-523", "clipboard/.clipboard_05.csv.blood-tmp-19-523",
    ]]
    for path in near:
        path.write_bytes(b"unrelated")
    link = FOLDER / ".workspace.owner.blood-tmp-19-524"
    link.symlink_to(sentinel)
    directory = FOLDER / ".workspace.json.blood-tmp-19-525"
    directory.mkdir()

    # Force an existing WAL before arming the next commit. Its fsync has
    # completed when we kill the process, even if no UI receipt was sent.
    app = Interrupted("committing", FOLDER / "pondpilot.db.wal")
    app.text(known)
    assert not any(p.exists() for p in staged)
    app.query("CREATE TABLE receipts(n INTEGER); INSERT INTO receipts VALUES (1); SELECT n FROM receipts",
              ["n"], [["1"]])
    mutation = "INSERT INTO receipts VALUES (20); SELECT sum(n) AS n FROM receipts"
    app.edit(mutation, save=True)
    saved_tab(mutation)
    app.find("Saved locally")
    app.arm()
    keys("ctrl+Return")
    app.interrupted()
    app = Interrupted("resetting", FOLDER / "pondpilot.db.reset")
    app.text(mutation)
    check = "SELECT count(*) AS rows, sum(n) AS total FROM receipts"
    app.query(check, ["rows", "total"], [["2", "21"]])
    saved_data(app)
    app.click("Clear Database")
    app.find("Clear the PondPilot database?")
    app.arm()
    app.click("Clear database")
    app.interrupted()
    assert (FOLDER / "workspace.reset").read_text() == "prepare-db"
    assert (FOLDER / "pondpilot.db.reset").is_file() and not db.exists()
    app = App("undo-reset")
    app.text(check)
    app.query(check, ["rows", "total"], [["2", "21"]])
    app.quit()
    assert not list(FOLDER.glob("*.reset")) and sentinel.read_bytes() == other_db
    assert all(p.read_bytes() == b"unrelated" for p in near) and directory.is_dir() and link.is_symlink()
    assert (FOLDER / "workspace.before-v1.json").read_bytes() == backup
    print("  SIGKILL before autosave rename, after WAL sync and during database reset passed")


def clipboard_imports():
    # Materialization uses a temporary, private source. A later clipboard
    # change must not replace the data the user saw in the wizard.
    folder = FOLDER / "clipboard"
    before = {p.name: p.read_bytes() for p in folder.glob("*")}
    sources = workspace()["sources"]
    app = App("clipboard")
    app.focus()
    with clipboard_text(" "):
        app.click("Add data source")
        app.find("Import from clipboard")
        app.click("Paste CSV")
        app.find("No clipboard text available")
        app.click("Import")
        app.find("The clipboard is empty.")
        app.click("Cancel")
    named, generated = ["id", "name"], ["column0", "column1"]
    for fmt, text, headers, rows in [
        ("CSV", "id,name\n1,Alice\n2,Bob\n", named, [["1", "Alice"], ["2", "Bob"]]),
        ("TSV", "3\tChloé\n4\tDiego\n", generated, [["3", "Chloé"], ["4", "Diego"]]),
        ("JSON", '[{"id":5,"name":"Evan"}]', named, [["5", "Evan"]]),
        ("CSV", '6,"Fern, Jr"\n7,Grace\n', generated, [["6", "Fern, Jr"], ["7", "Grace"]]),
        ("TSV", "id\tname\n8\tHana\n", named, [["8", "Hana"]]),
    ]:
        app.focus()
        with clipboard_text(text):
            app.click("Add data source")
            app.click("Check clipboard")
            app.find("Data detected on your clipboard")
            app.click(f"Paste {fmt}")
            app.find(f"Import {fmt} from clipboard")
            app.find(text.splitlines()[0])
        table = f"pasted_{fmt.lower()}" + ("_raw" if headers == generated else "")
        if fmt == "JSON":
            app.edit("PASTED_CSV", "Table name")
            app.click("Import")
            app.find("Choose a unique table name.")
        app.edit(table, "Table name")
        if fmt != "JSON":
            app.find("☑  First row contains headers")
        if headers == generated:
            app.click("☑  First row contains headers")
            app.find("☐  First row contains headers")
        app.click("Import")
        saved = persisted(f"materialized {table}", lambda s: active(s)["info"]["name"] == table and
                          active(s)["cache"]["rows"] == rows)
        assert active(saved)["cache"]["headers"] == headers
        assert saved["sources"] == sources
        assert {p.name: p.read_bytes() for p in folder.glob("*")} == before
    app.quit()
    app = App("clipboard-reopened")
    app.click("Create new query")
    app.text("")
    app.query("SELECT sum(id) AS total FROM (FROM pasted_csv UNION ALL FROM pasted_tsv UNION ALL FROM pasted_json "
              "UNION ALL FROM pasted_csv_raw UNION ALL FROM pasted_tsv_raw)", ["total"], [["36"]])
    app.quit()
    print("  clipboard errors, CSV and TSV header modes, JSON, staging cleanup and restart passed")


def reviewed_attachments():
    # Copy the checkpointed database after the preceding clean exit. The
    # copy is an independent, unregistered input outside app-private storage.
    external = Path.cwd() / "Review O'Brien.duckdb"
    shutil.copyfile(FOLDER / "pondpilot.db", external)
    original = external.read_bytes()
    sources = workspace()["sources"]
    quoted = "'" + str(external).replace("'", "''") + "'"
    sql = (f'INSERT INTO review_log VALUES (1); ATTACH {quoted} AS "approved source" (READ_ONLY); '
           'SELECT sum(id) AS total FROM "approved source".main.pasted_csv')
    check = ("SELECT (SELECT count(*) FROM review_log) AS executed, count(*) AS attached "
             "FROM duckdb_databases() WHERE database_name='approved source'")

    def review(app):
        app.edit(sql)
        keys("ctrl+Return")
        app.find("Review database access")
        app.find(f'"approved source"\n{external}')

    app = App("attachment-review")
    app.find(EDITOR)
    app.query("CREATE TABLE review_log(n INTEGER); SELECT count(*) AS n FROM review_log", ["n"], [["0"]])
    review(app)
    app.click("Cancel")
    app.find("Attachment cancelled. No statements ran.")
    app.query(check, ["executed", "attached"], [["0", "0"]])
    for n in [1, 2]:
        review(app)
        app.click("Attach read-only")
        saved = persisted("approved attachment", lambda s: active(s)["sql"] == sql and
                          active(s)["cache"]["rows"] == [["3"]])
        assert saved["sources"] == sources
        if n == 1:
            app.edit('DELETE FROM "approved source".main.pasted_csv')
            keys("ctrl+Return")
            app.find(lambda name: name.startswith("Line 1, statement 1\n") and "read-only" in name)
            app.query('DETACH "approved source"; ' + check, ["executed", "attached"], [["1", "0"]])
    app.quit()
    app = App("attachment-reopened")
    app.text(sql)
    app.query(check, ["executed", "attached"], [["2", "0"]])
    app.quit()
    assert external.read_bytes() == original and workspace()["sources"] == sources
    print("  reviewed SQL ATTACH, cancel before mutation, read-only access, DETACH and no replay passed")


def diagnostics():
    for app in APPS:
        if app.process.poll() is None:
            try:
                print(app.label, [n.get_name()[:140] for n in app.nodes() if n.get_name()], file=sys.stderr)
            except GLib.Error as exc:
                print(exc, file=sys.stderr)
    if STATE.exists():
        try:
            tab = active(workspace())
            print("Active tab", tab["info"]["name"], tab["sql"][:180], tab["cache"]["headers"],
                  tab["cache"]["rows"][:3], file=sys.stderr)
        except (ValueError, IndexError, KeyError):
            pass


def kill_apps():
    for app in APPS:
        if app.process.poll() is None:
            app.process.kill()
            app.process.wait(timeout=5)


def main():
    assert __debug__ and Path(os.environ["XDG_STATE_HOME"]) == FOLDER.parent
    assert os.environ["AT_SPI_BUS_ADDRESS"] == f"unix:path={Path.cwd()}/a11y.sock"
    assert not FOLDER.exists()
    sample = SAMPLE.read_bytes()
    regions = b"region,leader\nNorth,Sam\n"
    REGIONS.write_bytes(regions)
    Atspi.init()
    Atspi.set_timeout(1000, 1500)
    try:
        app = setup_workspace()
        query_sessions(app)
        app = takeover_and_recovery(app)
        save_failure(app)
        reset(app)
        unreadable("malformed", b'{"tabs":[')
        unreadable("unsupported", b'{"version":999,"tabs":[]}')
        migration()
        crash_recovery()
        clipboard_imports()
        reviewed_attachments()
        assert SAMPLE.read_bytes() == sample and REGIONS.read_bytes() == regions
        assert not locked()
    except Exception:
        diagnostics()
        raise
    finally:
        kill_apps()
        Atspi.exit()


if __name__ == "__main__":
    main()
