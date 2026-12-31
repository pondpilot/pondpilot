"""Qualify the installed desktop client on private displays with a loopback-only network."""

import csv
from hashlib import sha256
from html import unescape
import http.server
from io import BytesIO
from itertools import groupby
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import threading
import time
from zipfile import ZipFile, ZIP_DEFLATED

from PIL import Image

from installed_evidence import capture, capture_comparison, emit, observe
from remote import Server
from workspace import (
    App, Atspi, FOLDER, OWNER, STATE, X11, active, diagnostics, keys, kill_apps, locked,
    persisted, run, saved_tab, until, version, walk, workspace,
)


ROOT = Path.cwd()
App, keys = observe(App, keys)
JOIN = (
    "SELECT b.region, b.units * p.multiplier + f.amount AS total "
    "FROM pondpilot.main.baseline b JOIN rates.main.prices p USING (id) "
    "JOIN service.main.fees f USING (id) ORDER BY b.id"
)
ROWS = [["East", "21"], ["West", "62"], ["South", "123"]]
UPDATED = [["East", "31"], ["West", "72"], ["South", "133"]]
COMPARISON_ROWS = [
    ["Modified", "1", "East", "East", "Unchanged", "2", "4", "Modified"],
    ["Unchanged", "2", "West", "West", "Unchanged", "3", "3", "Unchanged"],
    ["Removed", "3", "South", None, "Removed", "4", None, "Removed"],
    ["Added", "4", None, "North", "Added", None, "5", "Added"],
]
UNCHANGED = "Unchanged (1)   25.0%"
UNRELATED = "CREATE TABLE never_run AS SELECT 666"
PENDING = "INSERT INTO audit VALUES(555)"
TOKEN = "localfixture"


def installed_processes():
    # gio launch returns before the application starts. Resolve the actual
    # executable in the private PID namespace, including any duplicate window.
    binary = (Path.home() / ".local/bin/pondpilot").resolve()
    pids = set()
    for exe in Path("/proc").glob("[0-9]*/exe"):
        try:
            if exe.readlink() == binary:
                pids.add(int(exe.parent.name))
        except FileNotFoundError:
            pass
    return pids


def editor_owner(sql):
    desktop = Atspi.get_desktop(0)
    for index in range(desktop.get_child_count()):
        app = desktop.get_child_at_index(index)
        if app is not None:
            for node in walk(app):
                if node.get_name() == "SQL editor" and Atspi.Text.get_text(node, 0, -1) == sql:
                    return app.get_process_id()


def simultaneous_open():
    """An owner busy starting a window must still accept a second cold open."""
    cpus = os.sched_getaffinity(0)
    scripts = {"First query.sql": "CREATE TABLE must_not_run AS SELECT 1",
               "第二.sql": "CREATE TABLE also_must_not_run AS SELECT 2"}
    for name, sql in scripts.items():
        (ROOT / name).write_text(sql)
    try:
        os.sched_setaffinity(0, {min(cpus)})
        launches = [App(f"cold-{i}", ROOT / name, env=dict(os.environ, BLOOD_THREADS="1"))
                    for i, name in enumerate(scripts)]
    finally:
        os.sched_setaffinity(0, cpus)
    until("the forwarding process to exit", lambda: any(a.process.poll() is not None for a in launches))
    owner, = [a for a in launches if a.process.poll() is None]
    sender, = [a for a in launches if a is not owner]
    sender.closed()
    state = persisted("both simultaneous opens", lambda s:
                      sorted(t["sql"] for t in s["tabs"]) == sorted(scripts.values()))
    assert len({t["info"]["id"] for t in state["tabs"]}) == 2
    assert installed_processes() == {owner.process.pid} and locked()
    assert not (FOLDER / "workspace.open").exists()
    owner.text(active(state)["sql"])
    owner.query("SELECT count(*) AS n, current_setting('threads') AS threads, (SELECT count(*) FROM duckdb_tables() "
                "WHERE ends_with(table_name,'must_not_run')) AS executed FROM range(1000000)",
                ["n", "threads", "executed"], [["1000000", "1", "0"]])
    owner.quit()
    assert not installed_processes() and not locked() and not OWNER.exists()
    assert all((ROOT / name).read_text() == sql for name, sql in scripts.items())
    print("  simultaneous cold launch, single-CPU query, autosave and clean exit passed")


def open_with(observe_open=None):
    entry = Path(os.environ["XDG_DATA_HOME"]) / "applications/pondpilot.desktop"
    folder = ROOT / "Ventas de otoño 東京 50%"
    folder.mkdir()
    originals, scripts, sources = {}, [], []
    owner = pid = None
    for stage, fixture, alias, rows, sql in [
        ("cold", "rates", "amounts", "1,2\n2,4\n", "CREATE TABLE unexpected_cold AS SELECT 1"),
        ("warm", "service0", "fees", "1,5\n2,7\n",
         "SELECT sum(c.units*p.multiplier + w.units*f.amount) AS combined, "
         "(SELECT count(*) FROM duckdb_tables() WHERE starts_with(table_name,'unexpected_')) AS unwanted "
         "FROM pondpilot.main.cold c JOIN amounts.main.prices p USING (id) "
         "JOIN pondpilot.main.warm w USING (id) JOIN fees.main.fees f USING (id)"),
    ]:
        data = folder / f"{stage}.csv"
        database = folder / f"{alias}.duckdb"
        archive = folder / f"Queries {stage}.zip"
        script = folder / f"Résumé {stage}.sql"
        data.write_text("id,units\n" + rows)
        database.write_bytes((ROOT / f"{fixture}.duckdb").read_bytes())
        member = f"CREATE TABLE unexpected_zip_{stage} AS SELECT 2"
        with ZipFile(archive, "w", compression=ZIP_DEFLATED) as out:
            out.writestr(f"Archive {stage}.sql", member)
        script.write_text(sql)
        paths = (data, database, archive, script)
        originals.update({p: p.read_bytes() for p in paths})
        scripts.extend([member, sql])
        sources.extend([str(data), str(database)])
        with Path(f"{stage}.log").open("wb") as log:
            subprocess.run(["gio", "launch", entry, *paths], check=True, timeout=5, stdout=log, stderr=log)
        shown = until(f"{stage} launch editor text", lambda: editor_owner(sql))
        state = persisted(f"{stage} launch documents", lambda s:
                          active(s)["sql"] == sql and len(s["sources"]) == len(sources))
        if stage == "cold":
            owner, pid = OWNER.read_bytes(), shown
        assert OWNER.read_bytes() == owner and shown == pid and locked()
        until("one installed process", lambda: installed_processes() == {pid})
        assert [s["path"] for s in state["sources"]] == sources
        tabs = [t for t in state["tabs"] if t["info"]["kind"] == "script"]
        assert [t["sql"] for t in tabs] == scripts
        assert all(t["info"]["versions"] == [] and not t["cache"]["headers"] for t in tabs)
        if observe_open:
            observe_open(stage, pid, paths, tabs)
    if X11:
        window, = run("xdotool", "search", "--onlyvisible", "--name", "^PondPilot$").splitlines()
        run("xdotool", "windowfocus", window)
    else:
        run("swaymsg", "-q", f"[pid={pid}] focus")
    keys("ctrl+Return")
    result = active(persisted("manual multi-open join", lambda s: active(s)["cache"]["rows"] == [["119", "0"]]))
    assert version(result, "run", sql) and result["cache"]["headers"] == ["combined", "unwanted"]
    keys("ctrl+q")
    until("desktop launcher exit", lambda: not installed_processes())
    check_inputs(originals)
    print("  verified GIO cold and warm CSV, database, ZIP and SQL opens in one owner and a manual four-source join")


def type_text(value):
    if X11:
        run("xdotool", "type", "--clearmodifiers", "--delay", "8", value)
    else:
        run("wtype", "-d", "8", value)


def clipboard(mime):
    if X11:
        return run("xclip", "-selection", "clipboard", "-out", "-target", mime)
    return run("wl-paste", "--type", mime, "--no-newline")


def connect(app, server, reconnect=False):
    url = f"http://127.0.0.1:{server.server_port}/private.duckdb"
    app.edit(f"ATTACH '{url}' AS service (READ_ONLY)")
    keys("ctrl+Return")
    if reconnect:
        app.find("This alias is saved. Review the saved connection before continuing.")
        app.find("Reconnect", lambda n: not n.get_state_set().contains(Atspi.StateType.ENABLED))
    else:
        app.find("Review the connection settings. No SQL has run.")
        assert not server.seen
        app.click("Test connection")
        app.find("Access denied. Check your credentials and permissions.")
        assert ("/private.duckdb", "") in server.seen and not workspace()["remotes"]
        server.seen.clear()
        app.click("Bearer")
    assert not server.seen
    app.text("Empty", "Bearer token")
    assert app.find("Bearer token").grab_focus()
    app.find("Bearer token", lambda n: n.get_state_set().contains(Atspi.StateType.FOCUSED))
    type_text(TOKEN)
    app.text("Hidden", "Bearer token")
    assert all(TOKEN not in (n.get_name() or "") for n in app.nodes())
    app.click("Test connection")
    app.find("Connection test passed.")
    # DuckDB also probes the adjacent write-ahead log before a read-only attach.
    read = {("/private.duckdb", "Bearer")}
    allowed = read | {("/private.duckdb.wal", "Bearer")}
    assert read <= server.seen <= allowed, server.seen
    server.seen.clear()
    app.click("Reconnect" if reconnect else "Connect")
    app.find("Disconnect")
    assert read <= server.seen <= allowed, server.seen
    app.click("Close")
    saved = persisted("remote settings", lambda s: s["remotes"])
    source, = saved["remotes"]
    assert (source["alias"], source["url"], source["auth"]) == ("service", url, "bearer")
    assert TOKEN.encode() not in STATE.read_bytes()
    emit("connected", reconnect=reconnect, requests=sorted(server.seen),
         source=server.files["/private.duckdb"].name)


def check_inputs(originals):
    for path, data in originals.items():
        assert path.read_bytes() == data, path
    assert not list(ROOT.glob("*.wal"))
    assert not locked() and not OWNER.exists()
    for folder in (ROOT, Path.home() / ".duckdb"):
        for path in folder.rglob("*"):
            if path.is_file():
                assert TOKEN.encode() not in path.read_bytes(), path
    assert not (Path.home() / ".duckdb/stored_secrets").exists()


def copy_sql(app):
    assert app.find("SQL editor").grab_focus()
    app.find("SQL editor", lambda n: n.get_state_set().contains(Atspi.StateType.FOCUSED))
    keys("ctrl+a", "F1")
    app.find("Search editor commands", lambda n: n.get_state_set().contains(Atspi.StateType.FOCUSED))
    type_text("syntax highlighting")
    app.click(lambda n: n.strip() == "Copy with syntax highlighting")
    plain = "UTF8_STRING" if X11 else "text/plain;charset=utf-8"
    targets = ("xclip", "-selection", "clipboard", "-out", "-target", "TARGETS") if X11 else ("wl-paste", "--list-types")
    until("both clipboard formats", lambda: {plain.encode(), b"text/html"} <=
          set(run(*targets, check=False).splitlines()))
    fragment = clipboard("text/html").decode()
    assert fragment.startswith("<pre ") and "<span style=" in fragment
    assert unescape(re.sub("<[^>]*>", "", fragment)) == JOIN
    assert clipboard(plain) == JOIN.encode()


def chart(app):
    app.click("Chart")
    app.find(lambda name: name.startswith("Bar chart, 3 points"))
    app.click("Copy PNG")
    app.find("PNG copied")
    png = clipboard("image/png")
    with Image.open(BytesIO(png), formats=["PNG"]) as raster:
        assert raster.width > 500 and raster.height > 200
        image = raster.convert("RGB")
    # Recover all three bar heights from the rendered chart. Allow a couple
    # pixels for antialiasing at each end of a bar.
    pixel = image.load()
    blue = (0x49, 0x57, 0xC1)
    heights = (sum(pixel[x, y] == blue for y in range(image.height)) for x in range(0, image.width, 4))
    bars = [max(g) for present, g in groupby(heights, bool) if present]
    assert len(bars) == 3 and all(abs(h - bars[-1] * int(row[1]) / 123) < 3
                                  for h, row in zip(bars, ROWS)), bars
    emit("chart", heights=bars, png=png)
    app.click("‹ Table")
    print("  decoded the copied chart and checked bar heights against all three query totals")


def choose_csv(app, output):
    app.click("Export…")
    app.click("Advanced…")
    app.find("Export results")
    field = app.find("Destination", lambda n: n.get_state_set().contains(Atspi.StateType.EDITABLE))
    assert field.grab_focus()
    app.find("Destination", lambda n: n.get_state_set().contains(Atspi.StateType.FOCUSED))
    keys("ctrl+a")
    type_text(str(output))
    app.find("Destination", lambda n: n.get_text_iface() and Atspi.Text.get_text(n, 0, -1) == str(output))
    app.click("Export")


def export_csv(app, filename, expected):
    output = ROOT / filename
    choose_csv(app, output)
    until("export to disk", output.is_file)
    rows = [["region", "total"], *expected]
    assert output.read_bytes() == "\n".join(",".join(row) for row in rows).encode()
    with output.open(encoding="utf-8", newline="") as saved:
        assert list(csv.reader(saved)) == rows
    # The worker commits the file before the UI polls completion. Shortcuts
    # are still routed to the export dialog until the grid is visible again.
    app.find(lambda name: name.startswith("Result grid. 3 rows. 2 columns."))
    capture(output)
    return output


def partial_export(journal):
    # The writer can finish before a full AT-SPI tree walk. Poll the actual
    # staged file at short intervals so both interruption paths start after
    # data reached disk, with time left to deliver a real signal or keystroke.
    deadline = time.monotonic() + 12
    while time.monotonic() < deadline:
        if journal.is_file():
            stage = Path(json.loads(journal.read_bytes())["stage"])
            assert stage.parent == ROOT and stage.name.startswith(".pondpilot-export-")
            partial = stage / "result"
            if partial.is_file() and partial.stat().st_size >= 65536:
                return partial
        time.sleep(0.001)
    raise AssertionError("No in-flight export with at least 65536 staged bytes")


def interrupted_export(crash):
    from installed_overwrite import Overwrite

    # Independent workspaces under the same private desktop profile.
    # The crash run also preserves the workspace used for the overwrite run.
    other = "interruption" if crash else "open-with"
    sibling = ROOT.parent / f"{os.environ['XDG_SESSION_TYPE']}-{other}/state/pondpilot"
    output = ROOT / "previous.csv"
    output.write_bytes(b"original contents\n")
    count, factor, first, second = (1_700_019, 5, 13, 19) if crash else (2_000_003, 3, 7, 11)
    expected = [["2", str(first + second)]]
    script = ROOT / ("Crash.sql" if crash else "Export.sql")
    script.write_text(f"CREATE TABLE audit(n INTEGER); INSERT INTO audit VALUES ({first}); SELECT n FROM audit")
    originals = {p: p.read_bytes() for p in (script, sibling / "workspace.json", sibling / "pondpilot.db")}
    select = f"SELECT i, i * {factor} AS amount FROM range({count}) t(i)"
    batch = f"INSERT INTO audit VALUES ({second}); " + select
    journal = FOLDER / "workspace.export"
    trace = Overwrite(output, journal, originals, crash)
    app = App("interrupt", script)
    app.text(script.read_text())
    trace.launch(app, script)
    app.focus()
    keys("ctrl+Return")
    persisted("initial commit", lambda s: active(s)["cache"]["rows"] == [[str(first)]])
    trace.emit("run", keys=["ctrl+Return"], sql=script.read_text(), rows=active(workspace())["cache"]["rows"])
    app.edit(batch, save=True)
    persisted("manual version", lambda s: version(active(s), "manual", batch))
    keys("ctrl+Return")
    before = active(persisted("large query", lambda s: active(s)["cache"]["total"] == count))
    assert before["cache"]["rows"][0] == ["0", "0"]
    trace.snapshot("query", versions=before["info"]["versions"], keys=["ctrl+s", "ctrl+Return"],
                   sql=before["sql"], rows=before["cache"]["total"])
    choose_csv(app, output)
    app.find("Replace file?")
    trace.snapshot("prompt", frame="frame.png", target=output.name, click="Export")
    app.click("Go back")
    assert output.read_bytes() == b"original contents\n" and not journal.exists()
    trace.snapshot("decline", click="Go back")
    app.click("Export")
    app.find("Replace file?")
    trace.emit("retry", click="Export")
    # A same-size replacement after the user opened the confirmation must
    # invalidate it, even when the destination name is unchanged.
    update = ROOT / "new.csv"
    update.write_bytes(b"modified contents\n")
    update.replace(output)
    app.click("Replace file")
    warning = app.find("The destination changed. Confirm replacement of the new file.")
    assert output.read_bytes() == b"modified contents\n" and not journal.exists()
    trace.snapshot("changed", click="Replace file", message=warning.get_name(), frame="changed.png")
    app.click("Replace file")
    trace.emit("confirm", click="Replace file")
    partial = partial_export(journal)
    stage = partial.parent
    app.process.send_signal(signal.SIGSTOP)
    assert os.WIFSTOPPED(os.waitpid(app.process.pid, os.WUNTRACED)[1])
    written = partial.stat().st_size
    assert 65536 <= written < count * 10 and output.read_bytes() == b"modified contents\n"
    assert journal.read_bytes() == (stage / ".owner").read_bytes()
    trace.snapshot("stopped", partial=written, signal="SIGSTOP", receipt=sha256(journal.read_bytes()).hexdigest(),
                   owner=sha256((stage / ".owner").read_bytes()).hexdigest())
    app.process.kill()
    assert app.process.wait(timeout=5) == -signal.SIGKILL and not locked() and not installed_processes()
    assert partial.stat().st_size == written
    trace.closed(app)

    app = App("recover-export")
    notice = app.find(lambda name: name.startswith("An export was interrupted."))
    trace.launch(app)
    app.text(batch)
    app.find("Saved preview")
    assert not journal.exists() and not stage.exists() and output.read_bytes() == b"modified contents\n"
    assert active(workspace())["info"]["versions"] == before["info"]["versions"]
    trace.snapshot("recovered", versions=active(workspace())["info"]["versions"],
                   message=notice.get_name(), frame="recovery.png")
    app.click("Create new query")
    check = "SELECT count(*) AS n, sum(n) AS total FROM audit"
    audit = app.query(check, ["n", "total"], expected)
    trace.emit("audit", sql=check, rows=audit["cache"]["rows"])
    app.edit(select)
    keys("ctrl+Return")
    persisted("large retry", lambda s: active(s)["cache"]["total"] == count)
    trace.emit("rerun", sql=select, keys=["ctrl+Return"], rows=active(workspace())["cache"]["total"])
    choose_csv(app, output)
    app.focus()
    app.click("Replace file")
    trace.emit("confirm", target=output.name, click="Replace file")
    retry = partial_export(journal)
    retry_bytes = retry.stat().st_size
    assert 65536 <= retry_bytes < count * 10 and retry.parent != stage
    keys("Escape")
    notice = app.find("Export cancelled")
    assert output.read_bytes() == b"modified contents\n" and not journal.exists() and not retry.parent.exists()
    trace.snapshot("cancelled", keys=["Escape"], partial=retry_bytes, message=notice.get_name(), frame="cancelled.png")
    choose_csv(app, output)
    app.click("Replace file")
    trace.emit("confirm", target=output.name, click="Replace file")
    until("atomic replacement", lambda: output.stat().st_size > count * 10 and not journal.exists(), timeout=45)
    assert not list(ROOT.glob(".pondpilot-export-*"))
    trace.snapshot("complete")
    app.quit()
    trace.closed(app)
    with output.open(encoding="utf-8", newline="") as saved:
        reader = csv.reader(saved)
        assert next(reader) == ["i", "amount"]
        for index in range(count):
            assert next(reader) == [str(index), str(index * factor)], index
        assert next(reader, None) is None
    originals[output] = output.read_bytes()
    trace.parsed(originals[output], index + 1)
    app = App("second-recovery")
    app.text(select)
    trace.launch(app)
    app.find("Saved preview")
    assert not any((n.get_name() or "").startswith("An export was interrupted.") for n in app.nodes())
    history = next(t for t in workspace()["tabs"] if t["sql"] == batch)["info"]["versions"]
    assert history == before["info"]["versions"]
    trace.snapshot("reopened", versions=history, frame="reopened.png")
    audit = app.query(check, ["n", "total"], expected)
    trace.emit("audit", sql=check, rows=audit["cache"]["rows"])
    if crash:
        # Leave an acknowledged edit unexecuted. A second reopen must restore
        # it without replaying the write or losing the preceding run version.
        pending = "INSERT INTO audit VALUES (999)"
        app.edit(pending, save=True)
        saved = active(persisted("saved pending mutation", lambda s: version(active(s), "manual", pending)))
        assert not version(saved, "run", pending)
        trace.snapshot("saved", versions=saved["info"]["versions"], sql=saved["sql"], keys=["ctrl+s"])
    app.quit()
    check_inputs(originals)
    trace.closed(app)
    if crash:
        app = App("third-recovery")
        app.text(pending)
        trace.launch(app)
        assert not any((n.get_name() or "").startswith("An export was interrupted.") for n in app.nodes())
        recovered = active(workspace())
        assert recovered["info"]["versions"] == saved["info"]["versions"] and recovered["sql"] == pending
        assert next(t for t in workspace()["tabs"] if t["sql"] == batch)["info"]["versions"] == history
        trace.snapshot("restored", versions=recovered["info"]["versions"], sql=recovered["sql"],
                       frame="unexecuted.png")
        app.click("Create new query")
        audit = app.query(check, ["n", "total"], expected)
        trace.emit("audit", sql=check, rows=audit["cache"]["rows"])
        app.quit()
        check_inputs(originals)
        trace.closed(app)
        assert not installed_processes() and not journal.exists() and not list(ROOT.glob(".pondpilot-export-*"))
    print(f"  interrupted after {written} bytes, preserved the previous file, cancelled a retry and verified {count} rows")


def comparison_result(app, stage, *, unchanged, previous=None):
    # Filtering a live comparison changes the displayed rows without running
    # the join again. Only an explicit confirmed refresh advances the run time.
    rows = [r for r in COMPARISON_ROWS if unchanged or r[0] != "Unchanged"]
    live = stage != "snapshot"

    def ready(saved):
        tab = active(saved)
        if tab["info"]["kind"] != "comparison" or tab["cache"]["total"] != len(rows):
            return False
        summary = tab["info"]["comparison"]["summary"]
        return summary["available"] and (stage != "refreshed" or
                                         summary["at"] != previous["info"]["comparison"]["summary"]["at"])

    tab = active(persisted(stage + " comparison", ready))
    config = tab["info"]["comparison"]
    summary = config["summary"]
    if previous:
        assert tab["info"]["id"] == previous["info"]["id"]
        prior = previous["info"]["comparison"]
        if stage == "snapshot":
            assert config == prior and tab["cache"]["rows"] == previous["cache"]["rows"]
        elif stage == "refreshed":
            assert summary["display"] == prior["summary"]["display"]
            assert summary["at"] > prior["summary"]["at"]
        else:
            assert summary["at"] == prior["summary"]["at"]
    assert config["keys"] == ["id"] and config["algorithm"] == summary["algorithm"] == "join"
    assert not config["differences"] and not summary["partial"] and summary["at"]
    names = ("Added", "Removed", "Modified", "Unchanged")
    counts = [summary[name.lower()] for name in names]
    assert counts == [1, 1, 1, 1] and summary["changes"] == [0, 1]
    statuses = [True, True, True, unchanged]
    assert summary["display"] == dict(statuses=statuses, raw=False, filters=[], hidden=[])
    assert tab["cache"]["rows"] == rows, tab["cache"]["rows"]
    caption = app.find(lambda n: n.startswith(f"Showing {len(rows)} of 4 rows")).get_name()
    checks = []
    for name, selected in zip(names, statuses):
        prefix = "✓  " if live and selected else ""
        node = app.find(f"{prefix}{name} (1)   25.0%")
        states = node.get_state_set()
        assert states.contains(Atspi.StateType.ENABLED) == live, name
        assert states.contains(Atspi.StateType.CHECKABLE), name
        checks.append(states.contains(Atspi.StateType.CHECKED))
    assert checks == statuses, checks
    capture_comparison(stage, tab=tab["info"]["id"], at=summary["at"], counts=counts,
                       display=summary["display"], checks=checks, caption=caption, rows=tab["cache"]["rows"])
    return tab


def start_comparison(app):
    if X11:
        keys("ctrl+alt+c")
    else:
        run("wtype", "-M", "ctrl", "-M", "alt", "-k", "c", "-m", "alt", "-m", "ctrl")
    app.find("Configure comparison")
    for slot, name in [("A", "baseline"), ("B", "incoming")]:
        app.click("Select a file or table")
        app.find(f"Choose Source {slot}")
        app.click(lambda n: n.startswith(f"pondpilot.main.{name}"))
    detect = app.find("Detect keys")
    if X11:
        # The short X11 window requires scrolling to reach the last control.
        bounds = Atspi.Component.get_extents(detect, Atspi.CoordType.SCREEN)
        run("xdotool", "mousemove", str(bounds.x + 8), str(bounds.y + 8), "click", "--repeat", "12", "5")
    app.click("Full outer join")
    app.find("Open SQL")
    app.click("✓  Show only rows with differences")
    app.find("Show only rows with differences")
    app.click("Run Comparison")
    app.find("Run comparison without filters?")
    app.click("Run comparison")
    app.find("Comparison Summary")


def comparison(app):
    start_comparison(app)
    initial = comparison_result(app, "initial", unchanged=False)
    app.click(UNCHANGED)
    tab = comparison_result(app, "compared", unchanged=True, previous=initial)
    print("  compared local files by id and verified the summary, status and old and new values")
    return tab


def isolated_tabs(app, identity):
    # Exercise the read-only attachments, including the remote connection,
    # with disposable fixtures before checking their bytes at shutdown.
    app.edit("UPDATE rates.main.prices SET multiplier = 900 WHERE id = 1")
    keys("ctrl+Return")
    app.find(lambda n: "read-only" in n.lower() and "rates" in n.lower())
    first = app.query(
        "CREATE TABLE audit(n INTEGER); INSERT INTO audit VALUES(7); "
        "CREATE TEMP TABLE per_tab AS SELECT 11 AS v; SELECT v FROM per_tab",
        ["v"], [["11"]]
    )
    assert first["info"]["id"] == identity
    app.click("Create new query")
    app.text("")
    app.edit("UPDATE service.main.fees SET amount = 900 WHERE id = 1")
    keys("ctrl+Return")
    app.find(lambda n: "read-only" in n.lower() and "service" in n.lower())
    second = app.query(
        "CREATE TEMP TABLE per_tab AS SELECT 22 AS v; "
        "SELECT v, sum(amount) AS fees FROM per_tab, service.main.fees GROUP BY v",
        ["v", "fees"], [["22", "6"]]
    )
    assert second["info"]["id"] != identity
    app.edit("INSERT INTO audit VALUES(99);\nSELECT * FROM missing_install_relation;")
    keys("ctrl+Return")
    error = app.find(lambda n: n.startswith("Line 2, statement 2\n") and "missing_install_relation" in n)
    emit("error", position=error.get_name().splitlines()[0])
    app.query("SELECT v, count(*) AS n, sum(n) AS total FROM per_tab, audit GROUP BY v",
              ["v", "n", "total"], [["22", "1", "7"]])
    app.click("Ledger")
    app.text(first["sql"])
    app.query("SELECT v, sum(n) AS total FROM per_tab, audit GROUP BY v", ["v", "total"], [["11", "7"]])
    print("  verified read-only attachments, isolated temporary tables, line-specific error and rollback")
    return second["info"]["name"]


def restart(server, ledger, scratch, compare):
    server.seen.clear()
    server.files["/private.duckdb"] = ROOT / "service10.duckdb"
    app = App("restart")
    app.text(PENDING)
    app.focus()
    app.find("●   DuckDB", lambda n: n.get_description() == "4 objects")
    app.find("Saved preview")
    app.find("Run script")
    assert not any(n.get_name() in ("Export…", "Copy table", "Chart")
                   for n in app.nodes())
    assert active(workspace())["info"]["id"] == ledger["info"]["id"]
    assert not server.seen
    app.click("History")
    app.click(lambda name: "UTC   manual" in name)
    app.click("Restore")
    app.find("Restore this version?")
    app.click("Restore")
    app.text(JOIN)
    restored = saved_tab(JOIN)
    assert version(restored, "restored", JOIN)
    assert any(v["content"] == PENDING for v in restored["info"]["versions"])
    assert restored["info"]["chart"] == ledger["info"]["chart"] and restored["cache"]["rows"] == ROWS
    emit("restored", preview=restored["cache"]["rows"], requests=len(server.seen),
         chart=restored["info"]["chart"]["configured"])
    app.click(compare["info"]["name"])
    app.find("Saved snapshot · Refresh to run again.")
    saved = comparison_result(app, "snapshot", unchanged=True, previous=compare)
    app.click("Refresh")
    app.find("Refresh comparison?")
    app.click("Refresh")
    app.find("Columns & filters")
    refreshed = comparison_result(app, "refreshed", unchanged=True, previous=saved)
    app.click("✓  " + UNCHANGED)
    comparison_result(app, "filtered", unchanged=False, previous=refreshed)
    print("  retained all four statuses through restart and refresh, then hid only the unchanged row")
    app.click(scratch)
    app.query("SELECT count(*) AS n, sum(n) AS total, "
              "(SELECT count(*) FROM duckdb_tables() WHERE table_name IN ('per_tab','never_run')) AS unexpected "
              "FROM audit", ["n", "total", "unexpected"], [["1", "7", "0"]])
    connect(app, server, reconnect=True)
    app.click("Ledger")
    app.text(JOIN)
    updated = app.query(JOIN, ["region", "total"], UPDATED)
    assert updated["info"]["id"] == ledger["info"]["id"]
    export_csv(app, "refreshed.csv", UPDATED)
    app.quit()
    print("  restored a saved preview, refreshed the comparison, reconnected and exported changed totals")


def record_digests(originals, other):
    # Emit reproducible evidence labels without the temporary home or a token.
    paths = [*originals, STATE, FOLDER / "pondpilot.db"]
    sums = {p.name: sha256(p.read_bytes()).hexdigest() for p in paths}
    saved, = [v for v in active(workspace())["info"]["versions"] if v["kind"] == "manual"]
    for name, item in (("Unrelated tab", other), ("Ledger version", saved)):
        sums[name] = sha256(json.dumps(item, sort_keys=True).encode()).hexdigest()
    print("  SHA256", json.dumps(sums, sort_keys=True))
    emit("closed", sha256=sums)


def workflow(server):
    baseline = ROOT / "baseline.csv"
    incoming = ROOT / "incoming.csv"
    rates = ROOT / "rates.duckdb"
    unrelated = ROOT / "Unrelated.sql"
    ledger = ROOT / "Ledger.sql"
    baseline.write_text("id,region,units\n1,East,2\n2,West,3\n3,South,4\n")
    incoming.write_text("id,region,units\n1,East,4\n2,West,3\n4,North,5\n")
    unrelated.write_text(UNRELATED)
    ledger.write_text(JOIN)
    paths = (baseline, incoming, rates, unrelated, ledger)
    originals = {p: p.read_bytes() for p in (*paths, ROOT / "service0.duckdb", ROOT / "service10.duckdb")}
    server.files = {"/private.duckdb": ROOT / "service0.duckdb"}
    app = App("import", *paths)
    app.text(JOIN)
    app.focus()
    saved = persisted("file associations", lambda s: active(s)["sql"] == JOIN and len(s["sources"]) == 3)
    assert [(s["path"], s["alias"]) for s in saved["sources"]] == [
        (str(p), p.stem) for p in (baseline, incoming, rates)
    ], saved["sources"]
    assert not active(saved)["cache"]["headers"]
    other, = [t for t in saved["tabs"] if t["sql"] == UNRELATED]
    assert not other["cache"]["headers"]
    keys("ctrl+s")
    saved = persisted("manual version", lambda s: version(active(s), "manual", JOIN))
    identity = active(saved)["info"]["id"]
    copy_sql(app)
    print("  imported CSVs, DuckDB and unexecuted SQL, saved a version and copied both plain and rich SQL")
    connect(app, server)
    scratch = isolated_tabs(app, identity)
    app.query(JOIN, ["region", "total"], ROWS)
    chart(app)
    first_csv = export_csv(app, "joined.csv", ROWS)
    originals[first_csv] = first_csv.read_bytes()
    compare = comparison(app)
    app.click("Ledger")
    app.text(JOIN)
    app.edit(PENDING)
    saved_tab(PENDING)
    app.quit()
    check_inputs(originals)
    saved_ledger = active(workspace())
    assert saved_ledger["info"]["chart"]["configured"] and saved_ledger["cache"]["rows"] == ROWS
    assert other in workspace()["tabs"]
    record_digests(originals, other)
    restart(server, saved_ledger, scratch, compare)
    check_inputs(originals)
    after, = [t for t in workspace()["tabs"] if t["info"]["id"] == other["info"]["id"]]
    assert after == other
    second_csv = ROOT / "refreshed.csv"
    record_digests({**originals, second_csv: second_csv.read_bytes()}, after)
    print("  original files, unrelated tab and its history intact, no session token in stored state or logs")


def main():
    assert __debug__ and Path(os.environ["XDG_STATE_HOME"]) == FOLDER.parent
    assert Path.home() == ROOT.parent / "Offline User's 100%"
    assert os.environ["AT_SPI_BUS_ADDRESS"] == "unix:path=/runtime/a11y.sock"
    assert not FOLDER.exists() and "LD_LIBRARY_PATH" not in os.environ
    Atspi.init()
    Atspi.set_timeout(1000, 1500)
    try:
        if sys.argv[1:] == ["--simultaneous"]:
            simultaneous_open()
            return
        if sys.argv[1:] == ["--open-with"]:
            open_with()
            return
        if sys.argv[1:] in (["--interruption"], ["--crash"]):
            interrupted_export(sys.argv[1] == "--crash")
            return
        assert len(sys.argv) == 1
        with http.server.ThreadingHTTPServer(("127.0.0.1", 0), Server) as server:
            server.catalog, server.seen = {}, set()
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                workflow(server)
            finally:
                server.shutdown()
                thread.join(timeout=5)
    except Exception:
        diagnostics()
        raise
    finally:
        kill_apps()
        Atspi.exit()


if __name__ == "__main__":
    main()
