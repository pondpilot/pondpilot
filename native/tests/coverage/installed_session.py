"""Run normal installed DuckDB sessions on the package test's private desktop."""

import json
import os
from pathlib import Path
import re
import time

from installed_evidence import MODE, REQUEST, installed_process, mapped_driver, screenshot
from installed_grid import GRID, GridApp, WaylandPointer, focused, spill
from installed_sql import SqlApp, click, digest, extensions, labels, tab_state
from workspace import Atspi, EDITOR, FOLDER, STATE, active, keys, kill_apps, locked, persisted, until, workspace
from gi.repository import Gio


ROOT = Path.cwd()
SEED = ROOT / "Session.sql"
LEASES = ROOT / "leases.log"
REJECT = ROOT / "fail-next-session"


def state():
    saved = workspace()
    tab = active(saved)
    return dict(**tab_state(tab), cache={k: tab["cache"][k] for k in ("headers", "types", "rows", "total", "offset")},
                tabs=[tab_state(t) for t in saved["tabs"]])


def engine(process):
    mapped = Path(f"/proc/{process.pid}/maps").read_text().splitlines()
    files = {Path(row.split(maxsplit=5)[5]) for row in mapped if "libduckdb.so" in row}
    return dict(libraries=sorted(digest(p) for p in files), extensions=extensions(process),
                cpus=sorted(os.sched_getaffinity(process.pid)))


def controls(app):
    # A parked query keeps the global "Query running" indicator. Only the
    # active tab can expose Cancel and the corresponding result progress.
    names = labels(app)
    return dict(grid=next((name for name in names if name.startswith(GRID)), None),
                progress=[name for name in names if re.match(r"^(?:Running|Reading rows)(?:…|\s+\d+%)$", name)],
                controls=[name for name in names if name in (
                    "Cancel", "Run all", "Query running", "Query cancelled.", "Saved preview", "Session reset",
                    "Could not open DuckDB.",
                )], selector=[name for name in names if name.startswith("Session database and schema ")
                            or name.endswith("  ▾") and "." in name],
                explorer=[name for name in names if name.startswith("Toggle columns for ")])


def running(app, phase):
    def busy():
        data = controls(app)
        if "Cancel" in data["controls"] and data["progress"]:
            if phase != "stream" or data["grid"] and "+ rows" in data["grid"]:
                return data

    return until("active " + phase, busy, 30)


def finished(app, timeout=90):
    def complete():
        data = controls(app)
        if "Run all" in data["controls"] and data["grid"] and "+ rows" not in data["grid"]:
            if state()["cache"]["headers"]:
                return data

    return until("settled result", complete, timeout)


def submit(app, command):
    text = command["text"]
    before = state()
    app.edit(text)
    editor = Atspi.Text.get_text(app.find(EDITOR, focused), 0, -1)
    if command.get("reject"):
        REJECT.touch(exist_ok=False)
    button = click(app, "Run all")
    phase = command.get("phase")
    result = dict(editor=editor, button=button)
    if command.get("reject"):
        app.find("Could not open DuckDB.")
        assert not REJECT.exists()
        saved = persisted("failed claim saved edit", lambda s: active(s)["sql"] == text and
                          active(s)["info"]["versions"] and active(s)["info"]["versions"][-1]["content"] == text)
        result["version"] = active(saved)["info"]["versions"][-1]["kind"]
        return result
    if phase:
        result["during"] = running(app, phase)
        if command.get("cancel"):
            result["stop"] = click(app, "Cancel")
            app.find("Query cancelled.")
            app.find("Run all")
    persisted("new query", lambda s: active(s)["sql"] == text and
              str(active(s)["info"]["recent"]) != before["recent"])
    if not phase:
        result["visible"] = finished(app)
    return result


def act(app, command):
    op = command["op"]
    if op == "query":
        return submit(app, command)
    if op == "finish":
        return dict(visible=finished(app, timeout=180))
    if op == "tab":
        before = state()
        if "shortcut" in command:
            app.focus()
            keys(command["shortcut"])
            button = command["shortcut"]
        else:
            button = click(app, command["target"])
        persisted("switched tab", lambda s: active(s)["info"]["id"] != before["tab"])
        app.find(EDITOR)
        return dict(button=button)
    if op == "summary":
        pointer = WaylandPointer() if MODE == "wayland" else None
        try:
            view = app.view()
            result = app.pointer(pointer, dict(op="point", row=0, col=command["col"]), view)
            summary = app.find(lambda n: n.startswith(GRID) and "COUNT:" in n).get_name()
            return dict(**result, summary=summary, header=view["headers"][command["col"] - 1])
        finally:
            if pointer:
                pointer.close()
    if op in ("cancel", "close"):
        before = state()
        details = {}
        if "phase" in command:
            details["during"] = running(app, command["phase"])
        button = click(app, command["target"])
        if op == "cancel":
            app.find("Query cancelled.")
            app.find("Run all")
        else:
            persisted("closed tab", lambda s: all(t["info"]["id"] != before["tab"] for t in s["tabs"]))
            app.find(EDITOR)
        return dict(button=button, **details)
    if op == "refresh":
        button = click(app, "Refresh data explorer")
        collapsed = "›  pondpilot"
        app.find(lambda name: name in (collapsed, "⌄  pondpilot"))
        expand = click(app, collapsed) if collapsed in labels(app) else None

        def refreshed():
            data = controls(app)
            if "Toggle columns for " + command["table"] in data["explorer"]:
                return data

        return dict(button=button, expand=expand, visible=until("refreshed table", refreshed, 30))
    raise ValueError(op)


def record(header, commands):
    case = header["id"]
    folder = Path("evidence") / case
    folder.mkdir(parents=True)
    log = folder / "input.log"
    log.write_text(json.dumps(header) + "\n", encoding="utf8")

    def event(operation, **data):
        with log.open("a", encoding="utf8") as stream:
            print(json.dumps(dict(ns=time.monotonic_ns(), event=operation, **data), ensure_ascii=False), file=stream)

    if FOLDER.exists():
        FOLDER.rename(ROOT / ("prior-" + case))
    app = None
    reject = any(command.get("reject") for command in commands)
    seen = 0
    try:
        for step, command in enumerate(commands):
            op = command["op"]
            if op == "launch":
                cpus = sorted(os.sched_getaffinity(0))
                inputs = [] if step else [SEED]
                try:
                    if "cores" in command:
                        os.sched_setaffinity(0, cpus[:command["cores"]])
                    env = dict(os.environ, LD_PRELOAD=str(ROOT.parent / "session-failure.so")) if reject else None
                    app = GridApp(case + str(step), *inputs, env=env)
                finally:
                    os.sched_setaffinity(0, cpus)
                app.focus()
                app.find("●   DuckDB")
                app.find(EDITOR)
                persisted("session workspace", lambda s: s["tabs"])
                result = dict(**installed_process(app.process, header, inputs), available=cpus,
                              lock=locked(), seed=digest(SEED), engine=engine(app.process))
            elif op == "quit":
                result = dict(driver=mapped_driver(app.process), engine=engine(app.process))
                if "phase" in command:
                    result["during"] = running(app, command["phase"])
                app.quit()
                result.update(exit=app.process.returncode, lock=locked(), spill=spill(), seed=digest(SEED),
                              database=digest(FOLDER / "pondpilot.db"), workspace=digest(STATE))
            else:
                result = act(app, command)
            if op != "quit" and "visible" not in result:
                result["visible"] = controls(app)
            if "frame" in command:
                result["frame"] = screenshot(folder / command["frame"])
            if reject:
                leases = LEASES.read_text().splitlines()
                result["leases"] = leases[seen:]
                seen = len(leases)
            event(op, command=command, state=state(), **result)
    except Exception as exc:
        print("  interrupted", case, step, op, repr(exc))
        name = "interrupted.png" if (folder / "frame.png").exists() else "frame.png"
        event("interrupted", step=step, reason=str(exc) or type(exc).__name__,
              name=name, frame=screenshot(folder / name))
        kill_apps()


def main():
    assert __debug__ and Path(os.environ["XDG_STATE_HOME"]) == FOLDER.parent
    assert Path.home() == ROOT.parent / "Offline User's 100%" and ROOT.name == MODE + "-session"
    assert not FOLDER.exists() and "LD_LIBRARY_PATH" not in os.environ
    headers = json.loads(REQUEST.read_bytes())[MODE]
    plan = json.loads(Path("../session.json").read_bytes())
    assert list(headers) == list(plan) and plan
    SEED.write_text("SELECT 0 AS waiting")
    Atspi.init()
    # An action can take a renderer turn while both readers are active on
    # the same CPU set. Never repeat an action that may have been delivered.
    Atspi.set_timeout(5000, 6500)
    SqlApp.bus = Gio.DBusConnection.new_for_address_sync(
        os.environ["AT_SPI_BUS_ADDRESS"],
        Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT | Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION,
        None, None,
    )
    try:
        for case, commands in plan.items():
            assert headers[case]["id"] == case and re.fullmatch(r"[a-z0-9][a-z0-9.-]+", case)
            print("  observing", case, flush=True)
            record(headers[case], commands)
    finally:
        kill_apps()
        SqlApp.bus.close_sync(None)
        Atspi.exit()


if __name__ == "__main__":
    main()

