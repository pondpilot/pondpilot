"""Drive installed script-library workflows on a private desktop, including the system Save dialog."""

from contextlib import nullcontext, suppress
import json
import os
from pathlib import Path
import re
import subprocess
import time

from gi.repository import Gio, GLib

from installed_evidence import MODE, REQUEST, installed_process, mapped_driver, screenshot
from installed_grid import WaylandPointer, bounds, coords, focused, point, press
from installed_sql import SqlApp, digest, editor_observation, labels
from library_sources import chooser, clipboard, manifest
from workspace import (
    Atspi, EDITOR, FOLDER, OWNER, STATE, X11, active, clipboard_text, kill_apps,
    locked, persisted, run, until, walk, workspace,
)

ROOT = Path.cwd()
PLAN = Path("../library.json")
LINK = "Paste a PondPilot link"
SEARCH = "Search or go to…"
SCRIPT = re.compile(r"query(?:_\d+)?\.sql")
CSV = "unique_selection_test"


def document(tab):
    info = tab["info"]
    versions = [dict(v, time=str(v["time"])) for v in info["versions"]]
    return dict(
        id=info["id"], name=info["name"], kind=info["kind"], sql=tab["sql"], versions=versions,
        endings=info["line_endings"], cache={k: tab["cache"][k] for k in ("headers", "rows", "total")},
    )


def state():
    if not STATE.is_file():
        return None
    saved = workspace()
    return dict(
        active=saved["active"], tabs=[document(t) for t in saved["tabs"]],
        closed=[document(t) for t in saved["closed"]],
        sources=[[s["alias"], Path(s["path"]).name] for s in saved["sources"]],
    )


def control(node):
    node.clear_cache()
    flags = node.get_state_set()
    return dict(name=node.get_name(), role=node.get_role_name(), rect=bounds(node),
                selected=flags.contains(Atspi.StateType.SELECTED), focused=flags.contains(Atspi.StateType.FOCUSED))


def locate(app, name, row=None):
    if row == "file":
        # The same title appears on a preview tab. Resolve the label
        # aligned with the explorer's column toggle, even while selected.
        x, y, width, height = bounds(app.find("Toggle columns for " + name))

    def matches(node):
        if not node.get_action_iface() or not node.get_n_actions():
            return False
        if row != "file":
            return True
        left, top, _, h = bounds(node)
        return left >= x + width and y <= top + h // 2 < y + height

    return app.find(name, matches)


def hit(app, command):
    target = command.get("target")
    if command["op"] == "version":
        label = " UTC   " + command["kind"] + ", "
        node = locate(app, lambda n: label in n and "Current" not in n)
    else:
        node = locate(app, target, command.get("row"))
    button = control(node)
    location = coords(button["rect"])
    context = command["op"] == "context"
    point(app.pointer, location, mod=command.get("modifier"), hover=context)
    if context:
        if X11:
            run("xdotool", "click", "3")
        else:
            for down in (1, 0):
                app.pointer.deliver(2, 273, down)
    return dict(button=button, point=location)


def text_field(node):
    return Atspi.Text.get_text(node, 0, -1)


def replace(node, value, commit=None):
    with clipboard_text(value):
        press("ctrl+a")
        press("ctrl+v")
        if commit:
            # A manual save/run belongs to this paste. Dispatch it before
            # taking a screenshot or waiting out the editor's debounce.
            press(commit)
        until("pasted text", lambda: text_field(node) == value)
        return text_field(node)


def save_as(app, pid, command, folder, seeds):
    def window():
        desktop = Atspi.get_desktop(0)
        for i in range(desktop.get_child_count()):
            peer = desktop.get_child_at_index(i)
            if peer and peer.get_process_id() == pid:
                for j in range(peer.get_child_count()):
                    child = peer.get_child_at_index(j)
                    if child and child.get_name() == "Save file":
                        return child

    dialog = until("system Save dialog", window)
    if X11:
        xid = run("xdotool", "search", "--onlyvisible", "--name", "^Save file$").splitlines()[0]
        # GTK puts its actions below the list on X11, where the chooser's
        # preferred height can exceed the private 860-pixel display.
        run("xdotool", "windowsize", xid, "1024", "700")
        run("xdotool", "windowfocus", xid)
    else:
        until("Wayland chooser focus", lambda: subprocess.run(
            ["swaymsg", "-q", f"[pid={pid}] focus"], capture_output=True, timeout=5,
        ).returncode == 0)

    def name_entry():
        return next((n for n in walk(dialog) if n.get_text_iface()
                     and n.get_state_set().contains(Atspi.StateType.EDITABLE) and text_field(n)), None)

    entry = until("suggested filename", name_entry)
    suggested = text_field(entry)
    frame = screenshot(folder / command["frame"])
    assert entry.grab_focus()
    output = seeds / command["name"]
    assert output.parent == seeds and not output.exists()
    # The portal owns this GTK field. Use its EditableText interface so the
    # private compositor does not have to transfer clipboard ownership
    # between two Wayland processes while a modal dialog has a seat grab.
    assert Atspi.EditableText.set_text_contents(entry, str(output))
    until("chosen export path", lambda: text_field(entry) == str(output))
    entered = text_field(entry)
    save = until("GTK Save", lambda: next((n for n in walk(dialog) if n.get_name() == "Save"
                 and n.get_action_iface() and n.get_n_actions()), None))
    action = save.get_name()
    assert save.do_action(0)
    until("save confirmation", lambda: output.is_file() and not window())
    app.focus()
    (folder / output.name).write_bytes(output.read_bytes())
    return dict(frame=frame, picker=dict(
        pid=pid, backend=Path(f"/proc/{pid}/exe").readlink().name, suggested=suggested,
        entered=entered, action=action, closed=not window(), sha256=digest(output),
    ))


def observe(app, command, folder):
    if "wait" in command:
        app.find(command["wait"])
    if "gone" in command:
        until("confirmation to clear", lambda: command["gone"] not in labels(app), 6)
    observed = time.monotonic_ns()
    if command.get("flush") or command.get("switch"):
        # Saving is asynchronous. Wait for its completion before recording
        # either side of a tab switch, particularly the final working copy.
        app.find("Saved locally")
    if "frame" in command and command["op"] != "export":
        frame = screenshot(folder / command["frame"])
    else:
        frame = None
    view = until("current controls", lambda: labels(app))
    fields = {}
    for name in (EDITOR, LINK, SEARCH):
        if name in view:
            node = app.find(name, lambda n: n.get_text_iface() is not None)
            fields[name] = dict(**editor_observation(node, False), focused=focused(node),
                                editable=node.get_state_set().contains(Atspi.StateType.EDITABLE))
    # Measure the actual rows. AT-SPI cache order can outlive a re-render.
    items = [control(locate(app, name)) for name in set(view) if SCRIPT.fullmatch(name)]
    items.sort(key=lambda item: item["rect"][1])
    source = control(locate(app, CSV, "file")) if "Toggle columns for " + CSV in view else None
    versions = [control(locate(app, name)) for name in view if " UTC   " in name]
    versions.sort(key=lambda item: item["rect"][1])
    return dict(observed=observed, view=view, fields=fields, items=items, source=source, versions=versions,
                state=state(), window=bounds(app.root.get_child_at_index(0)), frame=frame)


def act(app, command, folder, seeds, picker):
    op = command["op"]
    details = {}
    if op in ("click", "context", "version", "copy", "export"):
        if op == "copy":
            with clipboard_text("awaiting copy"):
                details["before"] = clipboard().decode()
                details.update(hit(app, command))
                def copied():
                    value = clipboard().decode()
                    return value if value and value != details["before"] else None

                app.shared = until("copied link", copied)
                details["copied"] = app.shared
        else:
            details.update(hit(app, command))
        if op == "export":
            details.update(save_as(app, picker, command, folder, seeds))
    elif op == "key":
        press(command["key"])
    elif op in ("paste", "paste-copy"):
        node = app.find(command["field"], focused)
        value = app.shared if op == "paste-copy" else command["text"]
        details["pasted"] = replace(node, value, command.get("commit"))
        if command.get("switch"):
            details["beforeSwitch"] = state()
            details["switch"] = hit(app, dict(op="click", target=command["switch"]))
        elif command["field"] == EDITOR:
            persisted("saved editor text", lambda s: active(s)["sql"] == value)
    elif op != "observe":
        raise ValueError("Unknown script operation " + op)
    time.sleep(0.16)
    return {**observe(app, command, folder), **details}


def exercise(header, procedure, seeds, folder, picker):
    log = folder / "input.log"
    log.write_text(json.dumps(header) + "\n")

    def emit(command, **data):
        with log.open("a", encoding="utf8") as stream:
            print(json.dumps(dict(ns=time.monotonic_ns(), command=command, **data), ensure_ascii=False), file=stream)

    app = None
    try:
        for step, command in enumerate(procedure["commands"]):
            op = command["op"]
            if op == "launch":
                files = [seeds / name for name in command["files"]]
                inputs = manifest(seeds)
                app = SqlApp(header["id"] + "-" + str(step), *files)
                app.focus()
                if files or step:
                    persisted("open documents", lambda s: s["tabs"])
                    app.find("●   DuckDB")
                else:
                    app.find("Get started")
                details = dict(
                    **installed_process(app.process, header, files), inputs=inputs, lock=locked(),
                    **observe(app, command, folder),
                )
            elif op == "quit":
                driver = mapped_driver(app.process)
                app.quit()
                details = dict(driver=driver, pid=app.process.pid, exit=app.process.returncode,
                               lock=locked(), owner=OWNER.exists(), state=state(), inputs=manifest(seeds),
                               workspace=digest(STATE), database=digest(FOLDER / "pondpilot.db"))
            else:
                details = act(app, command, folder, seeds, picker)
            emit(command, **details)
    except (AssertionError, GLib.Error, OSError, subprocess.SubprocessError, ValueError) as exc:
        print("  interrupted", header["id"], step, command, repr(exc))
        if app and app.process.poll() is None:
            with suppress(AssertionError, GLib.Error):
                print("  controls", [n[:100] for n in labels(app)][-70:])
        # A dialog may fail after its capture or after writing the SQL file.
        # Keep both as evidence of the failed action, with independent hashes.
        partial = {n: digest(folder / n) for n in (command.get("frame"), command.get("name"))
                   if n and (folder / n).is_file()}
        name = "interrupted.png" if (folder / "frame.png").exists() else "frame.png"
        emit(command, interrupted=str(exc) or type(exc).__name__, partial=partial,
             name=name, frame=screenshot(folder / name))
        kill_apps()


def main():
    assert __debug__ and Path(os.environ["XDG_STATE_HOME"]) == FOLDER.parent
    assert Path.home() == ROOT.parent / "Offline User's 100%" and ROOT.name == MODE + "-library"
    assert os.environ["AT_SPI_BUS_ADDRESS"] == "unix:path=/runtime/a11y.sock"
    assert os.environ["DBUS_SESSION_BUS_ADDRESS"] == "unix:path=/runtime/bus"
    assert not FOLDER.exists() and "LD_LIBRARY_PATH" not in os.environ
    headers = json.loads(REQUEST.read_bytes())[MODE]
    plan = json.loads(PLAN.read_bytes())
    assert list(headers) == list(plan) and plan
    SqlApp.pointer = None if X11 else WaylandPointer()
    Atspi.init()
    Atspi.set_timeout(1000, 1500)
    SqlApp.bus = Gio.DBusConnection.new_for_address_sync(
        os.environ["AT_SPI_BUS_ADDRESS"],
        Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT | Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION,
        None, None,
    )
    try:
        for case, procedure in plan.items():
            assert headers[case]["id"] == case and re.fullmatch(r"[a-f0-9]{16}", case)
            print("  observing", case, flush=True)
            if FOLDER.exists():
                FOLDER.rename(ROOT / ("prior-" + case))
            folder = Path("evidence") / case
            folder.mkdir(parents=True)
            seeds = ROOT / case
            seeds.mkdir()
            for name, text in procedure["files"].items():
                assert re.fullmatch(r"\w+\.csv", name)
                (seeds / name).write_bytes(text.encode())
            for cmd in procedure["commands"]:
                if "frame" in cmd:
                    assert re.fullmatch(r"[a-z0-9-]+\.png", cmd["frame"])
                if cmd["op"] == "export":
                    assert re.fullmatch(r"\w+\.sql", cmd["name"])
            saving = any(c["op"] == "export" for c in procedure["commands"])
            with chooser(seeds) if saving else nullcontext() as picker:
                exercise(headers[case], procedure, seeds, folder, picker)
    finally:
        kill_apps()
        SqlApp.bus.close_sync(None)
        Atspi.exit()
        if SqlApp.pointer:
            SqlApp.pointer.close()


if __name__ == "__main__":
    main()
