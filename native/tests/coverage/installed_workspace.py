"""Exercise real installed workspace owners in the package test's private home."""

import errno
import json
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import time
import traceback

from installed_evidence import MODE, REQUEST, installed_process, mapped_driver, screenshot
from installed_grid import bounds, press
from installed_sql import FileWatch, Gio, SqlApp, digest, labels
from workspace import (
    App, Atspi, EDITOR, FOLDER, GLib, OWNER, REQUEST as TAKEOVER, STATE,
    X11, active, clipboard_text, diagnostics, keys, kill_apps, locked, persisted, run, saved_tab, until, workspace,
)

ROOT = Path.cwd()
DB = FOLDER / "pondpilot.db"
WAL = FOLDER / "pondpilot.db.wal"
RESET = FOLDER / "workspace.reset"
BACKUP = FOLDER / "workspace.before-v1.json"
PAUSE = ROOT / "pause"
PAUSED = ROOT / "paused"
ARM = ROOT / "interrupt"
FIRST = "SELECT 11 AS original"
DRAFT = "SELECT 275 AS before_ready"
NEXT = "SELECT 22 AS from_a"
LAST = "SELECT 33 AS from_b"
ACK = "SELECT 42 AS acknowledged"
MARKER = "CREATE TABLE receipts AS SELECT 311 AS n; SELECT n FROM receipts"
REMAINING = ("SELECT count(*) AS remaining FROM duckdb_tables() "
             "WHERE database_name='pondpilot' AND table_name IN ('receipts','pasted_csv')")


def saved_summary(data):
    # Keep IDs and the full version content. A stale result cache or focus
    # timestamp is allowed to change when the database is reopened.
    def tab(item):
        info = item["info"]
        result = dict(kind=info["kind"], id=str(info["id"]), name=info["name"], sql=item["sql"],
                      history=[[v["kind"], v["content"]] for v in info["versions"]])
        if info["kind"] == "comparison":
            result["comparison"] = info["comparison"]
        return result

    return dict(version=data["version"], active=data["active"], tabs=[tab(item) for item in data["tabs"]],
                closed=[tab(item) for item in data["closed"]], light=data["light"], sidebar=data["sidebar"],
                onboarded=data["onboarded"], sources=[[Path(s["path"]).name, s["alias"]] for s in data["sources"]])


def snapshot():
    data = workspace()
    return dict(
        active=data["active"],
        version=data["version"],
        tabs=[dict(
            id=str(tab["info"]["id"]),
            sql=tab["sql"],
            binding=tab["info"].get("binding", ""),
            runs=sum(v["kind"] == "run" for v in tab["info"]["versions"]),
            headers=tab["cache"]["headers"],
            rows=tab["cache"]["rows"][:4],
        ) for tab in data["tabs"]],
    )


def control(app, name):
    node = app.find(name)
    flags = node.get_state_set()
    return dict(name=node.get_name(), enabled=flags.contains(Atspi.StateType.ENABLED),
                sensitive=flags.contains(Atspi.StateType.SENSITIVE))


def window_gone(pid):
    if X11:
        return not run("xdotool", "search", "--all", "--onlyvisible", "--pid", str(pid),
                       "--name", "^PondPilot$", check=False)

    def contains(node):
        return (node.get("pid") == pid and node.get("app_id") == "pondpilot") or any(
            contains(child) for child in node["nodes"] + node["floating_nodes"]
        )

    return not contains(json.loads(run("swaymsg", "-r", "-t", "get_tree")))


class Trial:
    def __init__(self, header):
        self.header = header
        self.path = ROOT / "evidence" / header["id"]
        self.path.mkdir(parents=True)
        self.trace = self.path / "input.log"
        self.trace.write_text(json.dumps(header) + "\n")
        self.folder = ROOT / header["id"]
        self.folder.mkdir()
        self.seed = self.folder / "Original.sql"
        self.seed.write_text(FIRST)
        self.apps = []

    def emit(self, event, **data):
        with self.trace.open("a", encoding="utf-8") as stream:
            print(json.dumps(dict(event=event, ns=str(time.monotonic_ns()), **data)), file=stream)

    def launch(self, *files, boundary=None):
        label = self.header["id"] + "-" + str(len(self.apps))
        env = os.environ.copy()
        if boundary:
            env.update(LD_PRELOAD=str(ROOT.parent / "crash.so"), POND_CRASH_AT=str(boundary))
        # The migration interruption exits before a desktop is mounted.
        client = App if boundary == BACKUP else SqlApp
        app = client(label, *files, env=env)
        self.apps.append(app)
        if boundary == BACKUP:
            until("published migration backup", PAUSED.is_file)
        details = installed_process(app.process, self.header, files)
        self.emit("launch", **details, boundary=boundary.name if boundary else None)
        return app

    def frame(self, app, name="frame.png"):
        app.focus()
        self.emit("frame", name=name, pid=app.process.pid, driver=mapped_driver(app.process),
                  sha256=screenshot(self.path / name))

    def close(self, app, action=None):
        if action:
            app.click(action)
            app.closed()
        else:
            app.quit()
        self.emit("exit", pid=app.process.pid, code=app.process.returncode, locked=locked())

    def killed(self, app):
        code = app.process.wait(timeout=15)
        assert code == -signal.SIGKILL and not ARM.exists()
        self.emit("exit", pid=app.process.pid, code=code, locked=locked())

    def document(self, app, sql, stage):
        app.text(sql)
        saved_tab(sql)
        self.emit(stage, pid=app.process.pid, owner=digest(OWNER) if OWNER.exists() else None, locked=locked(),
                  request=TAKEOVER.exists(), state=snapshot())

    def query(self, app, sql, headers, rows):
        app.find("●   DuckDB")
        app.query(sql, headers, rows)
        self.emit("query", pid=app.process.pid, state=snapshot())

    def unsupported(self):
        path = self.folder / "Budget.unsupported"
        path.write_text("SELECT 999 AS forbidden")
        app = self.launch(path)
        invalid = app.find(lambda name: name.startswith("Unsupported file type"))
        self.emit("invalid", pid=app.process.pid, notice=invalid.get_name(), before=digest(path))
        self.frame(app, "notice.png")
        app.click("New query")
        # The start guide also has empty SQL. Wait for its replacement
        # before binding the draft and subsequent result to the same tab.
        persisted("new script", lambda data: active(data)["info"]["kind"] == "script")
        self.document(app, "", "empty")
        self.query(app, ACK, ["acknowledged"], [["42"]])
        self.frame(app)
        self.close(app)
        self.emit("preserved", after=digest(path))

    def resize(self, app, request):
        app.focus()
        pid = app.process.pid
        w, h = request
        minimum = None
        if X11:
            window = run("xdotool", "getwindowfocus").strip()
            assert int(run("xdotool", "getwindowpid", window)) == pid
            hints = run("xprop", "-id", window, "WM_NORMAL_HINTS").decode()
            limits = re.search(r"minimum size:\s*(\d+) by (\d+)", hints)
            assert limits, hints
            # Xvfb has no window manager. Apply this window's actual
            # PMinSize constraints as a conforming manager would.
            minimum = list(map(int, limits.groups()))
            w, h = max(w, minimum[0]), max(h, minimum[1])
            run("xdotool", "windowsize", "--sync", window, str(w), str(h))
            geometry = dict(line.split("=") for line in run(
                "xdotool", "getwindowgeometry", "--shell", window).decode().splitlines())
            actual = [int(geometry[k]) for k in ("WIDTH", "HEIGHT")]
        else:
            run("swaymsg", "-q", f"[pid={pid}] floating enable, border none, "
                f"resize set width {w} px height {h} px, move position 0 0")

            def size(node):
                if node.get("pid") == pid and node.get("app_id") == "pondpilot":
                    return [node["window_rect"][k] for k in ("width", "height")]
                for child in node["nodes"] + node["floating_nodes"]:
                    if result := size(child):
                        return result

            actual = until("floating window geometry", lambda: size(json.loads(run("swaymsg", "-r", "-t", "get_tree"))))
        frame = app.find("PondPilot", lambda node: node.get_role() == Atspi.Role.FRAME)
        until("desktop resize", lambda: bounds(frame)[2:] == actual)
        return actual, minimum

    def small_window(self, request):
        app = self.launch(self.seed)
        app.find("●   DuckDB")
        self.document(app, FIRST, "initial")
        package = (Path("/proc") / str(app.process.pid) / "exe").resolve().parents[1]
        desktop = (package / "share/applications/pondpilot.desktop").read_text().splitlines()
        self.emit("target", pid=app.process.pid, title=(package / "README.md").read_text().splitlines()[0],
                  launcher=[line for line in desktop if line.startswith(("Type=", "Exec=", "Terminal="))])
        for index, requested in enumerate(((1280, 800), request, (1280, 800))):
            actual, minimum = self.resize(app, requested)
            self.query(app, f"SELECT {index + 1} AS viewport", ["viewport"], [[str(index + 1)]])
            table = app.find(lambda label: label.startswith("Result grid. 1 row."))
            button = app.find("Run all")
            names = labels(app)
            self.emit("window", pid=app.process.pid, requested=requested, actual=actual, minimum=minimum,
                      run=control(app, "Run all"), rects=[bounds(app.find(EDITOR)), bounds(button), bounds(table)],
                      explorer=[n for n in names if n in ("Show explorer", "Collapse sidebar", "Expand sidebar")],
                      warnings=[name for name in names if re.search(r"mobile|not supported on|unsupported device", name, re.I)])
            self.frame(app, ("initial.png", "compact.png", "frame.png")[index])
        self.close(app)

    def startup(self):
        PAUSE.touch(exist_ok=False)
        app = self.launch(self.seed, boundary=DB)
        until("first database sync", PAUSED.is_file)
        app.find("●   Opening DuckDB…")
        app.text(FIRST)
        app.focus()
        keys("ctrl+t")
        app.text("")
        app.edit(DRAFT)
        keys("ctrl+Return")
        self.document(app, DRAFT, "early")
        self.emit("waiting", buttons=[control(app, n) for n in ("Run all", "Run options")],
                  paused=PAUSED.exists())
        self.frame(app, "opening.png")
        PAUSED.unlink()
        app.find("●   DuckDB")
        self.emit("ready", buttons=[control(app, n) for n in ("Run all", "Run options")],
                  paused=PAUSED.exists())
        self.document(app, DRAFT, "hydrated")
        self.close(app)
        app = self.launch()
        app.find("●   DuckDB")
        self.document(app, DRAFT, "restored")
        self.frame(app)
        self.query(app, DRAFT, ["before_ready"], [["275"]])
        self.close(app)

    def transfer(self, stages):
        a = self.launch(self.seed)
        a.find("●   DuckDB")
        self.document(a, FIRST, "original")
        b = self.launch()
        b.find("PondPilot is already open")
        self.emit("blocked", pid=b.process.pid, button=control(b, "Take over"), owner=digest(OWNER),
                  locked=locked(), request=TAKEOVER.exists())
        a.edit(NEXT)
        self.document(a, NEXT, "writer")
        self.frame(b)
        for index, (src, dst, sql) in enumerate([(a, b, NEXT), (b, a, LAST)][:stages]):
            if index:
                src.edit(sql)
                self.document(src, sql, "second-writer")
            dst.click("Take over")
            src.find("PondPilot is already open")
            dst.find("●   DuckDB")
            self.emit("handoff", source=src.process.pid, destination=dst.process.pid,
                      button=control(src, "Take over"))
            self.document(dst, sql, "received")
            self.frame(dst, f"transfer{index}.png")
        current, other = (b, a) if stages == 1 else (a, b)
        self.close(other, "Close this window")
        current.find("●   DuckDB")
        self.close(current)
        reader = self.launch()
        reader.find("●   DuckDB")
        self.document(reader, [NEXT, NEXT, LAST][stages], "reopened")
        self.close(reader)

    def stale(self):
        app = self.launch(self.seed)
        app.find("●   DuckDB")
        app.edit(NEXT, save=True)
        self.document(app, NEXT, "writer")
        app.find("Saved locally")
        old = OWNER.read_bytes()
        app.process.kill()
        self.killed(app)
        assert OWNER.read_bytes() == old
        app = self.launch()
        app.find("●   DuckDB")
        self.document(app, NEXT, "recovered")
        TAKEOVER.write_bytes(old)
        self.emit("request", target=digest(TAKEOVER))
        # The sender owns the request file. Leave it in place across two
        # one-second ownership checks, then withdraw it as that sender would.
        deadline = time.monotonic() + 2.1
        until("ownership checks", lambda: time.monotonic() >= deadline)
        app.edit(LAST)
        self.document(app, LAST, "retained")
        self.frame(app)
        assert TAKEOVER.read_bytes() == old
        TAKEOVER.unlink()
        self.close(app)

    def unavailable(self, future):
        app = self.launch(self.seed)
        self.query(app, "CREATE TABLE saved AS SELECT 41 AS n; SELECT * FROM saved", ["n"], [["41"]])
        self.close(app)
        BACKUP.write_bytes(STATE.read_bytes())
        STATE.write_bytes(b'{"version":999,"tabs":[]}' if future else b'{"tabs":[')
        paths = [STATE, BACKUP, DB]
        self.emit("damaged", files=[digest(p) for p in paths])
        app = self.launch()
        app.click("Get started")
        app.find("Saving disabled")
        warning = app.find(lambda name: name.startswith(
            "Newer workspace version" if future else "Cannot read workspace.json"
        )).get_name()
        self.emit("isolated", warning=warning, storage=control(app, "Saving disabled"))
        self.frame(app)
        app.focus()
        keys("ctrl+t")
        app.edit(DRAFT, save=True)
        keys("ctrl+q")
        app.find("Your changes could not be saved")
        self.emit("guard", discard=control(app, "Discard and close"), cancel=control(app, "Cancel"))
        self.close(app, "Discard and close")
        self.emit("preserved", files=[digest(p) for p in paths])
        STATE.write_bytes(BACKUP.read_bytes())
        app = self.launch()
        self.query(app, "SELECT * FROM saved", ["n"], [["41"]])
        self.close(app)

    def readonly(self):
        app = self.launch(self.seed)
        app.find("●   DuckDB")
        self.document(app, FIRST, "original")
        self.close(app)
        before = digest(STATE)
        FOLDER.chmod(0o500)
        try:
            app = self.launch()
            app.find("●   DuckDB")
            app.edit(DRAFT, save=True)
            app.find("Save failed")
            self.emit("failed", before=before, after=digest(STATE), status=control(app, "Save failed"))
            self.frame(app)
            app.focus()
            keys("ctrl+q")
            app.find("Your changes could not be saved")
            app.click("Cancel")
            app.text(DRAFT)
        finally:
            FOLDER.chmod(0o700)
        app.focus()
        keys("ctrl+s")
        app.find("Saved locally")
        self.document(app, DRAFT, "saved")
        self.close(app)
        app = self.launch()
        app.find("●   DuckDB")
        self.document(app, DRAFT, "reopened")
        self.close(app)

    def disk_full(self):
        volume = ROOT.parent / "full"
        assert volume.is_mount() and os.statvfs(volume).f_blocks * os.statvfs(volume).f_frsize <= 16 * 2**20
        home = volume / MODE
        home.mkdir(mode=0o700)
        # Keep the other tests' state directories on their original filesystem.
        # Only this launch and its second owner use the bounded ext4 image.
        FOLDER.parent.symlink_to(home, target_is_directory=True)
        app = self.launch(self.seed)
        self.query(app, "CREATE TABLE kept AS SELECT 1729 AS n; SELECT n FROM kept", ["n"], [["1729"]])
        app.find("Saved locally")
        before = digest(STATE)
        database = digest(DB)
        filler = home / "filler"
        try:
            with filler.open("xb", buffering=0) as f:
                for _ in range(2048):
                    f.write(bytes(8192))
                os.fsync(f.fileno())
        except OSError as exc:
            if exc.errno != errno.ENOSPC:
                raise
            space = os.statvfs(home)
            self.emit("full", pid=app.process.pid, error=exc.errno, before=before, db=database,
                      bytes=filler.stat().st_size, free=space.f_bavail * space.f_frsize)
        else:
            raise AssertionError("No ENOSPC on the bounded fixture")
        changed = "-- pending edit\n" * 2000 + "SELECT n + 1 AS after_retry FROM kept"
        try:
            app.edit(changed)
            app.find("Save failed")
            self.emit("failed", pid=app.process.pid, after=digest(STATE), db=digest(DB),
                      saved="Saved locally" in labels(app), status=control(app, "Save failed"))
            self.frame(app)
            keys("ctrl+q")
            app.find("Your changes could not be saved")
            self.emit("guard", pid=app.process.pid, cancel=control(app, "Cancel"),
                      discard=control(app, "Discard and close"), after=digest(STATE))
            app.click("Cancel")
            app.text(changed)
        finally:
            filler.unlink(missing_ok=True)
        app.focus()
        keys("ctrl+s")
        app.find("Saved locally")
        self.document(app, changed, "saved")
        self.close(app)
        app = self.launch()
        app.find("●   DuckDB")
        self.document(app, changed, "restored")
        self.query(app, changed, ["after_retry"], [["1730"]])
        self.close(app)

    def commit(self):
        app = self.launch(self.seed, boundary=FOLDER / "pondpilot.db.wal")
        self.query(app, "CREATE TABLE receipts AS SELECT i AS n FROM range(10) t(i); "
                   "SELECT sum(n) AS total FROM receipts", ["total"], [["45"]])
        batch = "INSERT INTO receipts SELECT i FROM range(10,1010) t(i); SELECT count(*) FROM receipts"
        app.edit(batch, save=True)
        self.document(app, batch, "staged")
        app.find("Saved locally")
        ARM.touch(exist_ok=False)
        keys("ctrl+Return")
        self.killed(app)
        self.emit("wal", bytes=(FOLDER / "pondpilot.db.wal").stat().st_size)
        app = self.launch()
        app.find("●   DuckDB")
        app.text(batch)
        self.query(app, "SELECT count(*) AS n, sum(n) AS total FROM receipts",
                   ["n", "total"], [["1010", "509545"]])
        self.frame(app)
        self.close(app)
        self.emit("settled", journal=(FOLDER / "pondpilot.db.wal").exists())

    def storage(self, app, ready=True):
        app.click("Settings")
        app.click("Saved Data")
        app.find("Persistent" if ready else "Unavailable")

    def checkpoint(self, app):
        self.storage(app)
        app.click("Checkpoint")
        note = app.find("Workspace database checkpointed").get_name()
        self.emit("checkpoint", pid=app.process.pid, note=note, bytes=DB.stat().st_size)
        app.focus()
        keys("Escape")
        app.find(EDITOR)

    def size(self, app, event):
        self.storage(app)
        app.click("Refresh size")
        name = app.find(lambda n: n.startswith("Database size   ")).get_name()
        self.emit(event, pid=app.process.pid, name=name, bytes=DB.stat().st_size,
                  state=app.find("Persistent").get_name(), owner=digest(OWNER))
        app.focus()
        keys("Escape")
        app.find(EDITOR)

    def fresh(self, live):
        assert not FOLDER.exists()
        app = self.launch(self.seed)
        app.find("●   DuckDB")
        self.size(app, "fresh")
        self.query(app, "CREATE TABLE inventory AS SELECT i AS n FROM range(1024) t(i); "
                   "SELECT count(*) AS items FROM inventory", ["items"], [["1024"]])
        self.checkpoint(app)
        self.size(app, "grown")
        self.close(app)
        saved = self.folder / "warehouse"
        if live:
            FOLDER.rename(saved)
            self.emit("other", db=digest(saved / DB.name), session=digest(saved / STATE.name))
            app = self.launch(self.seed)
            app.find("●   DuckDB")
            self.size(app, "isolated")
            self.query(app, "SELECT count(*) AS tables FROM duckdb_tables() "
                       "WHERE database_name='pondpilot'", ["tables"], [["0"]])
            self.close(app)
            self.emit("intact", db=digest(saved / DB.name), session=digest(saved / STATE.name))
            FOLDER.rename(self.folder / "independent")
            saved.rename(FOLDER)
        app = self.launch()
        app.find("●   DuckDB")
        self.size(app, "reopened")
        self.query(app, "SELECT count(*) AS items, sum(n) AS total FROM inventory", ["items", "total"], [["1024", "523776"]])
        self.query(app, "SELECT table_name FROM duckdb_tables() WHERE database_name='pondpilot' ORDER BY 1",
                   ["table_name"], [["inventory"]])
        self.frame(app)
        self.close(app)

    def empty(self):
        app = self.launch(self.seed)
        self.query(app, "CREATE TABLE keep AS SELECT 81 AS marker; SELECT * FROM keep", ["marker"], [["81"]])
        self.close(app)
        saved = self.folder / "existing"
        FOLDER.rename(saved)
        self.emit("existing", db=digest(saved / DB.name), session=digest(saved / STATE.name))
        for read_only in (False, True):
            FOLDER.mkdir(mode=0o700)
            DB.touch(mode=0o400 if read_only else 0o600)
            self.emit("zero", inode=DB.stat().st_ino, bytes=DB.stat().st_size, mode=DB.stat().st_mode & 0o777)
            app = self.launch(self.seed)
            if read_only:
                app.find("●   Unavailable")
                self.storage(app, False)
                self.emit("readonly", pid=app.process.pid, bytes=DB.stat().st_size, inode=DB.stat().st_ino,
                          repair="Recover last checkpoint" in labels(app), retry=control(app, "Retry opening"))
                DB.chmod(0o600)
                app.click("Retry opening")
                app.find("Persistent")
                app.focus()
                keys("Escape")
            self.query(app, "SELECT count(*) AS catalogs FROM duckdb_databases() "
                       "WHERE database_name='pondpilot'", ["catalogs"], [["1"]])
            self.close(app)
            originals = list(FOLDER.glob("empty-*/pondpilot.db"))
            self.emit("initialized", bytes=DB.stat().st_size, originals=[
                [p.stat().st_ino, p.stat().st_size] for p in originals])
            app = self.launch()
            self.query(app, "SELECT count(*) AS tables FROM duckdb_tables() "
                       "WHERE database_name='pondpilot'", ["tables"], [["0"]])
            self.close(app)
            FOLDER.rename(self.folder / ("on-retry" if read_only else "automatic"))
        self.emit("intact", db=digest(saved / DB.name), session=digest(saved / STATE.name))
        saved.rename(FOLDER)
        app = self.launch()
        self.query(app, "SELECT marker FROM keep", ["marker"], [["81"]])
        self.frame(app)
        self.close(app)

    def damaged_wal(self):
        app = self.launch(self.seed, boundary=WAL)
        self.query(app, "CREATE TABLE journal AS SELECT 10 AS marker; SELECT * FROM journal", ["marker"], [["10"]])
        self.checkpoint(app)
        batch = "INSERT INTO journal VALUES (21), (22); SELECT count(*) AS items FROM journal"
        app.edit(batch, save=True)
        self.document(app, batch, "staged")
        app.find("Saved locally")
        ARM.touch(exist_ok=False)
        keys("ctrl+Return")
        self.killed(app)
        saved = self.folder / "committed"
        FOLDER.rename(saved)
        self.emit("committed", db=digest(saved / DB.name), wal=digest(saved / WAL.name),
                  bytes=(saved / WAL.name).stat().st_size)
        for kind in ("valid", "denied", "damaged"):
            shutil.copytree(saved, FOLDER)
            if kind == "damaged":
                # Keep the real log header and entry lengths. Corrupt the
                # payload so DuckDB's own checksum verification rejects it.
                raw = WAL.read_bytes()
                assert len(raw) > 64
                WAL.write_bytes(raw[:50] + bytes([255]) * (len(raw) - 50))
            self.emit("input", kind=kind, db=digest(DB), wal=digest(WAL), bytes=WAL.stat().st_size)
            if kind == "denied":
                WAL.chmod(0)
            app = self.launch()
            if kind != "valid":
                app.find("●   Unavailable")
                self.storage(app, False)
                names = labels(app)
                self.emit("decision", pid=app.process.pid, retry=control(app, "Retry opening"),
                          repair="Recover last checkpoint" in names, mode=WAL.stat().st_mode & 0o777,
                          damage=any("Damaged write-ahead log" in n for n in names),
                          denied=any("permission denied" in n.lower() for n in names))
                if kind == "denied":
                    WAL.chmod(0o600)
                    self.emit("refused", db=digest(DB), wal=digest(WAL), backup=bool(list(FOLDER.glob("recovery-*"))))
                    app.click("Retry opening")
                else:
                    app.click("Recover last checkpoint")
                    warning = app.find(lambda n: "after the checkpoint may be missing" in n).get_name()
                    self.emit("warning", pid=app.process.pid, text=warning, cancel=control(app, "Cancel"),
                              accept=control(app, "Recover checkpoint"))
                    self.frame(app, "warning.png")
                    app.click("Cancel")
                    app.find("Recover last checkpoint")
                    self.emit("cancelled", db=digest(DB), wal=digest(WAL), backup=bool(list(FOLDER.glob("recovery-*"))))
                    app.click("Recover last checkpoint")
                    app.click("Recover checkpoint")
                    app.find(lambda n: "Original database and log saved in" in n)
                    [backup] = list(FOLDER.glob("recovery-*"))
                    self.emit("pair", pid=app.process.pid, db=digest(backup / DB.name),
                              wal=digest(backup / WAL.name), mode=backup.stat().st_mode & 0o777)
                app.find("Persistent")
                app.focus()
                keys("Escape")
            self.query(app, "SELECT marker FROM journal ORDER BY marker", ["marker"],
                       [["10"]] if kind == "damaged" else [["10"], ["21"], ["22"]])
            self.frame(app, "frame.png" if kind == "damaged" else kind + ".png")
            self.close(app)
            if kind != "damaged":
                FOLDER.rename(self.folder / kind)
        app = self.launch()
        self.query(app, "SELECT sum(marker) AS total FROM journal", ["total"], [["10"]])
        self.close(app)
        self.emit("preserved", db=digest(backup / DB.name), wal=digest(backup / WAL.name))

    def fixture(self, *, atomic=False, paste=False):
        csv = self.folder / "A.csv"
        csv.write_text("amount\n17\n")
        app = self.launch(csv, self.seed, boundary=STATE if atomic else None)
        app.find("●   DuckDB", lambda n: n.get_description() == "1 object")
        self.query(app, MARKER, ["n"], [["311"]])
        index = workspace()["active"] + 1
        if paste:
            with clipboard_text("id,name\n1,Alice\n2,Bob\n"):
                app.click("Add data source")
                app.click("Check clipboard")
                app.find("Data detected on your clipboard")
                app.click("Paste CSV")
                app.find("Import CSV from clipboard")
                app.edit("pasted_csv", "Table name")
                app.click("Import")
            pasted = persisted("clipboard table", lambda s: active(s)["info"]["name"] == "pasted_csv"
                               and active(s)["cache"]["rows"] == [["1", "Alice"], ["2", "Bob"]])
            self.emit("pasted", pid=app.process.pid, state=snapshot(), columns=active(pasted)["cache"]["headers"])
            app.focus()
            keys(f"ctrl+{index}")
            app.text(MARKER)
        if atomic:
            app.focus()
            press("ctrl+alt+c")
            app.find("Configure comparison")
            persisted("new comparison", lambda s: active(s)["info"]["kind"] == "comparison")
            keys(f"ctrl+{index}")
            app.text(MARKER)
            keys("ctrl+b")
            app.find("Expand sidebar")
        else:
            app.click("Settings")
            app.click("Light")
            app.focus()
            keys("Escape")
            app.text(MARKER)
        app.edit(ACK, save=True)
        app.find("Saved locally")
        before = persisted("acknowledged manual version", lambda s: active(s)["sql"] == ACK
                           and any(v["kind"] == "manual" and v["content"] == ACK
                                   for v in active(s)["info"]["versions"]))
        self.emit("acknowledged", pid=app.process.pid, state=saved_summary(before), file=digest(csv),
                  snapshot=digest(STATE), owner=digest(OWNER))
        return app, csv

    def atomic(self):
        app, csv = self.fixture(atomic=True)
        ARM.touch(exist_ok=False)
        keys("a")
        self.killed(app)
        staged, = FOLDER.glob(".workspace.json.blood-tmp-*")
        self.emit("interrupted", snapshot=digest(STATE), staged=saved_summary(json.loads(staged.read_bytes())))
        staged_db = FOLDER / "pondpilot.db.reset"
        for index, boundary in enumerate((staged_db, RESET, None)):
            app = self.launch(boundary=boundary)
            app.text(ACK)
            app.find("●   DuckDB")
            app.find("Expand sidebar")
            self.emit("restored", pid=app.process.pid, state=saved_summary(workspace()), file=digest(csv),
                      leftovers=[p.name for p in FOLDER.glob("*.reset")] + [p.name for p in FOLDER.glob(".*.blood-tmp-*")])
            if index == 1:
                # Prove rollback from the table itself, then leave the
                # acknowledged document active for the next restart.
                app.focus()
                keys("ctrl+t")
                app.text("")
                self.query(app, "SELECT n FROM receipts", ["n"], [["311"]])
                app.focus()
                keys("ctrl+w", "ctrl+1")
                app.text(ACK)
                persisted("returned to original script", lambda s: active(s)["sql"] == ACK)
            if not boundary:
                self.query(app, REMAINING, ["remaining"], [["0"]])
                self.frame(app)
                self.close(app)
                break
            self.storage(app)
            app.click("Clear Database")
            app.find("Clear the PondPilot database?")
            ARM.touch(exist_ok=False)
            app.click("Clear database")
            self.killed(app)
            self.emit("journal", phase=RESET.read_text(), staged=digest(staged_db), exists=DB.exists(), file=digest(csv))
        app = self.launch()
        app.find("●   DuckDB")
        self.query(app, REMAINING, ["remaining"], [["0"]])
        self.close(app)
        self.emit("settled", file=digest(csv), leftovers=[p.name for p in FOLDER.glob("*.reset")])

    def clear(self, all_data):
        other = self.folder / "independent"
        app = self.launch(self.seed)
        self.query(app, "CREATE TABLE other AS SELECT 57 AS n; SELECT * FROM other", ["n"], [["57"]])
        self.close(app)
        FOLDER.rename(other)
        self.emit("independent", db=digest(other / DB.name), session=digest(other / STATE.name))
        app, csv = self.fixture(paste=all_data)
        sentinel = FOLDER / "unrelated.db"
        sentinel.write_bytes(b"unrelated file")
        self.checkpoint(app)
        self.size(app, "before")
        self.storage(app)
        start, title, action = (("Clear all", "Clear all PondPilot data?", "Clear app data")
                                if all_data else ("Clear Database", "Clear the PondPilot database?", "Clear database"))
        for cancel in (True, False):
            app.click(start)
            app.find(title)
            self.emit("confirmation", pid=app.process.pid, title=title, owner=digest(OWNER), db=digest(DB),
                      state=saved_summary(workspace()), confirm=control(app, action), cancel=control(app, "Cancel"))
            if cancel:
                self.frame(app, "confirm.png")
                app.click("Cancel")
                app.find(start)
                self.emit("cancelled", pid=app.process.pid, owner=digest(OWNER), db=digest(DB),
                          state=saved_summary(workspace()), locked=locked())
        owner = digest(OWNER)
        app.click(action)
        until("new workspace owner", lambda: locked() and OWNER.is_file() and digest(OWNER) != owner)
        app.focus()
        app.root = until("reopened AT-SPI root", lambda: next(app.nodes(), None))
        for step in ("reset", "reopened"):
            if step == "reopened":
                app = self.launch()
            if all_data:
                app.find("Welcome to PondPilot")
                persisted("first-run state", lambda s: not s["onboarded"])
            else:
                app.text(ACK)
                app.find("●   DuckDB", lambda n: n.get_description() == "1 object")
            self.emit(step, pid=app.process.pid, owner=digest(OWNER), locked=locked(), state=saved_summary(workspace()),
                      file=digest(csv), sentinel=digest(sentinel), leftovers=[p.name for p in FOLDER.glob("*.reset")])
            if step == "reset":
                self.frame(app)
                self.close(app)
        if all_data:
            app.click("Get started")
            app.click("New query")
            app.text("")
        self.query(app, REMAINING, ["remaining"], [["0"]])
        if not all_data:
            self.query(app, 'SELECT amount FROM "A"', ["amount"], [["17"]])
        self.close(app)
        self.emit("intact", db=digest(other / DB.name), session=digest(other / STATE.name))

    def target(self):
        rates = ROOT / "rates.duckdb"
        original = digest(rates)
        opened = rates.stat()
        rates.chmod(0o400)
        watch = FileWatch(readonly=(rates.name,))
        app = self.launch(rates, self.seed)
        app.find("●   DuckDB", lambda n: n.get_description() == "1 object")
        self.query(app, "USE rates; SELECT current_database() AS selected", ["selected"], [["rates"]])
        self.emit("attachment", db=original, size=opened.st_size, modified=str(opened.st_mtime_ns),
                  mode=rates.stat().st_mode & 0o777)
        self.query(app, "CREATE TABLE pondpilot.main.marker AS SELECT 617 AS n; "
                   "SELECT current_database() AS selected, n FROM pondpilot.main.marker",
                   ["selected", "n"], [["rates", "617"]])
        self.emit("pending", pid=app.process.pid, bytes=WAL.stat().st_size,
                  database=DB.stat().st_size, defaults=active(workspace())["info"]["defaults"])
        until("automatic database checkpoint", lambda: not WAL.exists(), timeout=20)
        self.emit("auto", pid=app.process.pid, database=DB.stat().st_size,
                  defaults=active(workspace())["info"]["defaults"],
                  journal=(ROOT / "rates.duckdb.wal").exists())
        self.query(app, "SELECT current_database() AS selected, sum(multiplier) AS total FROM prices",
                   ["selected", "total"], [["rates", "60"]])
        self.frame(app)
        self.close(app)
        app = self.launch()
        app.find("●   DuckDB", lambda n: n.get_description() == "2 objects")
        self.query(app, "SELECT current_database() AS selected, n FROM pondpilot.main.marker",
                   ["selected", "n"], [["rates", "617"]])
        self.close(app)
        self.emit("unmodified", db=digest(rates), size=rates.stat().st_size,
                  modified=str(rates.stat().st_mtime_ns), journal=(ROOT / "rates.duckdb.wal").exists(),
                  writes=watch.finish())
        rates.chmod(0o600)

    def threads(self):
        affinity = sorted(os.sched_getaffinity(0))
        assert len(affinity) >= 2
        for count in (2, 1):
            try:
                os.sched_setaffinity(0, affinity[:count])
                app = self.launch(self.seed)
            finally:
                os.sched_setaffinity(0, affinity)
            self.emit("cores", pid=app.process.pid, count=len(os.sched_getaffinity(app.process.pid)))
            self.query(app, "SELECT current_setting('threads') AS threads, count(*) AS items FROM range(1000000)",
                       ["threads", "items"], [[str(count), "1000000"]])
            # Statically registered readers such as read_xlsx are absent from
            # duckdb_extensions(). Check the callable functions in this session.
            self.query(app, "SELECT DISTINCT function_name FROM duckdb_functions() WHERE "
                       "function_name IN ('read_json','read_parquet','read_stat','read_xlsx') ORDER BY 1",
                       ["function_name"], [["read_json"], ["read_parquet"], ["read_stat"], ["read_xlsx"]])
            self.frame(app, "parallel.png" if count == 2 else "frame.png")
            self.close(app)
            FOLDER.rename(self.folder / f"cores-{count}")
        FOLDER.mkdir(mode=0o700)
        DB.touch(mode=0o400)
        app = self.launch(self.seed, boundary=DB)
        app.find("●   Unavailable")
        self.storage(app, False)
        self.emit("retry", pid=app.process.pid, owner=digest(OWNER), bytes=DB.stat().st_size,
                  button=control(app, "Retry opening"))
        DB.chmod(0o600)
        PAUSE.touch(exist_ok=False)
        app.click("Retry opening")
        until("retry during initialization", PAUSED.is_file)
        app.find("Opening…")
        self.emit("initializing", pid=app.process.pid, paused=PAUSED.is_file(), locked=locked(),
                  owner=digest(OWNER), copies=len(list(FOLDER.glob("empty-*"))))
        app.focus()
        keys("Escape")
        app.edit(DRAFT)
        keys("ctrl+q")
        # Closing persists pending editor history before waiting on the
        # worker. Window teardown only completes after that wait.
        draft = persisted("close snapshot while retry is pending", lambda s: active(s)["sql"] == DRAFT and
                          any(v["kind"] == "auto" and v["content"] == DRAFT for v in active(s)["info"]["versions"]))
        self.emit("closing", pid=app.process.pid, paused=PAUSED.is_file(), locked=locked(),
                  live=app.process.poll() is None, owner=digest(OWNER), state=saved_summary(draft))
        PAUSED.unlink()
        app.closed()
        until("renderer stopped", lambda: window_gone(app.process.pid))
        self.emit("exit", pid=app.process.pid, code=app.process.returncode, locked=locked())
        self.emit("drained", copies=len(list(FOLDER.glob("empty-*"))), bytes=DB.stat().st_size)

    def view_names(self):
        sales = self.folder / "sales.csv"
        sales.write_text("v\n41\n")
        events = self.folder / "events.duckdb"
        shutil.copyfile(ROOT / "rates.duckdb", events)
        old = '"memory"."main"."a""b"'
        target = '"pondpilot"."main"."a""b"'
        other = '"memory"."main"."orders"'
        db = '"memory"."main"."events"'
        view = dict(scope=old, objects=[old, other, db], positions=[dict(table=old, x=24.0, y=46.0)],
                    selected=dict(table=old, target=other))
        comparison = dict(left=old, right=old, query_b=True, data_b=old, common_filter=old)
        sql = "SELECT * FROM " + old
        FOLDER.mkdir(mode=0o700, parents=True)
        session = dict(version=1, onboarded=True, tabs=[
            dict(path=str(sales), sql="", info=dict(id=1, kind="file", name='a"b', object=old)),
            dict(path="", sql=sql, info=dict(id=2, name="Original")),
            dict(path="", sql="", info=dict(id=3, name="Schema", kind="schema", schema_view=view)),
        ], closed=[dict(path="", sql="", info=dict(id=4, name="Comparison", kind="comparison", comparison=comparison))],
            active=1, table_access={old: 50, target: 80}, sources=[
                dict(path=str(sales), alias='a"b'), dict(path=str(events), alias="events")])
        STATE.write_text(json.dumps(session))

        def capture(event):
            data = workspace()
            tabs = data["tabs"]
            self.emit(event, version=data["version"], catalog=data.get("managed_catalog", ""),
                      access=data["table_access"], diagram=tabs[2]["info"]["schema_view"],
                      object=tabs[0]["info"]["object"], sql=tabs[1]["sql"], script=tabs[1]["info"],
                      comparison=data["closed"][0]["info"]["comparison"], ids=[t["info"]["id"] for t in tabs],
                      sources=[digest(sales), digest(events)])

        capture("legacy")
        for index in range(2):
            app = self.launch()
            app.find("●   DuckDB", lambda n: n.get_description() == "2 objects")
            app.text(sql)
            app.focus()
            keys("ctrl+s")
            persisted("migrated managed names", lambda s: s.get("managed_catalog") == "pondpilot")
            capture("converted")
            if not index:
                keys("ctrl+1")
                persisted("file preview", lambda s: active(s)["cache"]["rows"] == [["41"]])
                self.emit("preview", pid=app.process.pid, state=snapshot())
                self.frame(app)
                keys("ctrl+2")
                app.text(sql)
            self.close(app)

    def migration(self, interrupt):
        FOLDER.mkdir(mode=0o700, parents=True)
        sources = [self.folder / "west.csv", self.folder / "east.csv"]
        scripts = ["SELECT sum(n) AS west FROM data", "SELECT sum(n) AS east FROM data"]
        for source, body in zip(sources, ["n\n7\n9\n", "n\n11\n12\n13\n"], strict=True):
            source.write_text(body)
        original = dict(tabs=[dict(path=str(p), sql=q) for p, q in zip(sources, scripts, strict=True)],
                        active=1, light=True)
        STATE.write_text(json.dumps(original))
        self.emit("prototype", before=digest(STATE), sources=[digest(p) for p in sources])
        if interrupt:
            PAUSE.touch(exist_ok=False)
            app = self.launch(boundary=BACKUP)
            app.process.kill()
            self.killed(app)
            PAUSED.unlink()
            self.emit("interrupted", current=digest(STATE), backup=digest(BACKUP))
        app = self.launch()
        app.find("●   DuckDB", lambda n: n.get_description() == "2 objects")
        app.text(scripts[1])
        saved = persisted("migrated sources", lambda s: s.get("version") == 1 and len(s["sources"]) == 2)
        self.emit("migrated", state=snapshot(), backup=digest(BACKUP), light=saved["light"])
        edited = scripts[1] + " WHERE n >= 12"
        app.edit(edited, save=True)
        self.document(app, edited, "edited")
        self.close(app)
        app = self.launch()
        app.find("●   DuckDB", lambda n: n.get_description() == "2 objects")
        self.document(app, edited, "reopened")
        self.query(app, edited, ["east"], [["25"]])
        app.focus()
        keys("ctrl+Page_Up")
        app.text(scripts[0])
        self.query(app, scripts[0], ["west"], [["16"]])
        self.frame(app)
        self.close(app)
        self.emit("unchanged", backup=digest(BACKUP), sources=[digest(p) for p in sources])

    def run(self, mode):
        actions = {
            "iphone": lambda: self.small_window((369, 800)),
            "ipad": lambda: self.small_window((559, 800)),
            "pixel": lambda: self.small_window((362, 800)),
            "resize": lambda: self.small_window((400, 600)),
            "unsupported": self.unsupported,
            "startup": self.startup,
            "blocked": lambda: self.transfer(0),
            "takeover": lambda: self.transfer(1),
            "return": lambda: self.transfer(2),
            "stale": self.stale,
            "corrupt": lambda: self.unavailable(False),
            "future": lambda: self.unavailable(True),
            "readonly": self.readonly,
            "full": self.disk_full,
            "commit": self.commit,
            "fresh": lambda: self.fresh(False),
            "live": lambda: self.fresh(True),
            "empty": self.empty,
            "wal": self.damaged_wal,
            "atomic": self.atomic,
            "clear-db": lambda: self.clear(False),
            "clear-app": lambda: self.clear(True),
            "target": self.target,
            "view": self.view_names,
            "threads": self.threads,
            "migrate": lambda: self.migration(False),
            "interrupt": lambda: self.migration(True),
        }
        try:
            actions[mode]()
            assert not any(app.process.poll() is None for app in self.apps)
            self.emit("finish", owner=OWNER.exists(), locked=locked(), request=TAKEOVER.exists(),
                      input=self.seed.read_text())
        except (AssertionError, GLib.Error, OSError, ValueError, subprocess.SubprocessError) as exc:
            print("  failed", mode, repr(exc), flush=True)
            traceback.print_exc()
            diagnostics()
            name = "error.png" if (self.path / "frame.png").exists() else "frame.png"
            self.emit("failure", reason=str(exc) or type(exc).__name__, name=name,
                      sha256=screenshot(self.path / name))
        finally:
            kill_apps()
            for marker in (PAUSE, PAUSED, ARM):
                marker.unlink(missing_ok=True)
            if FOLDER.parent.exists():
                FOLDER.parent.rename(self.folder / "state")


def main():
    assert __debug__ and Path(os.environ["XDG_STATE_HOME"]) == FOLDER.parent
    assert Path.home() == ROOT.parent / "Offline User's 100%" and ROOT.name == MODE + "-workspace"
    assert os.environ["AT_SPI_BUS_ADDRESS"] == "unix:path=/runtime/a11y.sock"
    assert not FOLDER.exists() and "LD_LIBRARY_PATH" not in os.environ
    headers = json.loads(REQUEST.read_bytes())[MODE]
    plan = json.loads(Path("../workspace.json").read_bytes())
    assert list(headers) == list(plan) and plan
    Atspi.init()
    Atspi.set_timeout(1200, 2000)
    SqlApp.bus = Gio.DBusConnection.new_for_address_sync(
        os.environ["AT_SPI_BUS_ADDRESS"],
        Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT | Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION,
        None, None,
    )
    try:
        for case, mode in plan.items():
            assert headers[case]["id"] == case and Path(case).name == case
            print("  observing", case, mode, flush=True)
            Trial(headers[case]).run(mode)
    finally:
        kill_apps()
        SqlApp.bus.close_sync(None)
        Atspi.exit()


if __name__ == "__main__":
    main()
