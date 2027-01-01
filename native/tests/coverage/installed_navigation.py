"""Record live controls, input, and saved documents from the isolated installed desktop."""

import base64
from contextlib import contextmanager, suppress
import fcntl
import io
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import time

from gi.repository import Gio, GLib
from PIL import Image, ImageGrab

from installed_evidence import MODE, REQUEST, installed_process, mapped_driver, screenshot
from installed_grid import SAMPLE, WaylandPointer, bounds, coords, focused, point, press, spill
from installed_sql import SqlApp, digest, editor_observation, labels
from navigation_sources import chooser
from workspace import (
    Atspi, EDITOR, FOLDER, STATE, X11, active, clipboard_text, kill_apps, locked,
    persisted, run, until, walk, workspace,
)

ROOT = Path.cwd()
PLAN = Path("../navigation.json")
SEARCH = ("Search or go to…", "Search queries", "Search data sources", "Search keyboard shortcuts")
LINKS = ROOT / "links"
DESKTOP = {
    "motion": ("org.gnome.desktop.interface", "enable-animations"),
    "contrast": ("org.gnome.desktop.a11y.interface", "high-contrast"),
    "scale": ("org.gnome.desktop.interface", "text-scaling-factor"),
}


def preferences(settings):
    assert set(settings) == set(DESKTOP)
    for key, value in settings.items():
        run("gsettings", "set", *DESKTOP[key], json.dumps(value))
    return {k: json.loads(run("gsettings", "get", *path)) for k, path in DESKTOP.items()}


class ScreenReader:
    """Read Orca's own speech output on the same private AT-SPI bus.

    This logs the utterances before audio synthesis. The sandbox has no
    access to a real seat, sound server, or the user's Orca configuration.
    """

    def __init__(self):
        self.process = None
        self.launcher = None
        self.debug = ROOT / "reader.log"
        self.offset = 0

    def start(self):
        prefix = Path("/opt/pond-orca/usr")
        entry = prefix / "bin/orca"
        if not entry.exists():
            return dict(available=False, reason="Orca package tree unavailable")
        modules = prefix / "lib" / f"python{sys.version_info.major}.{sys.version_info.minor}" / "site-packages"
        env = dict(
            os.environ, LD_LIBRARY_PATH=str(prefix / "lib"), PYTHONPATH=str(modules),
            PATH=f"{prefix}/bin:{os.environ['PATH']}",
            XDG_DATA_DIRS=f"{prefix}/share:/usr/share", GI_TYPELIB_PATH=str(prefix / "lib/girepository-1.0"),
            GSETTINGS_SCHEMA_DIR=str(prefix / "share/glib-2.0/schemas"), SPEECHD_ADDRESS="unix_socket:/runtime/speech.sock",
            XDG_DATA_HOME=str(ROOT / "reader-data"), XDG_CACHE_HOME=str(ROOT / "reader-cache"),
        )
        command = [sys.executable, "-B", entry]
        self.debug.unlink(missing_ok=True)
        try:
            version = subprocess.check_output([*command, "--version"], env=env, timeout=12, text=True).strip()
            # The private session has no service activation. Orca queries
            # org.a11y.Status on it even with AT_SPI_BUS_ADDRESS set to the
            # registry shared by the installed app and the observer.
            launcher = next(p for p in (Path("/usr/lib/at-spi-bus-launcher"),
                                        Path("/usr/libexec/at-spi-bus-launcher")) if p.exists())
            with (ROOT / "reader-errors.log").open("wb") as stream:
                self.launcher = subprocess.Popen([launcher], stdout=stream, stderr=stream)
                run("gdbus", "wait", "--session", "--timeout", "4", "org.a11y.Bus")
                self.process = subprocess.Popen([*command, "--debug", "--debug-file", self.debug],
                                                env=env, stdout=stream, stderr=stream)
            until("Orca event loop", lambda: self.process.poll() is not None or
                  (self.debug.exists() and "ORCA: Starting Atspi main event loop" in self.debug.read_text()), 15)
            assert self.process.poll() is None, "Orca exited during startup"
            assert Path(f"/proc/{self.process.pid}/exe").samefile(sys.executable)
            return dict(available=True, pid=self.process.pid, version=version, binary=digest(entry),
                        presenter=digest(modules / "orca/speech_presenter.py"))
        except (AssertionError, OSError, StopIteration, subprocess.SubprocessError) as exc:
            log = ROOT / "reader-errors.log"
            diagnostic = log.read_text(errors="replace")[-500:] if log.exists() else ""
            self.stop()
            return dict(available=False, reason=f"{exc} {diagnostic}".strip())

    def read(self):
        if self.process is None or self.process.poll() is not None:
            return dict(readerPid=None, speech=[])
        with self.debug.open(encoding="utf8", errors="replace") as stream:
            stream.seek(self.offset)
            lines = stream.read()
            self.offset = stream.tell()
        utterances = re.findall(r"^\d\d:\d\d:\d\d\.\d+ - SPEECH OUTPUT: '([^\n]*)'(?=\{|$)", lines, re.M)
        return dict(readerPid=self.process.pid, speech=utterances)

    def stop(self):
        for process in (self.process, self.launcher):
            if process is None or process.poll() is not None:
                continue
            process.terminate()
            try:
                process.wait(5)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()


@contextmanager
def private_preferences(folder, procedure):
    if not any("desktop" in command for command in procedure["commands"]):
        yield
        return
    previous = {k: os.environ.get(k) for k in ("GSETTINGS_BACKEND", "XDG_CONFIG_HOME")}
    os.environ.update(GSETTINGS_BACKEND="keyfile", XDG_CONFIG_HOME=str(ROOT / ("config-" + folder.name)))
    try:
        yield
    finally:
        for key, value in previous.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value


def saved_tab(tab):
    info = tab["info"]
    result = {k: info[k] for k in ("id", "name", "kind", "preview", "binding", "object", "caret", "anchor")}
    result.update(
        sql=tab["sql"], language=info.get("language", ""), recent=str(info["recent"]), runs=sum(v["kind"] == "run" for v in info["versions"]),
        cache={k: tab["cache"][k] for k in ("headers", "rows", "total")},
    )
    if info["kind"] == "comparison":
        result["comparison"] = {k: info["comparison"][k] for k in ("left", "right", "query_a", "query_b")}
        result["comparison"]["available"] = info["comparison"]["summary"]["available"]
    return result


def state():
    if not STATE.is_file():
        return None
    s = workspace()
    return dict(
        active=s["active"], tabs=[saved_tab(t) for t in s["tabs"]], closed=[saved_tab(t) for t in s["closed"]],
        sources=[dict(alias=x["alias"], file=Path(x["path"]).name, sheet=x["sheet"],
                      folder=Path(x["folder"]).name, recent=str(x["recent"])) for x in s["sources"]],
        folders=[Path(x).name for x in s["folders"]],
        tableAccess={name: str(timestamp) for name, timestamp in s["table_access"].items()},
        remoteCount=len(s["remotes"]), sidebar=s["sidebar"], prefs=s["prefs"],
        onboarded=s["onboarded"], seenRelease=s["seen_release"],
    )


def fixture_hashes(folder):
    return {str(p.relative_to(folder)): digest(p) for p in sorted(folder.rglob("*")) if p.is_file()}


def fixtures(folder, files):
    folder.mkdir()
    for name, data in files.items():
        assert re.fullmatch(r"[\w. /'-]+", name) and ".." not in name and not name.startswith("/")
        file = folder / name
        file.parent.mkdir(parents=True, exist_ok=True)
        if isinstance(data, str):
            file.write_text(data, encoding="utf8")
        elif data == {"from": "rates.duckdb"}:
            shutil.copyfile(ROOT / data["from"], file)
        else:
            assert name == "book.xlsx"
            file.write_bytes(base64.b64decode(data["base64"], validate=True))


def initial_library(documents):
    # Build only the pre-launch library. No test edits a running workspace
    # or rewrites timestamps after a visit. Ties model unopened queries.
    assert not FOLDER.exists()
    FOLDER.mkdir(parents=True)
    entries = [dict(path="", sql=text, info=dict(id=i, name=name, kind="script", recent=0))
               for i, (name, text) in enumerate(documents.items(), 1)]
    saved = dict(version=1, onboarded=True, managed_catalog="pondpilot", tabs=[], closed=entries,
                 next_id=len(entries) + 1)
    STATE.write_text(json.dumps(saved, separators=(",", ":"), ensure_ascii=False))
    return digest(STATE)


@contextmanager
def portal(folder, procedure):
    if not any("picker" in cmd for cmd in procedure["commands"]):
        yield None
        return
    directory = folder / "pick"
    directory.mkdir(exist_ok=True)
    config = ROOT / "chooser-config"
    if config.exists():
        config.rename(ROOT / ("chooser-" + folder.name))
    with chooser(directory) as pid:
        # Inspect only FileChooser.OpenFile requests on this install's
        # isolated bus. Keep exported window handles out of the trace.
        bus = Gio.DBusConnection.new_for_address_sync(
            os.environ["DBUS_SESSION_BUS_ADDRESS"],
            Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT | Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION,
            None, None,
        )
        requests = []

        def record_call(_bus, message, incoming, _data):
            if incoming and message.get_interface() == "org.freedesktop.portal.FileChooser" and message.get_member() == "OpenFile":
                parent, title, opts = message.get_body().unpack()
                requests.append((message.get_sender(), parent, title, opts))
                return None
            return message

        token = bus.add_filter(record_call, None)
        try:
            rule = "type='method_call',interface='org.freedesktop.portal.FileChooser',member='OpenFile',eavesdrop='true'"
            bus.call_sync(
                "org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus", "AddMatch",
                GLib.Variant("(s)", (rule,)), None, Gio.DBusCallFlags.NONE, 3000, None,
            )
            yield pid, bus, requests, directory
        finally:
            bus.remove_filter(token)
            bus.close_sync(None)


def picker_window(pid):
    desktop = Atspi.get_desktop(0)
    for i in range(desktop.get_child_count()):
        app = desktop.get_child_at_index(i)
        if app and app.get_process_id() == pid:
            for j in range(app.get_child_count()):
                child = app.get_child_at_index(j)
                if child and child.get_name() in ("Add data files", "Add folder", "Import queries"):
                    return child


def respond(app, picker, request, folder):
    pid, bus, calls, directory = picker
    dialog = until("installed GTK chooser", lambda: picker_window(pid), 6)
    sender, parent, title, opts = until("FileChooser request", lambda: calls.pop(0) if calls else None, 4)
    owner = bus.call_sync(
        "org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus", "GetConnectionUnixProcessID",
        GLib.Variant("(s)", (sender,)), None, Gio.DBusCallFlags.NONE, 3000, None,
    ).unpack()[0]
    if X11:
        xid = run("xdotool", "search", "--onlyvisible", "--name", "^" + dialog.get_name() + "$").splitlines()[0]
        run("xdotool", "windowfocus", xid)
        main = run("xdotool", "search", "--all", "--pid", str(app.process.pid), "--name", "^PondPilot$")
        parented = parent in {f"x11:{int(x):x}" for x in main.splitlines()}
    else:
        parented = parent.startswith("wayland:") and len(parent) > len("wayland:")
        # Sway can keep keyboard focus on the blocked parent until the
        # chooser has mapped, even after GTK exposes it to AT-SPI.
        until("Wayland file chooser focus", lambda: subprocess.run(
            ["swaymsg", "-q", f"[pid={pid}] focus"], capture_output=True, timeout=5,
        ).returncode == 0)
    response = request["response"]
    names = {"private.csv"} if response == "deny" else {p.name for p in directory.iterdir()}

    def entries():
        visible = {n.get_name(): n for n in walk(dialog) if n.get_name() in names}
        return visible if set(visible) == names else None

    rows = until("picker directory", entries, 6) if names else {}
    result = dict(
        pid=pid, owner=owner, backend=Path(f"/proc/{pid}/exe").readlink().name, parented=parented,
        title=title, dialog=dialog.get_name(), directory=opts.get("directory", False),
        multiple=opts.get("multiple", False), rows=sorted(rows), selected=[],
    )
    name = request["frame"]
    assert re.fullmatch(r"[a-z0-9-]+\.png", name) and not (folder / name).exists()
    if response == "approved":
        # Use the chooser's own folder navigation after the previous denial.
        location = rows["approved"]
        assert location.grab_focus()
        press("Return")
        directory = directory / "approved"
        names = {p.name for p in directory.iterdir()}
        rows = until("contents of permitted folder", entries, 6)
        result.update(location=directory.name, rows=sorted(rows))
    cancel = response == "cancel"
    if not cancel:
        assert response in ("all", "folder", "approved", "deny") and rows
        # GTK's filename is nested in an icon/name cell. Select the table
        # rows explicitly, then require AT-SPI to report every selection.
        assert next(iter(rows.values())).grab_focus()
        for item in rows.values():
            table = item.get_parent()
            while table and not table.get_table_iface():
                item, table = table, table.get_parent()
            assert table
            row = table.get_row_at_index(item.get_index_in_parent())
            assert row >= 0
            table.add_row_selection(row)

        def selected():
            for node in rows.values():
                node.clear_cache()
            return sorted(n for n, node in rows.items() if node.get_state_set().contains(Atspi.StateType.SELECTED))

        until("selected chooser rows", lambda: len(selected()) == len(rows))
        result["selected"] = selected()
    actions = ("Cancel",) if cancel else ("Select", "Open")
    button = until("file chooser action", lambda: next((n for n in walk(dialog)
                   if n.get_name() in actions and n.get_action_iface() and n.get_n_actions()), None))
    result["frame"] = screenshot(folder / name)
    result["action"] = button.get_name()
    # Revoke directory search permission after selection. Both the private
    # test user and PondPilot must actually lose access to the chosen path.
    if response == "deny":
        original = directory.stat().st_mode
        directory.chmod(0)
    try:
        if response == "deny":
            try:
                (directory / "private.csv").stat()
            except PermissionError as exc:
                result.update(refused=Path(exc.filename).name, error=exc.strerror)
            else:
                raise AssertionError("Selected path remained accessible")
        assert button.do_action(0)
        until("chooser closed", lambda: not picker_window(pid), 6)
        if X11:
            # GTK can drop the accessible before X unmaps the window. A
            # focused parent can still lose the next click to that window.
            def unmapped():
                visible = run("xdotool", "search", "--onlyvisible", "--name", ".*").splitlines()
                return xid not in visible and any(window in visible for window in main.splitlines())

            until("file chooser unmapped", unmapped, 6)
        app.focus()
        if response == "deny":
            error = app.find(lambda n: n.startswith("Cannot read "))
            result.update(visible=error.get_name(), notice=error.get_description())
    finally:
        if response == "deny":
            directory.chmod(original)
    result["closed"] = not picker_window(pid)
    return result


def open_files(app, folder):
    handles = []
    for fd in Path(f"/proc/{app.process.pid}/fd").iterdir():
        try:
            path = fd.readlink()
        except FileNotFoundError:
            continue
        if path.is_relative_to(folder) or ".db.tmp/" in str(path):
            handles.append(path.name)
    return sorted(handles)


def control(node):
    node.clear_cache()
    states = node.get_state_set()
    return dict(
        name=node.get_name(), role=node.get_role_name(), rect=bounds(node),
        selected=states.contains(Atspi.StateType.SELECTED), focused=states.contains(Atspi.StateType.FOCUSED),
        checked=states.contains(Atspi.StateType.CHECKED),
    )


def find_button(app, name, index, region=None):
    def choose():
        names = app.snapshot()
        choices = [n for n in app.live_nodes() if names.get(n.path) == name
                   and n.get_name() == name and n.get_action_iface() and n.get_n_actions()]
        if region:
            top = bounds(app.root.get_child_at_index(0))[1]
            choices = [n for n in choices if (bounds(n)[1] - top < 100) == (region == "tab")]
        if len(choices) > 1:
            choices.sort(key=lambda n: bounds(n)[1::-1])
        if len(choices) > index:
            return choices[index]

    return until(f"button {name} [{index}]", choose, 6)


def live_view(app):
    # GetItems also lists detached pages. Crossing a redraw between the cache
    # and the live collection can otherwise leave a partial window consisting
    # of just the title bar. Retry that transition without refocusing the app.
    items = app.bus.call_sync(
        app.root.app.bus_name, "/org/a11y/atspi/cache", "org.a11y.atspi.Cache",
        "GetItems", None, None, Gio.DBusCallFlags.NONE, 3000, None,
    ).unpack()[0]
    cache = {item[0][1]: item for item in items}
    nodes = app.live_nodes()
    if any(n.path not in cache for n in nodes):
        return None
    return [(n, cache[n.path]) for n in nodes]


def inspect(app, command, folder, seeds):
    if command.get("objects"):
        app.find("●   DuckDB", lambda n: n.get_description() == command["objects"])
    if command.get("wait"):
        app.find(command["wait"])
    if command.get("flush") and "Saving…" in labels(app):
        # Autosave is asynchronous and can lag the UI by several frames,
        # particularly while the compositor is painting a new tab.
        until("workspace write finished", lambda: "Saving…" not in labels(app))
    frame = None
    if "frame" in command:
        name = command["frame"]
        assert re.fullmatch(r"[a-z0-9-]+\.png", name) and not (folder / name).exists()
        frame = screenshot(folder / name)
    nodes = until("coherent live accessibility tree", lambda: live_view(app))
    # Collection order can differ from screen order as virtual list items
    # are reused. Keep the actual button bounds for position comparisons.
    spotlight = any(item[6] in SEARCH for _, item in nodes)
    view, controls, fields = [], [], {}
    dialogs = 0
    for node, item in nodes:
        if item and item[7] == Atspi.Role.DIALOG:
            dialogs += 1
        if not item or not item[6]:
            continue
        name = item[6]
        view.append(name)
        flags = item[9][0]
        if (flags & ((1 << Atspi.StateType.FOCUSED) | (1 << Atspi.StateType.SELECTED))
                or spotlight and item[7] == Atspi.Role.BUTTON
                or item[7] == Atspi.Role.BUTTON and name.startswith("Move ")
                or name == EDITOR or name in SEARCH or name in command.get("measure", [])):
            # Use the name, role and state from this same live snapshot.
            # Clearing and refetching every node makes the observation span
            # multiple frames and can outlast a five-second status message
            # while two queries and the software compositor are busy.
            c = dict(
                name=name, role=Atspi.role_get_name(Atspi.Role(item[7])), rect=bounds(node),
                selected=bool(flags & (1 << Atspi.StateType.SELECTED)),
                focused=bool(flags & (1 << Atspi.StateType.FOCUSED)),
                checked=bool(flags & (1 << Atspi.StateType.CHECKED)),
            )
            if spotlight and c["selected"] and node.get_child_count():
                c["visible"] = node.get_child_at_index(0).get_name()
            controls.append(c)
            if (name == EDITOR or name in SEARCH or c["focused"]) and node.get_text_iface():
                fields[name] = editor_observation(node, False)
    context = GLib.MainContext.default()
    while context.pending():
        context.iteration(False)
    notices, app.notices = app.notices, []
    return dict(
        view=view, controls=controls, fields=fields, state=state(), frame=frame,
        announcements=notices, dialogs=dialogs,
        window=bounds(app.root.get_child_at_index(0)), handles=open_files(app, seeds), spill=spill(),
        links=LINKS.read_text().splitlines() if LINKS.exists() else [],
    )


def gesture(app, command):
    node = find_button(app, command["target"], command.get("index", 0), command.get("region"))
    button = control(node)
    start = coords(button["rect"])
    if command["op"] == "action":
        assert node.do_action(0)
        return dict(button=button)
    point(app.pointer, start)
    if command["op"] == "double":
        point(app.pointer, start)
    return dict(button=button, point=start)


def move(app, command, folder):
    op = command["op"]
    node = app.find(command["target"])
    target = control(node)
    x, y, w, h = target["rect"]
    start = coords(target["rect"])
    details = dict(button=target)
    if op == "pan":
        # One notch of the horizontal wheel is one column.
        point(app.pointer, start, hover=True)
        if X11:
            run("xdotool", "click", "7")
        else:
            app.pointer.deliver(3, 1, 15 * 256)
    elif op == "wheel":
        if command["target"] == "Scroll Spotlight results":
            start[0] -= 60
        point(app.pointer, start, hover=True)
        delta = command["delta"]
        if X11:
            run("xdotool", "click", "--repeat", str(abs(delta)), "--delay", "55", "5" if delta > 0 else "4")
        else:
            for _ in range(abs(delta)):
                app.pointer.deliver(3, 0, (15 * 256 * (1 if delta > 0 else -1)) & 0xffffffff)
                time.sleep(0.05)
    elif op in ("map", "point"):
        if op == "map":
            start = [x + w - 18, y + h * 3 // 4]
        point(app.pointer, start)
    elif op == "context":
        point(app.pointer, start, hover=True)
        if X11:
            run("xdotool", "click", "3")
        else:
            for down in (1, 0):
                app.pointer.deliver(2, 273, down)
    else:
        if "to" in command:
            stop = control(app.find(command["to"]))
            end = coords(stop["rect"])
            details["to"] = stop
        else:
            end = [c + d for c, d in zip(start, command["by"], strict=True)]
        details["end"] = end
        if op == "drag":
            point(app.pointer, start, end)
        else:
            assert op == "abort"
            point(app.pointer, start, hover=True)
            if X11:
                run("xdotool", "mousedown", "1")
            else:
                app.pointer.button(True)
            try:
                time.sleep(0.06)
                point(app.pointer, end, hover=True)
                # The host checks the actual drop indicator while the button
                # is held, before Escape and the subsequent stale release.
                details["dragging"] = screenshot(folder / "dragging.png")
                if X11:
                    # xdotool --clearmodifiers also releases held mouse buttons.
                    # That would commit the drop before delivering Escape.
                    run("xdotool", "key", "Escape")
                else:
                    press("Escape")
                app.find(EDITOR, focused)
            finally:
                if X11:
                    run("xdotool", "mouseup", "1")
                else:
                    app.pointer.button(False)
    return dict(**details, point=start)


def traverse(app, command):
    # Every transition comes from the keyboard. A cycle or a trapped editor
    # is a failure. Never force focus to satisfy an expected outcome.
    path = []
    for _ in range(65):
        press(command["key"])
        time.sleep(0.055)
        items = app.bus.call_sync(
            app.root.app.bus_name, "/org/a11y/atspi/cache", "org.a11y.atspi.Cache",
            "GetItems", None, None, Gio.DBusCallFlags.NONE, 3000, None,
        ).unpack()[0]
        hits = {item[0][1] for item in items if item[9][0] & 1 << Atspi.StateType.FOCUSED}
        focused_node = next((node for node in app.live_nodes() if node.path in hits), None)
        if focused_node is None:
            continue
        item = control(focused_node)
        path.append(item)
        if re.match(command["seek"], item["name"]):
            break
        if item["name"] == EDITOR or path.count(item) >= 3:
            break
    return dict(traversed=path)


def motion(app, command, folder):
    x, y, w, h = bounds(app.find(EDITOR, focused))
    assert w > 0 and h > 0

    def capture():
        if X11:
            return ImageGrab.grab(bbox=(x, y, x + w, y + h), xdisplay=os.environ["DISPLAY"]).convert("RGB")
        image = run("grim", "-t", "ppm", "-g", f"{x},{y} {w}x{h}", "-")
        return Image.open(io.BytesIO(image)).convert("RGB")

    # Keep PNG compression out of the interval being measured.
    shots = [(time.monotonic_ns(), capture())]
    started = time.monotonic_ns()
    press(command["key"])
    for _ in range(8):
        shots.append((time.monotonic_ns(), capture()))
        time.sleep(0.025)
    time.sleep(0.18)
    shots.append((time.monotonic_ns(), capture()))
    frames = []
    for i, (stamp, image) in enumerate(shots):
        name = f"{command['sample']}-{i}.png"
        assert re.fullmatch(r"[a-z0-9-]+\.png", name) and not (folder / name).exists()
        image.save(folder / name)
        frames.append(dict(ns=stamp, name=name, sha256=digest(folder / name)))
    return dict(samples=frames, keyNs=started)


def apply(app, command, picker, folder):
    op = command["op"]
    details = {}
    if op in ("click", "action", "double"):
        details = gesture(app, command)
    elif op in ("drag", "abort", "wheel", "pan", "map", "point", "context"):
        details = move(app, command, folder)
    elif op == "traverse":
        details = traverse(app, command)
    elif op == "sample":
        details = motion(app, command, folder)
    elif op == "key":
        press(command["key"], command.get("repeat", 1))
    elif op == "paste":
        field = command["field"]
        node = app.find(field, focused)
        details["focus"] = control(node)
        with clipboard_text(command["text"]):
            if not command.get("append"):
                press("ctrl+a")
            press("ctrl+v")
            until("text input", lambda: Atspi.Text.get_text(node, 0, -1).endswith(command["text"]), 5)
            details["pasted"] = Atspi.Text.get_text(node, 0, -1)
    elif op == "window":
        w, h = command["size"]
        if X11:
            run("xdotool", "windowsize", run("xdotool", "getwindowfocus").strip(), str(w), str(h))
        else:
            run("swaymsg", "-q", f"[pid={app.process.pid}] floating enable, "
                f"resize set width {w} px height {h} px, move position 0 0")
    elif op != "observe":
        raise ValueError(f"Unknown navigation input {op}")
    if "picker" in command:
        details["picker"] = respond(app, picker, command["picker"], folder)
    # Dispatch, painting and persistence run on separate schedules. Never
    # give focus to an editor or search field just to make the next key work.
    if command.get("flush") == "sql":
        text = Atspi.Text.get_text(app.find(EDITOR), 0, -1)
        persisted("document saved", lambda s: active(s)["sql"] == text)
    elif command.get("flush") == "grid":
        app.find(lambda n: n.startswith("Result grid."))
        persisted("preview saved", lambda s: active(s)["cache"]["headers"])
    elif command.get("flush") == "done":
        until("completion of query", lambda: "Query running" not in labels(app), 65)
        app.find(lambda n: n.startswith("Result grid."))
        persisted("finished query", lambda s: active(s)["cache"]["headers"])
    time.sleep(0.48 if command.get("flush") or op == "window" else 0.16)
    return details


def record(header, procedure):
    case = header["id"]
    folder = Path("evidence") / case
    folder.mkdir(parents=True)
    log = folder / "input.log"
    log.write_text(json.dumps(header) + "\n")

    def event(command, **data):
        with log.open("a", encoding="utf8") as stream:
            print(json.dumps(dict(ns=time.monotonic_ns(), command=command, **data), ensure_ascii=False), file=stream)

    if FOLDER.exists():
        FOLDER.rename(ROOT / ("prior-" + case))
    LINKS.unlink(missing_ok=True)
    seeds = ROOT / case
    fixtures(seeds, procedure["files"])
    with private_preferences(seeds, procedure), portal(seeds, procedure) as picker:
        exercise(header, procedure, seeds, folder, picker, event)


def reopened(app):
    # The main window installs a new AT-SPI root in the same process. Never
    # use controls from the old view.
    until("recovered workspace", lambda: locked() and (FOLDER / "workspace.owner").is_file())
    app.focus()
    app.root = until("reopened AT-SPI root", lambda: next(app.nodes(), None))


def exercise(header, procedure, seeds, folder, picker, event):
    case = header["id"]
    app = None
    listener = None
    held = None
    reader = None
    try:
        for step, command in enumerate(procedure["commands"]):
            committed = set(folder.glob("*.png"))
            op = command["op"]
            desk = preferences(command["desktop"]) if "desktop" in command else None
            if op == "launch":
                files = [seeds / name for name in command["files"]]
                inputs = fixture_hashes(seeds)
                sample = digest(SAMPLE)
                seed = initial_library(command["closed"]) if "closed" in command else None
                if command.get("blocked"):
                    held = (FOLDER / "workspace.lock").open("rb")
                    fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
                if command.get("reader"):
                    reader = ScreenReader()
                    started = reader.start()
                if case == "nav.notification":
                    # Bound the two concurrent SQL jobs to the host's first
                    # two available CPUs. DuckDB sizes its pool at startup.
                    available = os.sched_getaffinity(0)
                    try:
                        os.sched_setaffinity(0, sorted(available)[:2])
                        app = SqlApp(f"{case}-{step}", *files)
                    finally:
                        os.sched_setaffinity(0, available)
                else:
                    app = SqlApp(f"{case}-{step}", *files)
                if held:
                    # It waits ten seconds for an answer before it opens a window.
                    until("a window without an answer", lambda: next(app.nodes(), None), 25)
                app.notices = []
                if command.get("listen"):
                    def announcement(ev, *_):
                        if ev.source and ev.source.app.bus_name == app.root.app.bus_name:
                            app.notices.append(str(ev.any_data))

                    listener = Atspi.EventListener.new(announcement)
                    assert listener.register("object:announcement")
                app.focus()
                if step or files or seed:
                    persisted("workspace", lambda s: s["tabs"] and "prefs" in s)
                    if not held:
                        # Restored tabs can mount before the async DuckDB
                        # connection is ready to service keyboard commands.
                        app.find("●   DuckDB")
                else:
                    app.find("Get started")
                data = dict(
                    **installed_process(app.process, header, files), inputs=inputs, sample=sample, lock=locked(), seed=seed,
                    **inspect(app, command, folder, seeds),
                )
                if reader:
                    data["reader"] = started
            elif op == "unlock":
                assert held and locked()
                held.close()
                held = None
                reopened(app)
                data = dict(pid=app.process.pid, lock=locked(), workspace=digest(STATE),
                            **inspect(app, command, folder, seeds))
            elif op == "quit":
                if listener:
                    listener.deregister("object:announcement")
                    listener = None
                driver = mapped_driver(app.process)
                app.quit()
                data = dict(
                    pid=app.process.pid, driver=driver, exit=app.process.returncode, lock=locked(), state=state(),
                    workspace=digest(STATE), database=digest(FOLDER / "pondpilot.db"),
                    inputs=fixture_hashes(seeds), sample=digest(SAMPLE),
                    links=LINKS.read_text().splitlines() if LINKS.exists() else [],
                )
            else:
                data = apply(app, command, picker, folder)
                data.update(inspect(app, command, folder, seeds))
            if held:
                data.update(workspace=digest(STATE), lock=locked())
            if desk:
                data["desktop"] = desk
            if reader:
                data.update(reader.read())
                if op == "quit":
                    reader.stop()
                    reader = None
            if picker:
                data["pending"] = len(picker[2])
            event(command, **data)
    except (AssertionError, GLib.Error, OSError, subprocess.SubprocessError, ValueError) as exc:
        print("  interrupted", case, step, str(command)[:120], repr(exc))
        if app and app.process.poll() is None:
            with suppress(AssertionError, GLib.Error):
                print("  controls", [n[:110] for n in labels(app)][-70:])
        # A screenshot (or part of a motion series) may already have been
        # written before the next AT-SPI call failed. Preserve those bytes
        # separately from the failure screenshot, never as completed input.
        partial = {p.name: digest(p) for p in folder.glob("*.png") if p not in committed}
        name = "interrupted.png" if (folder / "frame.png").exists() else "frame.png"
        event(command, interrupted=str(exc) or type(exc).__name__, name=name,
              frame=screenshot(folder / name), partial=partial)
        kill_apps()
    finally:
        if reader:
            reader.stop()
        if held:
            held.close()
        if listener:
            listener.deregister("object:announcement")


def main():
    assert __debug__ and Path(os.environ["XDG_STATE_HOME"]) == FOLDER.parent
    assert Path.home() == ROOT.parent / "Offline User's 100%" and ROOT.name == MODE + "-navigation"
    assert os.environ["AT_SPI_BUS_ADDRESS"] == "unix:path=/runtime/a11y.sock"
    assert os.environ["DBUS_SESSION_BUS_ADDRESS"] == "unix:path=/runtime/bus"
    assert not FOLDER.exists() and "LD_LIBRARY_PATH" not in os.environ
    headers = json.loads(REQUEST.read_bytes())[MODE]
    plan = json.loads(PLAN.read_bytes())
    assert list(headers) == list(plan) and plan
    # This sandbox has no browser or network. Record every argument handed
    # to the desktop in place of opening a link on the user's machine.
    commands = ROOT / "commands"
    commands.mkdir()
    recorder = commands / "xdg-open"
    recorder.write_text('#!/bin/sh\nprintf "%s\\n" "$@" >> "$PWD/links"\n')
    recorder.chmod(0o755)
    os.environ["PATH"] = str(commands) + ":" + os.environ["PATH"]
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
            assert headers[case]["id"] == case and re.fullmatch(r"[a-z0-9][a-z0-9.-]+", case)
            print("  observing", case, flush=True)
            record(headers[case], procedure)
    finally:
        kill_apps()
        SqlApp.bus.close_sync(None)
        Atspi.exit()
        if SqlApp.pointer:
            SqlApp.pointer.close()


if __name__ == "__main__":
    main()
