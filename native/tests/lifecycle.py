"""Collect release evidence on the installed package's isolated Linux desktop."""

from difflib import unified_diff
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time

from installed import (
    COMPARISON_ROWS,
    UNCHANGED,
    comparison_result,
    editor_owner,
    export_csv,
    installed_processes,
    open_with,
    start_comparison,
)
from installed_evidence import MODE, REQUEST, screenshot
from installed_provenance import APP, digest, installer, manifest
from workspace import (
    App,
    Atspi,
    FOLDER,
    STATE,
    X11,
    active,
    diagnostics,
    keys,
    kill_apps,
    locked,
    persisted,
    run,
    saved_tab,
    until,
    version,
    workspace,
)


ROOT = Path.cwd()
WORK = ROOT.parent
DATA = Path(os.environ["XDG_DATA_HOME"])
INSTALL = DATA / "pondpilot-desktop"
BIN = Path.home() / ".local/bin/pondpilot"
MANAGER = BIN.with_name("pondpilot-manage")
DESKTOP = DATA / "applications/pondpilot.desktop"
ICON = DATA / "icons/hicolor/512x512/apps/io.pondpilot.PondPilot.png"
SAMPLE = "share/pondpilot/sample-data/regional_sales_metrics_2024.csv"
ARCHIVE = WORK / "archive"
PREVIOUS = WORK / "previous"
DEFAULT = Path.home() / ".config/mimeapps.list"
OTHER = DESKTOP.with_name("other-csv.desktop")
REQUESTS = json.loads(REQUEST.read_bytes())[MODE]


def hashes(paths):
    return {p.name: digest(p) for p in paths}


def release(pkg):
    return "release-" + digest(pkg / "SHA256SUMS")


def verify_install(pkg):
    current = INSTALL / "current"
    assert current.readlink() == Path(release(pkg))
    assert BIN.samefile(current / APP) and digest(BIN) == digest(pkg / APP)
    assert digest(current / "SHA256SUMS") == digest(pkg / "SHA256SUMS")
    subprocess.run(["sha256sum", "--quiet", "--check", "SHA256SUMS"], cwd=current, check=True, timeout=30)


class Record:
    def __init__(self, name):
        case = "release." + name
        print("  checking", case, flush=True)
        header = REQUESTS[case]
        assert header["platform"] == "linux-" + MODE and header["id"] == case
        assert header["packageSha256"] == (WORK / "archive.sha256").read_text().split()[0]
        assert header["installedSha256"] == digest(ARCHIVE / APP)
        self.folder = ROOT / "evidence" / case
        self.folder.mkdir(parents=True)
        self.log = self.folder / ("run.log" if name == "rejected" else "input.log")
        self.log.write_text(json.dumps(header) + "\n", encoding="utf-8")
        self.event(
            "package",
            version=(ARCHIVE / "VERSION").read_text().strip(),
            release=release(ARCHIVE),
            display=MODE,
            previous=(WORK / "previous.sha256").read_text().split()[0],
            previous_binary=digest(PREVIOUS / APP),
            previous_release=release(PREVIOUS),
        )

    def event(self, event, **values):
        with self.log.open("a", encoding="utf-8") as log:
            print(
                json.dumps(dict(ns=time.monotonic_ns(), event=event, **values), ensure_ascii=False), file=log
            )

    def frame(self, name, pid, **values):
        target = self.folder / (name + ".png")
        assert not target.exists() and Path(f"/proc/{pid}/exe").samefile(BIN)
        self.event(name, pid=pid, binary=digest(BIN), frame=screenshot(target), **values)


def desktop_launch(sql, *inputs):
    # The new application inherits GIO's output descriptors until it exits.
    with Path("desktop.log").open("ab") as log:
        subprocess.run(["gio", "launch", DESKTOP, *inputs], check=True, timeout=5, stdout=log, stderr=log)
    pid = until("GIO launch editor", lambda: editor_owner(sql))
    until("one running desktop process", lambda: installed_processes() == {pid} and locked())
    assert Path(f"/proc/{pid}/exe").samefile(BIN)
    if X11:
        (window,) = run(
            "xdotool", "search", "--onlyvisible", "--pid", str(pid), "--name", "^PondPilot$"
        ).splitlines()
        run("xdotool", "windowfocus", window)
    else:
        run("swaymsg", "-q", f"[pid={pid}] focus")
    return pid


def default_handler():
    assert b"other-csv.desktop" in run("gio", "mime", "text/csv").splitlines()[0]
    return hashes([OTHER, DEFAULT])


def fresh():
    trace = Record("fresh")
    assert not FOLDER.exists() and not installed_processes()
    installer(MANAGER, "--uninstall")
    assert not INSTALL.exists() and not DESKTOP.is_symlink() and not BIN.is_symlink()
    assert len(Path("/proc/net/route").read_text().splitlines()) == 1
    for exe in ("blood", "cc", "gcc", "clang", "duckdb", "chromium", "firefox"):
        assert not shutil.which(exe)
    OTHER.parent.mkdir(exist_ok=True, parents=True)
    DEFAULT.parent.mkdir(exist_ok=True, parents=True)
    OTHER.write_text(
        "[Desktop Entry]\nType=Application\nName=CSV reader\nExec=/usr/bin/cat %f\nMimeType=text/csv;\n"
    )
    DEFAULT.write_text("[Default Applications]\ntext/csv=other-csv.desktop;\n")
    run("update-desktop-database", str(OTHER.parent))
    before = default_handler()
    installer(ARCHIVE / "install.sh", "--check")
    result = installer(ARCHIVE / "install.sh", "--install")
    verify_install(ARCHIVE)
    sample = (INSTALL / "current" / SAMPLE).resolve()
    assert digest(sample) == manifest(ARCHIVE / "SHA256SUMS")[SAMPLE]
    trace.event("installed-offline", exit=result.returncode, desktop=digest(DESKTOP), sample=digest(sample))
    sql = "SELECT count(*) AS installed_rows FROM pondpilot.main.regional_sales_metrics_2024"
    script = ROOT / "Résumé.sql"
    script.write_text(sql)
    pid = desktop_launch(sql, sample, script)
    initial = active(
        persisted("sample and script", lambda s: active(s)["sql"] == sql and len(s["sources"]) == 1)
    )
    assert not initial["cache"]["rows"] and not initial["info"]["versions"]
    trace.frame("unrun", pid, script=sql, runs=0)
    keys("ctrl+Return")
    tab = active(persisted("sample row count", lambda s: active(s)["cache"]["rows"] == [["36"]]))
    assert version(tab, "run", sql)
    trace.frame("frame", pid, key="ctrl+Return", result=tab["cache"]["rows"])
    keys("ctrl+q")
    until("desktop closed", lambda: not installed_processes() and not locked())
    assert default_handler() == before
    return before


def rejection():
    trace = Record("rejected")
    before = hashes([BIN, STATE, FOLDER / "pondpilot.db", INSTALL / "current/lib/libduckdb.so"])
    copy = ROOT / "damaged"
    shutil.copytree(ARCHIVE, copy)
    lib = copy / "lib/libduckdb.so"
    with lib.open("ab") as out:
        out.write(b"incomplete library\n")
    trace.event("mutated", before=before, changed=digest(lib))
    for action in ("--check", "--install"):
        result = installer(copy / "install.sh", action, success=False)
        lines = (result.stdout + result.stderr).splitlines()
        trace.event(action, exit=result.returncode, diagnostic=lines)
        assert result.returncode and any("lib/libduckdb.so: FAILED" in line for line in lines)
        verify_install(ARCHIVE)
    assert before == hashes([BIN, STATE, FOLDER / "pondpilot.db", INSTALL / "current/lib/libduckdb.so"])
    app = App("verified")
    app.find("Saved preview")
    app.find("36")
    app.quit()
    trace.event(
        "reopened",
        active=digest(BIN),
        result=active(workspace())["cache"]["rows"],
        exit=app.process.returncode,
    )
    shutil.rmtree(copy)


def associations(default):
    trace = Record("association")
    run("desktop-file-validate", str(DESKTOP))
    assert "Icon=io.pondpilot.PondPilot" in DESKTOP.read_text()
    assert digest(ICON) == digest(ARCHIVE / "share" / ICON.relative_to(DATA))
    mime = (DATA / "applications/mimeinfo.cache").read_text().splitlines()
    for kind in ("text/csv", "application/sql", "application/zip", "application/x-duckdb"):
        assert any(line.startswith(kind + "=") and "pondpilot.desktop;" in line for line in mime)
    trace.event("handlers", descriptor=digest(DESKTOP), icon=digest(ICON), defaults=default)
    pristine = {}

    def opened(stage, pid, paths, tabs):
        pristine.update({path: digest(path) for path in paths})
        trace.frame(
            "frame" if stage == "warm" else stage,
            pid,
            activation=stage,
            inputs=hashes(paths),
            scripts=[t["sql"] for t in tabs],
            runs=[len(t["info"]["versions"]) for t in tabs],
        )

    open_with(opened)
    assert all(digest(path) == original for path, original in pristine.items())
    assert default_handler() == default
    trace.event(
        "manual-join", rows=active(workspace())["cache"]["rows"], hashes=hashes(pristine), defaults=default
    )


def legacy(unrelated):
    trace = Record("prototype")
    sources = [ROOT / "west.csv", ROOT / "east.csv"]
    queries = ["SELECT sum(n) AS west FROM data", "SELECT sum(n) AS east FROM data"]
    for path, body in zip(sources, ["n\n7\n9\n", "n\n11\n12\n13\n"], strict=True):
        path.write_text(body)
    initial = json.dumps(
        dict(
            tabs=[dict(path=str(p), sql=q) for p, q in zip(sources, queries, strict=True)],
            active=1,
            light=True,
        )
    ).encode()
    other = hashes([unrelated / "pondpilot.db", unrelated / "workspace.json"])
    saved_sources = hashes(sources)
    FOLDER.mkdir(mode=0o700, parents=True)
    STATE.write_bytes(initial)
    backup = FOLDER / "workspace.before-v1.json"
    trace.event("before", prototype=digest(STATE), second=other, sources=saved_sources)
    app = App("migrate")
    app.find("●   DuckDB", lambda n: n.get_description() == "2 objects")
    app.text(queries[1])
    data = persisted("two bound scripts", lambda s: s.get("version") == 1 and len(s["sources"]) == 2)
    assert data["light"] and data["active"] == 1 and backup.read_bytes() == initial
    assert [t["info"]["binding"] for t in data["tabs"]] == ["west", "east"]
    assert all(not t["info"]["versions"] for t in data["tabs"])
    ids = [t["info"]["id"] for t in data["tabs"]]
    assert len(set(ids)) == 2
    trace.frame("migrated", app.process.pid, ids=ids, backup=digest(backup))
    for i, total in ((1, "36"), (0, "16")):
        app.focus()
        if not i:
            keys("ctrl+Page_Up")
        app.text(queries[i])
        if not i:
            persisted(
                "first bound file preview",
                lambda s: s["active"] == 0 and active(s)["cache"]["rows"] == [["7"], ["9"]],
            )
        app.find("Run all", lambda n: n.get_state_set().contains(Atspi.StateType.ENABLED))
        keys("ctrl+Return")
        persisted(
            "bound total " + total,
            lambda s: (
                s["active"] == i
                and active(s)["cache"]["rows"] == [[total]]
                and version(active(s), "run", queries[i])
            ),
        )
        trace.event("run", sql=queries[i], binding=active(workspace())["info"]["binding"], value=total)
    app.quit()
    backup_identity = backup.stat()
    app = App("migrated-again")
    app.text(queries[0])
    app.find("Saved preview")
    trace.frame("frame", app.process.pid, state=digest(STATE))
    app.quit()
    data = workspace()
    assert data["light"] and data["active"] == 0 and [t["info"]["id"] for t in data["tabs"]] == ids
    assert [t["sql"] for t in data["tabs"]] == queries
    assert [t["cache"]["rows"] for t in data["tabs"]] == [[["16"]], [["36"]]]
    assert backup.read_bytes() == initial and backup.stat().st_mtime_ns == backup_identity.st_mtime_ns
    assert (
        hashes(sources) == saved_sources
        and hashes([unrelated / "pondpilot.db", unrelated / "workspace.json"]) == other
    )
    trace.event("retained", ids=ids, backup=digest(backup), second=other)
    return sources


def switch_to(name):
    assert not locked() and not installed_processes()
    dest = ROOT / name
    assert not dest.exists()
    FOLDER.rename(dest)
    return dest


def replace_package(pkg):
    result = installer(pkg / "install.sh", "--install")
    verify_install(pkg)
    assert not list(INSTALL.glob(".install.*"))
    return result.returncode


def history_entry(item):
    # The prototype omitted both size counters. As in version_size, zero
    # lines means the UI computes them from the retained document.
    text = item["content"]
    lines = text.count("\n") + 1
    characters = len(text.encode("utf-16-le")) // 2
    assert (item.get("lines", 0), item.get("characters", 0)) in ((0, 0), (lines, characters))
    return dict(item, lines=lines, characters=characters)


def saved_work():
    state = workspace()
    return dict(
        active=state["active"],
        sidebar=state["sidebar"],
        light=state["light"],
        sources=[[s["alias"], Path(s["path"]).name] for s in state["sources"]],
        tabs=[
            dict(
                id=str(t["info"]["id"]),
                kind=t["info"]["kind"],
                name=t["info"]["name"],
                sql=t["sql"],
                binding=t["info"]["binding"],
                rows=t["cache"]["rows"],
                versions=[history_entry(item) for item in t["info"]["versions"]],
                comparison=t["info"].get("comparison"),
            )
            for t in state["tabs"]
        ],
    )


PENDING = "INSERT INTO audit VALUES (42)"
RESULTS = [["East", "2"], ["South", "4"], ["West", "3"]]


def create_work(trace):
    baseline = ROOT / "baseline.csv"
    incoming = ROOT / "incoming.csv"
    ledger = ROOT / "Ledger.sql"
    baseline.write_text("id,region,units\n1,East,2\n2,West,3\n3,South,4\n")
    incoming.write_text("id,region,units\n1,East,4\n2,West,3\n4,North,5\n")
    sql = "CREATE TABLE audit AS SELECT 17 AS n; SELECT region, units AS total FROM baseline ORDER BY region"
    ledger.write_text(sql)
    app = App("previous", baseline, incoming, ledger)
    app.text(sql)
    app.find("●   DuckDB", lambda n: n.get_description() == "2 objects")
    app.focus()
    keys("ctrl+s")
    persisted("manual history", lambda s: version(active(s), "manual", sql))
    app.query(sql, ["region", "total"], RESULTS)
    output = export_csv(app, "ledger-export.csv", RESULTS)
    trace.frame("previous", app.process.pid, sql=sql, rows=RESULTS, output=digest(output))
    app.focus()
    # The older build labels all four status buttons without a check mark.
    # Check its stored comparison against the same ordered result fixture.
    start_comparison(app)
    app.find(lambda label: label.startswith("Showing 3 of 4 rows"))
    app.click(UNCHANGED)
    app.find(lambda label: label.startswith("Showing 4 of 4 rows"))
    compared = active(
        persisted("all four comparison rows", lambda s: active(s)["cache"]["rows"] == COMPARISON_ROWS)
    )
    assert compared["info"]["comparison"]["keys"] == ["id"]
    trace.frame("previous-comparison", app.process.pid, rows=compared["cache"]["rows"])
    app.click("Ledger")
    app.text(sql)
    app.edit(PENDING, save=True)
    saved_tab(PENDING)
    app.quit()
    prior = saved_work()
    assert prior["tabs"][prior["active"]]["rows"] == RESULTS
    sources = [baseline, incoming, ledger, output]
    trace.event("saved", workspace=prior, preserved=hashes(sources))
    return prior, compared, sources


def ensure_ready(state, trace, name, pkg, *, compare=None):
    verify_install(pkg)
    assert not installed_processes() and not locked()
    if name.startswith("restart-"):
        pid = desktop_launch(PENDING)
        trace.frame(name, pid, activated=release(pkg), workspace=saved_work())
        keys("ctrl+q")
        until("handoff closed", lambda: not installed_processes() and not locked())
    else:
        app = App(name)
        app.text(PENDING)
        app.find("Saved preview")
        assert active(workspace())["cache"]["rows"] == RESULTS
        trace.frame(name, app.process.pid, stale=True, saved=active(workspace())["info"]["id"])
        if compare:
            app.click(compare["info"]["name"])
            app.find("Saved snapshot · Refresh to run again.")
            comparison_result(app, "snapshot", unchanged=True, previous=compare)
            trace.frame("snapshot", app.process.pid, comparison=compare["info"]["id"])
            app.click("Ledger")
            app.text(PENDING)
        app.quit()
    after = saved_work()
    trace.event("reopened", state=after, release=release(pkg))
    if state != after:
        before_lines = json.dumps(state, sort_keys=True, indent=2).splitlines()
        after_lines = json.dumps(after, sort_keys=True, indent=2).splitlines()
        raise AssertionError(name + "\n" + "\n".join(unified_diff(before_lines, after_lines, lineterm="")))
    assert not locked()


def interruptions(state):
    trace = Record("rollback")
    directory = ROOT / "intercept"
    directory.mkdir()
    shutil.copyfile(WORK / "activation-rename.sh", directory / "mv")
    (directory / "mv").chmod(0o700)
    for point, pkg in [("before", PREVIOUS), ("after", ARCHIVE)]:
        before = digest(STATE)
        result = subprocess.run(
            ["bash", "-c", 'export INSTALLER_PID=$$; exec "$1/install.sh"', "--", ARCHIVE],
            env=dict(os.environ, POINT=point, PATH=f"{directory}:{os.environ['PATH']}"),
            capture_output=True,
            timeout=45,
        )
        assert result.returncode == -9 and (directory / point).exists(), (
            point,
            result.returncode,
            result.stderr,
        )
        run("flock", "-n", str(INSTALL), "bash", "-c", ":")
        assert digest(STATE) == before
        trace.event(
            "interrupted",
            boundary=point,
            exit=result.returncode,
            workspace=before,
            active=str((INSTALL / "current").readlink()),
        )
        ensure_ready(state, trace, "restart-" + point, pkg)
    replace_package(ARCHIVE)
    assert (INSTALL / "previous").readlink() == Path(release(PREVIOUS))
    ensure_ready(state, trace, "frame", ARCHIVE)
    trace.event("recovered", staged=len(list(INSTALL.glob(".install.*"))), locked=locked())


def upgrade():
    trace = Record("upgrade")
    installer(MANAGER, "--uninstall")
    replace_package(PREVIOUS)
    state, compare, sources = create_work(trace)
    user = hashes(sources)
    backup = ROOT / "before-upgrade"
    shutil.copytree(FOLDER, backup)
    saved = hashes([backup / "workspace.json", backup / "pondpilot.db"])
    trace.event("backup", files=saved)
    interruptions(state)
    ensure_ready(state, trace, "frame", ARCHIVE, compare=compare)
    newer = switch_to("after-upgrade")
    newer_files = hashes([newer / "workspace.json", newer / "pondpilot.db"])
    installer(MANAGER, "--rollback")
    shutil.copytree(backup, FOLDER)
    assert hashes([STATE, FOLDER / "pondpilot.db"]) == saved
    ensure_ready(state, trace, "rolled-back", PREVIOUS)
    assert hashes([newer / "workspace.json", newer / "pondpilot.db"]) == newer_files
    switch_to("recovered-previous")
    installer(MANAGER, "--rollback")
    newer.rename(FOLDER)
    ensure_ready(state, trace, "current", ARCHIVE)
    assert hashes(sources) == user and hashes([backup / "workspace.json", backup / "pondpilot.db"]) == saved
    trace.event("recovered", newer=newer_files, backup=saved, preserved=user)
    return sources, state


def uninstall(other, sources, state, default):
    trace = Record("uninstall")
    first = [STATE, FOLDER / "pondpilot.db"]
    second = [other / "workspace.json", other / "pondpilot.db", other / "workspace.before-v1.json"]
    expected = [hashes(group) for group in (first, second, sources)]
    trace.event("preserve", files=expected, default=default)
    result = installer(MANAGER, "--uninstall")
    for path in [BIN, MANAGER, DESKTOP, ICON, INSTALL, DATA / "mime/packages/io.pondpilot.PondPilot.xml"]:
        assert not path.exists() and not path.is_symlink()
    assert default_handler() == default
    assert b"pondpilot.desktop" not in run("gio", "mime", "text/csv")
    trace.event("removed", exit=result.returncode, default=default_handler())
    assert [hashes(group) for group in (first, second, sources)] == expected
    replace_package(ARCHIVE)
    assert [hashes(group) for group in (first, second, sources)] == expected
    ensure_ready(state, trace, "frame", ARCHIVE)
    app = App("managed")
    app.text(PENDING)
    app.query("SELECT sum(n) AS kept FROM audit", ["kept"], [["17"]])
    trace.frame("managed", app.process.pid, rows=active(workspace())["cache"]["rows"])
    app.quit()
    switch_to("reinstalled-first")
    assert hashes(second) == expected[1]
    other.rename(FOLDER)
    app = App("reinstalled-second")
    app.text("SELECT sum(n) AS west FROM data")
    app.find("Saved preview")
    assert [t["cache"]["rows"] for t in workspace()["tabs"]] == [[["16"]], [["36"]]]
    trace.frame("second", app.process.pid, rows=[t["cache"]["rows"] for t in workspace()["tabs"]])
    app.quit()
    assert digest(FOLDER / "workspace.before-v1.json") == expected[1]["workspace.before-v1.json"]
    assert hashes(sources) == expected[2] and default_handler() == default
    trace.event("reinstalled", preserved=hashes(sources), default=default_handler())


def main():
    assert __debug__ and sys.argv[1:] == ["--lifecycle"]
    assert ROOT.name == f"{MODE}-lifecycle" and Path.home() == WORK / "Offline User's 100%"
    assert DATA == Path.home() / ".local/share" and os.environ["XDG_RUNTIME_DIR"] == "/runtime"
    assert os.environ["AT_SPI_BUS_ADDRESS"] == "unix:path=/runtime/a11y.sock"
    assert FOLDER == ROOT / "state/pondpilot" and not FOLDER.exists()
    assert Path(os.environ["XDG_STATE_HOME"]) == FOLDER.parent
    Atspi.init()
    Atspi.set_timeout(1000, 1500)
    try:
        default = fresh()
        rejection()
        first = switch_to("original-workspace")
        associations(default)
        switch_to("associations")
        personal = legacy(first)
        other = switch_to("prototype")
        sources, state = upgrade()
        uninstall(other, [*sources, *personal], state, default)
        assert set(REQUESTS) == {p.name for p in (ROOT / "evidence").iterdir()}
        print(
            "  install, desktop routing, rejection, migration, upgrade, interrupted replacement and removal passed"
        )
    except Exception:
        diagnostics()
        raise
    finally:
        kill_apps()
        Atspi.exit()


if __name__ == "__main__":
    main()
