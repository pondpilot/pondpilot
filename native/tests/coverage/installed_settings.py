"""Observe installed settings through a private desktop, profile and loopback network."""

from contextlib import contextmanager
import ctypes
import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import re
import shutil
import ssl
import subprocess
import threading
import time
from unittest.mock import patch

from installed_evidence import MODE, REQUEST, installed_process, mapped_driver, screenshot
from installed_grid import WaylandPointer, bounds, coords, focused, point, press
from installed_sql import SqlApp, click, digest, labels
from workspace import (
    Atspi, EDITOR, FOLDER, OWNER, STATE, X11, clipboard_text,
    kill_apps, locked, persisted, run, until, workspace,
)
from gi.repository import Gio, GLib

ROOT = Path.cwd()
DATABASE = FOLDER / "pondpilot.db"
PLAN = Path("../settings.json")
LINKS = ROOT / "links"
RELEASES = "/repos/pondpilot/pondpilot/releases?per_page=20"
SCHEME = ["gsettings", "get", "org.gnome.desktop.interface", "color-scheme"]
FIELDS = (EDITOR, "Search settings", "Search or go to…", "Description", "Email for follow-up",
          "Trusted proxy URL", "Destination")
APP = (Path.home() / ".local/bin/pondpilot").resolve()
MESSAGES = []


def announced(event):
    MESSAGES.append(dict(ns=time.monotonic_ns(), source=event.source.app.bus_name, text=event.any_data))


def tools():
    # The machine's real URL handler, trust store, accounts and appearance are
    # unreachable. Only the installed app inherits this temporary helper.
    helpers = ROOT / "handlers"
    helpers.mkdir()
    handler = helpers / "xdg-open"
    handler.write_text('#!/bin/sh\nprintf "%s\\n" "$@" >> "$LINKS"\n')
    handler.chmod(0o700)
    key = ROOT / "loopback.key"
    cert = ROOT / "loopback.pem"
    run("openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
        "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1",
        "-keyout", key, "-out", cert)
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain(cert, key)
    key.unlink()
    return ctx, dict(PATH=str(helpers) + ":" + os.environ["PATH"], LINKS=str(LINKS),
                     CURL_CA_BUNDLE=str(cert), GSETTINGS_BACKEND="keyfile")


class Support(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def receive(self):
        length = int(self.headers.get("Content-Length", 0))
        assert 0 <= length <= 65536
        body = self.rfile.read(length).decode()
        # The environment and all data are synthetic. A credential header is
        # a hard failure even when its value would be empty.
        event = dict(ns=time.monotonic_ns(), method=self.command, path=self.path,
                     headers=sorted(name.lower() for name in self.headers),
                     contentType=self.headers.get("Content-Type"), host=self.headers.get("Host"),
                     accept=self.headers.get("Accept"), agent=self.headers.get("User-Agent"),
                     length=length, body=body, response=None)
        index = len(self.server.requests)
        self.server.requests.append(event)
        route = self.server.routes[index] if index < len(self.server.routes) else "unexpected"
        if route == "delay":
            self.server.release.wait(7)
        status = 200
        if route == "offline":
            status, data = 503, {"message": "Offline"}
        elif self.path == RELEASES:
            data = self.server.feed
        elif self.path.endswith("/health"):
            data = {"status": "ok"}
        elif self.path == "/reports":
            data = {"success": route in ("accept", "delay")}
        else:
            status, data = 404, {}
        content = json.dumps(data).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(content)))
        self.end_headers()
        try:
            self.wfile.write(content)
            self.wfile.flush()
            event["response"] = dict(ns=time.monotonic_ns(), status=status, data=data)
        except (ConnectionError, ssl.SSLError):
            event["closed"] = True

    do_POST = receive
    do_GET = receive


@contextmanager
def service(ctx, procedure):
    with ThreadingHTTPServer(("127.0.0.1", 0), Support) as server:
        server.socket = ctx.wrap_socket(server.socket, server_side=True)
        server.requests = []
        server.release = threading.Event()
        server.routes = procedure.get("routes", [])
        server.feed = procedure.get("feed")
        server.url = "https://127.0.0.1:" + str(server.server_port)
        thread = threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True)
        thread.start()
        try:
            yield server
        finally:
            server.release.set()
            server.shutdown()
            thread.join()


def inspect_database():
    # Read only a closed managed file with a separate connection. Keep this
    # reader inside the installation sandbox, using the shipped DuckDB C API.
    db = ctypes.CDLL(str(APP.parent.parent / "lib/libduckdb.so"))
    ptr = ctypes.c_void_p
    ref = ctypes.byref
    handle, connection = ptr(), ptr()
    result = ctypes.create_string_buffer(128)
    db.duckdb_open.argtypes = [ctypes.c_char_p, ctypes.POINTER(ptr)]
    db.duckdb_query.argtypes = [ptr, ctypes.c_char_p, ptr]
    db.duckdb_value_int64.argtypes = [ptr, ctypes.c_uint64, ctypes.c_uint64]
    db.duckdb_value_int64.restype = ctypes.c_int64
    assert DATABASE.is_file() and db.duckdb_open(os.fsencode(DATABASE), ref(handle)) == 0
    try:
        assert db.duckdb_connect(handle, ref(connection)) == 0
        try:
            def scalar(query):
                try:
                    assert db.duckdb_query(connection, query, result) == 0
                    return db.duckdb_value_int64(result, 0, 0)
                finally:
                    db.duckdb_destroy_result(result)

            tables = scalar(b"SELECT count(*) FROM duckdb_tables() WHERE NOT internal")
            prices = scalar(b"SELECT count(*) FROM duckdb_tables() WHERE table_name = 'prices'")
            return dict(tables=tables, prices=prices,
                        total=scalar(b"SELECT sum(multiplier) FROM main.prices") if prices else None)
        finally:
            db.duckdb_disconnect(ref(connection))
    finally:
        db.duckdb_close(ref(handle))


def saved_state():
    if not STATE.is_file():
        return None
    saved = workspace()

    def tab(t):
        info = t["info"]
        return dict(id=info["id"], name=info["name"], kind=info["kind"], sql=t["sql"],
                    endings=info["line_endings"], recent=str(info["recent"]),
                    versions=[{**v, "time": str(v["time"])} for v in info["versions"]],
                    rows=t["cache"]["rows"], headers=t["cache"]["headers"])

    return dict(tabs=[tab(t) for t in saved["tabs"]], closed=[tab(t) for t in saved["closed"]],
                sources=[[s["alias"], Path(s["path"]).name] for s in saved["sources"]],
                remotes=len(saved["remotes"]), folders=len(saved["folders"]),
                **{key: saved[key] for key in ("prefs", "active", "light", "system_theme", "onboarded",
                                              "seen_release", "proxy_url", "proxy_manual", "motherduck")})


def scheme():
    return run(*SCHEME).decode().strip().strip("'")


def change_scheme(value):
    assert value in ("default", "prefer-dark", "prefer-light")
    run("gsettings", "set", *SCHEME[2:], value)
    until("host preference", lambda: scheme() == value)


def observe(app, command):
    # The bridge can cache nodes from an old modal. Intersect the fresh
    # AT-SPI cache with current descendants, in their actual reading order.
    cache = app.bus.call_sync(
        app.root.app.bus_name, "/org/a11y/atspi/cache", "org.a11y.atspi.Cache",
        "GetItems", None, None, Gio.DBusCallFlags.NONE, 3000, None,
    )
    items = {item[0][1]: item for item in cache.unpack()[0]}
    view, focus, fields, switches, selected, disabled, headings = [], [], {}, {}, [], [], []
    dialogs = 0
    focus_box = None
    boxes, descriptions = {}, {}
    for node in app.live_nodes():
        item = items.get(node.path)
        if item is None:
            continue
        if item[7] == Atspi.Role.DIALOG:
            dialogs += 1
        name = item[6]
        if not name:
            continue
        view.append(name)
        if item[8]:
            descriptions[name] = item[8]

        def flag(state):
            return bool(item[9][int(state) // 32] & 1 << (int(state) % 32))

        state = Atspi.StateType
        if flag(state.FOCUSED):
            focus.append(name)
            focus_box = bounds(node)
        if flag(state.CHECKABLE):
            switches[name] = flag(state.CHECKED)
        if flag(state.SELECTED):
            selected.append(name)
        if not flag(state.ENABLED):
            disabled.append(name)
        if item[7] == Atspi.Role.HEADING:
            headings.append(name)
        if name in FIELDS and node.get_text_iface() is not None:
            node.clear_cache()
            fields[name] = Atspi.Text.get_text(node, 0, -1)
        for label in command.get("measure", []):
            if label not in boxes and (re.match(label, name) if label.startswith("^") else label == name):
                boxes[label] = bounds(node)
    context = GLib.MainContext.default()
    while context.pending():
        context.iteration(False)
    # Two quick keys announce two headings. Read them once none has arrived
    # for a while. Events are delivered only while the main context runs.
    count = -1
    for _ in range(10):
        if count == len(MESSAGES):
            break
        count = len(MESSAGES)
        time.sleep(0.12)
        while GLib.MainContext.default().iteration(False):
            pass
    announcements = [m for m in MESSAGES if m["source"] == app.root.app.bus_name]
    return dict(view=view, focus=focus, fields=fields, switches=switches, selected=selected,
                dialogs=dialogs, descriptions=descriptions, announcements=announcements, source=app.root.app.bus_name,
                window=bounds(app.root.get_child_at_index(0)), focusBox=focus_box,
                disabled=disabled, headings=headings, boxes=boxes)


def matches(target):
    if target.startswith("^"):
        return re.compile(target).match
    return target


def paste(app, field, text):
    node = app.find(field, lambda n: n.get_text_iface() is not None)
    if not focused(node):
        assert node.grab_focus()
    with clipboard_text(text):
        # The clipboard helper can briefly own the seat. Verify the window
        # and the field again before sending exactly one paste gesture.
        app.focus()
        node = app.find(field, focused)
        if X11:
            press("ctrl+a")
            press("ctrl+v")
        else:
            # Keep one virtual keyboard and keymap across Select All and Paste.
            run("wtype", "-M", "ctrl", "-k", "a", "-s", "50", "-k", "v", "-m", "ctrl")
        until("text in " + field, lambda: Atspi.Text.get_text(node, 0, -1) == text)
        return Atspi.Text.get_text(node, 0, -1)


def act(app, command, fixture, server, device):
    op = command["op"]
    target = command.get("target", "")
    details = {}
    if op == "click":
        details["target"] = click(app, matches(target))
    elif op == "point":
        node = app.find(matches(target), lambda n: n.get_action_iface() and n.get_n_actions())
        rect = bounds(node)
        position = coords(rect)
        details.update(target=node.get_name(), rect=rect, point=position)
        point(device, position)
    elif op == "focus":
        node = app.find(target, lambda n: n.get_state_set().contains(Atspi.StateType.FOCUSABLE))
        assert node.grab_focus()
        details["target"] = app.find(target, focused).get_name()
    elif op == "keys":
        for key in command["keys"]:
            press(key)
    elif op == "paste":
        text = command["text"].replace("$origin", server.url).replace("$folder", str(fixture))
        details["pasted"] = paste(app, command["field"], text)
    elif op == "scheme":
        change_scheme(command["value"])
        time.sleep(0.65)
    elif op == "release":
        server.release.set()
        until("receiver reply", lambda: server.requests and server.requests[-1]["response"])
        time.sleep(0.5)
    elif op == "reset":
        before = digest(OWNER)
        details["target"] = click(app, target)
        until("new workspace owner", lambda: OWNER.exists() and digest(OWNER) != before)
        app.focus()
        app.root = until("new accessible root", lambda: next(app.nodes(), None))
        details.update(owner=before, replacement=digest(OWNER), lock=locked(),
                       journals=[p.name for p in FOLDER.glob("*.reset")])
    else:
        raise ValueError("Unknown settings input " + op)
    return details


def fresh(case, procedure):
    if FOLDER.exists():
        FOLDER.rename(ROOT / ("prior-" + case))
    LINKS.unlink(missing_ok=True)
    fixture = ROOT / case
    fixture.mkdir()
    for name, text in procedure["files"].items():
        assert re.fullmatch(r"[\w -]+\.(sql|csv)", name)
        (fixture / name).write_bytes(text.encode())
    if procedure.get("managed"):
        FOLDER.mkdir(mode=0o700, parents=True)
        shutil.copyfile("rates.duckdb", DATABASE)
        other = fixture / "unrelated"
        other.mkdir(mode=0o700)
        shutil.copyfile("service0.duckdb", other / "pondpilot.db")
        (other / "workspace.json").write_text(json.dumps(dict(
            version=1, tabs=[dict(path="", sql="SELECT 99", info=dict(id=1, name="Other"))])))
    return fixture


def protection(fixture, files):
    other = fixture / "unrelated"
    return dict(inputs={p.name: digest(p) for p in files},
                other={p.name: digest(p) for p in sorted(other.glob("*"))},
                archives={p.name: digest(p) for p in fixture.glob("*.zip")})


def saved_strings():
    # Record the synthetic workspace's keys and text. Only the independent
    # host knows which words must never occur in the saved documents.
    values = set()

    def collect(item):
        if isinstance(item, dict):
            values.update(item)
            for value in item.values():
                collect(value)
        elif isinstance(item, list):
            for value in item:
                collect(value)
        elif isinstance(item, str) and item:
            values.add(item)

    for path in FOLDER.glob("*.json"):
        collect(json.loads(path.read_bytes()))
    return sorted(values)


def record(header, procedure, ctx, env, device):
    case = header["id"]
    folder = Path("evidence") / case
    folder.mkdir(parents=True)
    log = folder / "input.log"
    log.write_text(json.dumps(header) + "\n", encoding="utf8")

    def event(command, **data):
        with log.open("a", encoding="utf8") as stream:
            print(json.dumps(dict(ns=time.monotonic_ns(), command=command, **data),
                             ensure_ascii=False), file=stream)

    fixture = fresh(case, procedure)
    files = [fixture / name for name in procedure["files"]]
    output = fixture / "queries.zip"
    config = fixture / "config"
    config.mkdir()
    app = None
    with service(ctx, procedure) as server, patch.dict(
        os.environ, {**env, "XDG_CONFIG_HOME": str(config), "POND_RELEASES_API": server.url,
                     "POND_BUG_REPORT_PROXY_URL": server.url + "/reports" if procedure.get("report") else ""}
    ):
        try:
            for step, command in enumerate(procedure["commands"]):
                MESSAGES.clear()
                op = command["op"]
                if op == "launch":
                    initial = not step
                    if command.get("seed"):
                        # Simulate an upgrade in the profile produced by a
                        # clean first launch. The installed code is unchanged.
                        assert app.process.poll() == 0 and not locked()
                        saved = workspace()
                        saved["seen_release"] = command["seed"]
                        STATE.write_text(json.dumps(saved))
                    paths = files if initial else []
                    protection_before = protection(fixture, files)
                    database = inspect_database() if procedure.get("managed") else None
                    app = SqlApp(case + "-" + str(step), *paths)
                    app.focus()
                    app.find(matches(command["wait"]))
                    persisted("workspace opened", lambda s: s["tabs"] and
                              (not paths or any(t["info"]["kind"] == "script" for t in s["tabs"])))
                    data = dict(**installed_process(app.process, header, paths),
                                lock=locked(), origin=server.url, protected=protection_before, audit=database)
                elif op == "quit":
                    driver = mapped_driver(app.process)
                    app.quit()
                    database = inspect_database() if procedure.get("managed") else None
                    data = dict(pid=app.process.pid, exit=app.process.returncode, lock=locked(), driver=driver,
                                workspace=digest(STATE), database=digest(DATABASE), audit=database,
                                protected=protection(fixture, files))
                else:
                    data = act(app, command, fixture, server, device)
                if command.get("requests"):
                    until("receipt", lambda: len(server.requests) >= command["requests"], timeout=6)
                if op != "quit":
                    if command.get("wait"):
                        app.find(matches(command["wait"]))
                    if command.get("save"):
                        # Wait for the autosave, not just a repaint.
                        time.sleep(0.45)
                        if "Saving…" in labels(app):
                            until("saved workspace", lambda: "Saving…" not in labels(app))
                    time.sleep(0.12)
                    if command.get("frame"):
                        data["frame"] = screenshot(folder / command["frame"])
                    data.update(observe(app, command))
                if command.get("archive"):
                    until("completed ZIP", output.is_file)
                    shutil.copyfile(output, folder / "queries.zip")
                    data["archive"] = digest(output)
                data.update(state=saved_state(), requests=server.requests,
                            links=LINKS.read_text().splitlines() if LINKS.exists() else [],
                            scheme=scheme(), dbBytes=DATABASE.stat().st_size if DATABASE.exists() else 0)
                if "report" in procedure:
                    data["stored"] = saved_strings()
                event(command, **data)
        except (AssertionError, GLib.Error, OSError, subprocess.SubprocessError, ValueError) as exc:
            print("  interrupted", case, step, command, repr(exc))
            if app and app.process.poll() is None:
                print("  controls", [n[:95] for n in labels(app)][-70:])
            name = "interrupted.png" if (folder / "frame.png").exists() else "frame.png"
            extra = {f.name: digest(f) for f in folder.iterdir() if f != log}
            event(command, interrupted=str(exc) or type(exc).__name__, name=name,
                  frame=screenshot(folder / name), partial=extra)
            kill_apps()


def main():
    assert __debug__ and Path(os.environ["XDG_STATE_HOME"]) == FOLDER.parent
    assert Path.home() == ROOT.parent / "Offline User's 100%" and ROOT.name == MODE + "-settings"
    assert os.environ["AT_SPI_BUS_ADDRESS"] == "unix:path=/runtime/a11y.sock"
    assert os.environ["DBUS_SESSION_BUS_ADDRESS"] == "unix:path=/runtime/bus"
    assert not FOLDER.exists() and "LD_LIBRARY_PATH" not in os.environ
    assert len(Path("/proc/net/route").read_text().splitlines()) == 1
    headers = json.loads(REQUEST.read_bytes())[MODE]
    plan = json.loads(PLAN.read_bytes())
    assert list(headers) == list(plan) and plan
    ctx, env = tools()
    device = None if X11 else WaylandPointer()
    Atspi.init()
    Atspi.set_timeout(1000, 1500)
    SqlApp.bus = Gio.DBusConnection.new_for_address_sync(
        os.environ["AT_SPI_BUS_ADDRESS"],
        Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT | Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION,
        None, None,
    )
    listener = Atspi.EventListener.new(announced)
    assert listener.register("object:announcement")
    try:
        for case, procedure in plan.items():
            assert headers[case]["id"] == case and re.fullmatch(r"[a-z0-9][a-z0-9.-]+", case)
            print("  observing", case, flush=True)
            record(headers[case], procedure, ctx, env, device)
    finally:
        kill_apps()
        listener.deregister("object:announcement")
        SqlApp.bus.close_sync(None)
        Atspi.exit()
        if device:
            device.close()


if __name__ == "__main__":
    main()
