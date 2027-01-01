"""Exercise the installed SQL editor on private displays. Only fixture inputs come in."""

import base64
import ctypes
import hashlib
import json
import os
import re
import select
import shutil
import subprocess
import sys
import time
from contextlib import ExitStack, suppress
from pathlib import Path

# A second, isolated launch has no writable system selection. Reject only
# the X11 ownership request, or omit only the clipboard manager from the
# Wayland registry. The installed editor and clipboard peer stay unmodified.
NO_SELECTION = r"""
#define _GNU_SOURCE
#include <dlfcn.h>
#include <stdio.h>
#include <string.h>
#include <wayland-client.h>
#include <xcb/xcb.h>

xcb_void_cookie_t xcb_set_selection_owner_checked(xcb_connection_t *connection,
        xcb_window_t owner, xcb_atom_t selection, xcb_timestamp_t time) {
    __typeof__(&xcb_set_selection_owner_checked) next =
        dlsym(RTLD_NEXT, "xcb_set_selection_owner_checked");
    if (owner != XCB_WINDOW_NONE) {
        fputs("editor test: rejecting selection ownership\n", stderr);
        selection = XCB_ATOM_NONE; // The server returns BadAtom to xcb_request_check.
    }
    return next(connection, owner, selection, time);
}

static struct wl_registry_listener original, filtered;

static void announce(void *data, struct wl_registry *registry, uint32_t name,
                     const char *interface, uint32_t version) {
    if (!strcmp(interface, "wl_data_device_manager")) {
        fputs("editor test: clipboard manager unavailable\n", stderr);
        return;
    }
    original.global(data, registry, name, interface, version);
}

int wl_proxy_add_listener(struct wl_proxy *proxy, void (**listener)(void), void *data) {
    __typeof__(&wl_proxy_add_listener) next = dlsym(RTLD_NEXT, "wl_proxy_add_listener");
    if (!original.global && !strcmp(wl_proxy_get_class(proxy), "wl_registry")) {
        memcpy(&original, listener, sizeof(original));
        filtered = original;
        filtered.global = announce;
        listener = (void (**)(void))&filtered;
    }
    return next(proxy, listener, data);
}
"""


def prepare(work, cli):
    cases = json.loads((work / "request.json").read_bytes())["x11"]
    if "editor.clipboard" in cases:
        subprocess.run(
            [
                "cc",
                "-shared",
                "-fPIC",
                "-Wall",
                "-Werror",
                "-x",
                "c",
                "-",
                "-o",
                work / "no-selection.so",
                "-ldl",
                "-lwayland-client",
            ],
            input=NO_SELECTION,
            text=True,
            check=True,
            timeout=30,
        )
    if "library.transfer" not in cases:
        return
    # The source stays outside the destination workspace. Only an explicit
    # import can open its copy, and the CLI is absent from the desktop.
    source = work / "web-export"
    source.mkdir()
    (source / "sales.csv").write_text("id,amount\n2,91\n1,17\n3,5\n")
    sql = """CREATE TABLE locations AS SELECT * FROM
        (VALUES (1, 'Zürich'), (2, 'London')) AS places(id, city);
    """
    subprocess.run(
        [cli, "-no-agent", "-no-init", "-batch", "-bail", source / "catalogue.duckdb"],
        input=sql,
        text=True,
        cwd=source,
        check=True,
        timeout=30,
        env={"HOME": str(source), "TMPDIR": str(work / "tmp"), "PATH": "/usr/bin:/bin"},
    )


if __name__ == "__main__" and sys.argv[1:2] == ["--prepare"]:
    prepare(Path(sys.argv[2]), sys.argv[3])
    sys.exit(0)


# Import the desktop drivers only within the private session.
from gi.repository import Gio, GLib  # noqa: E402
from installed_evidence import (  # noqa: E402
    MODE,
    REQUEST,
    installed_process,
    mapped_driver,
    screenshot,
)
from installed_grid import (  # noqa: E402
    WaylandPointer,
    bounds,
    coords,
    focused,
    paste_into_editor,
    point,
    press,
)
from installed_sql import SqlApp, click, digest, editor_observation, labels  # noqa: E402
from workspace import (  # noqa: E402
    EDITOR,
    FOLDER,
    STATE,
    X11,
    Atspi,
    active,
    clipboard_text,
    kill_apps,
    locked,
    persisted,
    run,
    until,
    workspace,
)

ROOT = Path.cwd()
PLAN = Path("../editor.json")
FORMAT_NOTICE = re.compile(
    r"SQL formatted|Selection formatted|Empty SQL query|Unsupported named "
    r"parameter|Unclosed .+|Unmatched .+|Mismatched .+|Formatting would .+"
)


def document(text):
    # The full content still crosses the live accessibility bus. Keep only
    # bounded excerpts and its hash in the action log for large documents.
    if len(text) < 16384:
        return text
    raw = text.encode()
    return {
        "bytes": len(raw),
        "sha256": hashlib.sha256(raw).hexdigest(),
        "head": text[:60],
        "tail": text[-60:],
    }


def memory(app):
    status = Path(f"/proc/{app.process.pid}/status").read_text()
    return {k: int(n) * 1024 for k, n in re.findall(r"^(VmRSS|VmHWM):\s*(\d+) kB$", status, re.MULTILINE)}


def replace_document(app, text, *, interrupt=None):
    field = app.find(EDITOR, focused)
    with clipboard_text(text):
        if interrupt is not None:
            # Resolve the editor and take clipboard ownership before observing
            # the live status. Only the replacement keystrokes should follow it.
            interrupt["pending"] = app.find("Checking SQL…").get_name()
            interrupt["observed"] = time.monotonic_ns()
        press("ctrl+a")
        start = time.monotonic_ns()
        press("ctrl+v")
        raw = until(
            "paste of large document",
            lambda: (
                Atspi.Text.get_text(field, 0, -1)
                if Atspi.Text.get_character_count(field) == len(text)
                else None
            ),
        )
        if raw != text:
            until("fresh editor bytes", lambda: Atspi.Text.get_text(field, 0, -1) == text)
        return {"begin": start, "end": time.monotonic_ns(), "payload": document(text), "memory": memory(app)}


def measured_input(app, command):
    field = app.find(EDITOR, focused)
    samples = []
    for key in command["keys"]:
        begin = time.monotonic_ns()
        offset = Atspi.Text.get_caret_offset(field)
        press(key)
        until("visible caret movement", lambda before=offset: Atspi.Text.get_caret_offset(field) != before)
        samples.append(
            {
                "begin": begin,
                "end": time.monotonic_ns(),
                "before": offset,
                "after": Atspi.Text.get_caret_offset(field),
            }
        )
    return {"samples": samples, "memory": memory(app)}


def aim(app, command):
    x, y, width, height = rect = bounds(app.find(EDITOR))

    def screen(p):
        a, b = p
        return [x + (width if a < 0 else 0) + a, y + (height if b < 0 else 0) + b]

    start = screen(command["start"])
    end = screen(command["end"]) if command.get("end") else None
    begin = time.monotonic_ns()
    if command.get("pan"):
        point(app.pointer, start, hover=True)
        direction = command["pan"]
        if X11:
            run("xdotool", "click", "--repeat", "4", "6" if direction < 0 else "7")
        else:
            for _ in range(4):
                app.pointer.deliver(3, 1, (direction * 10 * 256) & 0xFFFFFFFF)
    else:
        point(app.pointer, start, end)
    time.sleep(0.08)
    current = app.find(EDITOR)
    return {
        "bounds": rect,
        "start": start,
        "finish": end,
        "begin": begin,
        "end": time.monotonic_ns(),
        "offset": Atspi.Text.get_caret_offset(current),
        "memory": memory(app),
    }


def tab(tab):
    info = tab["info"]
    versions = [{**v, "time": str(v["time"]), "content": document(v["content"])} for v in info["versions"]]
    return {
        "id": info["id"],
        "name": info["name"],
        "kind": info["kind"],
        "binding": info["binding"],
        "withheld": info["withheld"],
        "sql": document(tab["sql"]),
        "recent": str(info["recent"]),
        "versions": versions,
        "headers": tab["cache"]["headers"],
        "rows": tab["cache"]["rows"],
    }


def state():
    if not STATE.is_file():
        return None
    saved = workspace()
    return {
        "tabs": [tab(t) for t in saved["tabs"]],
        "closed": [tab(t) for t in saved["closed"]],
        "active": saved["active"],
        "sources": [[src["alias"], src["path"]] for src in saved["sources"]],
        "current": saved["prefs"]["run_current"],
        "prefs": saved["prefs"],
    }


def clipboard(html=False):
    if X11:
        getter = ["xclip", "-selection", "clipboard", "-out"]
        if html:
            getter += ["-target", "text/html"]
    else:
        getter = ["wl-paste", "--no-newline", "--type", "text/html" if html else "text/plain;charset=utf-8"]
    return run(*getter, check=False).decode()


def inspect(app, command):
    if command.get("wait"):
        app.find(command["wait"])
        # Deletion updates the live history before the debounced workspace write.
        # Read the saved versions only once the status bar acknowledges the save.
        if command.get("target") == "Delete version":
            app.find("Saved locally")
    if command.get("settle"):
        time.sleep(command["settle"] / 1000)
    if command.get("frame"):
        # Delay the observation until the compositor has also rendered the change.
        frame = screenshot(app.pending_frame)
    else:
        frame = None
    # A redraw may retire an accessible between GetItems and a property
    # read. Refresh the observation without sending the input a second time.
    return until("editor accessibility snapshot", lambda: read_view(app, command, frame))


def read_view(app, command, frame):
    cache = app.snapshot(include_unnamed=True)
    nodes = app.live_nodes()
    if not nodes or any(node.path not in cache for node in nodes):
        return None
    names = [cache[node.path] for node in nodes if cache[node.path]]
    if command.get("wait") and command["wait"] not in names:
        return None
    editor = None
    if EDITOR in names:
        field = app.find(EDITOR)
        editor = dict(**editor_observation(field, False), focused=focused(field), rect=bounds(field))
        editor["text"] = document(editor["text"])
    observed = {"view": names, "editor": editor, "state": state(), "frame": frame}
    if "Filter statements, prefix with : to group" in names:
        observed["symbols"] = [
            node.get_description()
            for node in nodes
            if re.search(r"    Statement \d+$", cache.get(node.path, ""))
        ]
    if command.get("preview"):
        boxes = {}
        selected = []
        switches = {}
        for label in (
            "Light",
            "Regular",
            "SemiBold",
            "Bold",
            "SELECT",
            "FROM",
            "LIMIT",
            "Format on run",
            "Minimap",
            "Wrap lines",
        ):
            field = app.find(label)
            field.clear_cache()
            flags = field.get_state_set()
            boxes[label] = bounds(field)
            if flags.contains(Atspi.StateType.SELECTED):
                selected.append(label)
            if flags.contains(Atspi.StateType.CHECKABLE):
                switches[label] = flags.contains(Atspi.StateType.CHECKED)
        observed.update(boxes=boxes, selected=selected, switches=switches)
    return observed


def history_version(app, command):
    label = " UTC   " + command["kind"] + ", "

    def item():
        return app.find(lambda name: label in name and "Current" not in name)

    target = item()
    before = bounds(target)
    if command.get("oldest"):
        # The list is newest-first. A hidden AT-SPI row is not yet a
        # clickable target. Use the real scroll input on the private seat.
        recent = app.find(lambda n: " UTC   " in n and " ·  Current" in n)
        point(app.pointer, coords(bounds(recent)), hover=True)
        if X11:
            run("xdotool", "click", "--repeat", "1500", "--delay", "2", "5")
        else:
            for _ in range(12):
                app.pointer.deliver(3, 0, 1500 * 256)
                time.sleep(0.04)
        until("historical row visible", lambda: 0 < coords(bounds(item()))[1] < 1440)
        target = item()
    name = target.get_name()
    rect = bounds(target)
    assert target.do_action(0)

    def selected():
        row = item()
        row.clear_cache()
        return row.get_state_set().contains(Atspi.StateType.SELECTED)

    until("active history row " + name, selected)
    return {"target": name, "rect": rect, "initial": before, "selected": True}


def diagnostic(app, index):
    view = labels(app)
    counter = next((name for name in view if re.fullmatch(rf"{index} of [0-9]+", name)), None)
    if not counter or not any(name.startswith("Diagnostic ") for name in view):
        return None
    editor = editor_observation(app.find(EDITOR, focused), False)
    return int(counter.rsplit(" ", 1)[1]), {"view": view, "editor": editor}


def diagnostics(app):
    markers = []
    count = 1
    while len(markers) < count:
        app.find(EDITOR, focused)
        press("alt+F8")
        index = len(markers) + 1
        total, marker = until(f"diagnostic {index}", lambda i=index: diagnostic(app, i))
        assert 1 <= total <= 128 and (not markers or total == count)
        count = total
        markers.append(marker)
    return markers


class Transfer:
    def __init__(self, procedure, peers):
        from installed_sql import IMPORT, FileWatch

        self.origin = ROOT.parent / "web-export"
        self.dest = IMPORT
        self.dest.mkdir()
        self.names = ("sales.csv", "catalogue.duckdb")
        self.originals = self.hashes(self.origin)
        for name in self.names:
            shutil.copyfile(self.origin / name, self.dest / name)
        self.copies = self.hashes(self.dest)
        self.archive = ROOT / "queries.zip"
        self.archive.write_bytes(base64.b64decode(procedure["zip"], validate=True))
        # Observe even transient opens before the user authorizes a path.
        self.watch = FileWatch()
        self.profile = Path.home() / ".config/chromium/Default/IndexedDB"
        self.profile.mkdir(parents=True, exist_ok=True)
        (self.profile / "probe").write_text("untouched")
        # Keep profile events on a separate descriptor so approval of a
        # source directory cannot be mistaken for a profile directory scan.
        libc = ctypes.CDLL(None, use_errno=True)
        self.profile_fd = libc.inotify_init1(os.O_NONBLOCK | os.O_CLOEXEC)
        assert self.profile_fd >= 0
        peers.callback(os.close, self.profile_fd)
        peers.callback(self.close)
        for directory in (self.profile, self.profile.parent, self.profile.parent.parent):
            assert libc.inotify_add_watch(self.profile_fd, os.fsencode(directory), 0x323) >= 0

    def close(self):
        if self.watch:
            self.watch.finish()

    def hashes(self, directory):
        return {name: digest(directory / name) for name in self.names}

    def start(self):
        return {
            "originals": self.originals,
            "copies": self.copies,
            "archive": digest(self.archive),
            "zip": base64.b64encode(self.archive.read_bytes()).decode(),
        }

    def finish(self):
        scanned = bool(select.select([self.profile_fd], [], [], 0)[0])
        return {
            "originals": self.hashes(self.origin),
            "copies": self.hashes(self.dest),
            "archive": digest(self.archive),
            "profile": scanned,
        }

    def open(self, app, command):
        name = command["name"]
        assert name in (*self.names, "queries.zip")
        if name == "queries.zip":
            path = self.archive
            target = click(app, "Import SQL or ZIP")
        else:
            path = self.dest / name
            click(app, "Add data source")
            target = click(app, "Open by path")
        app.edit(str(path), "File or folder path")
        node = app.find("File or folder path", lambda n: n.get_text_iface() is not None)
        assert Atspi.Text.get_text(node, 0, -1) == str(path)
        action = click(app, command["answer"])
        if name == "queries.zip":
            app.find("Imported 2 scripts")
            persisted("transferred scripts", lambda s: len(s["tabs"]) == 2)
        elif action == "Open":
            persisted(
                "approved file registration",
                lambda s: any(source["path"] == str(path) for source in s["sources"]),
            )
        else:
            app.find(EDITOR)
        result = {"dialog": target, "answer": action, "path": str(path)}
        if action == "Cancel":
            result["denied"] = self.watch.finish()
            self.watch = None
        return result


def act(app, command, peers):
    op = command["op"]
    details = {}
    if command.get("flush") == "rules":
        previous_rules = workspace()["prefs"]["disabled"]
    if command.get("flush") == "preferences":
        previous = workspace()["prefs"]
        # Wait for the whole gesture. Saving a large script can outlive
        # several repeat keys and briefly publish an intermediate zoom.
        target = {name: previous[name] for name in ("font_size", "wrap", "minimap")}
        option = command.get("target")
        if option == "Minimap":
            target["minimap"] = not target["minimap"]
        elif option == "Run current by default":
            target["run_current"] = not previous["run_current"]
        elif option == "Format on run":
            target["format_on_run"] = not previous["format_on_run"]
        elif option in ("Errors only", "Errors & Warnings", "All"):
            target["severity"] = ("Errors only", "Errors & Warnings", "All").index(option)
        for key in command.get("keys", []):
            if key == "ctrl+0":
                target["font_size"] = 14
            if key in ("ctrl+minus", "ctrl+equal"):
                target["font_size"] += 1 if key == "ctrl+equal" else -1
            if key == "alt+z":
                target["wrap"] = not target["wrap"]
        desired = target
    if op == "transfer":
        details.update(app.transfer.open(app, command))
    elif op == "load":
        details.update(replace_document(app, app.payloads[command["source"]]))
    elif op == "race":
        details.update(replace_document(app, app.payloads[command["source"]]))
        details["revision"] = replace_document(app, command["revision"], interrupt=details)
    elif op == "timed":
        details.update(measured_input(app, command))
    elif op == "aim":
        details.update(aim(app, command))
    elif op == "window":
        width, height = command["size"]
        if X11:
            run(
                "xdotool",
                "windowsize",
                run("xdotool", "getwindowfocus").strip().decode(),
                str(width),
                str(height),
            )
        else:
            run(
                "swaymsg",
                "-q",
                f"[pid={app.process.pid}] floating enable, "
                f"resize set width {width} px height {height} px, move position 0 0",
            )
        time.sleep(0.4)
        details["window"] = bounds(app.root.get_child_at_index(0))
    elif op == "paste":
        if command.get("flush") == "auto":
            # Wait out the one-second minimum between history entries before editing.
            time.sleep(1.05)
        field = command.get("field", EDITOR)
        node = app.find(field, lambda n: n.get_text_iface() is not None)
        assert node.grab_focus()
        node = app.find(field, focused)
        with clipboard_text(command["text"]):
            press("ctrl+a")
            press("ctrl+v")
            if command.get("commit"):
                # Dispatch as one edit gesture before inspecting the UI. Waiting
                # for a screen capture here would race the 300 ms autosave.
                press(command["commit"])
            until("pasted text", lambda: Atspi.Text.get_text(node, 0, -1) == command["text"])
            details["pasted"] = Atspi.Text.get_text(node, 0, -1)
        if command.get("commit"):
            persisted(
                "saved edit",
                lambda s: (
                    active(s)["sql"] == command["text"]
                    and active(s)["info"]["versions"]
                    and active(s)["info"]["versions"][-1]["content"] == command["text"]
                ),
            )
    elif op == "provider":
        from installed_clipboard import desktop_peer, peer_window

        path = app.seeds / "clipboard.txt"
        path.write_text(command["text"])
        if command["denied"]:
            path.chmod(0)
        app.owner, app.audit = peers.enter_context(
            desktop_peer(app.seeds.name + "-owner", "../clip-owner", path)
        )
        peer_window(app.owner, "Clipboard provider", 240, 80, 1030, 45)
        press("c")
        until("external clipboard owner", lambda: "owned" in app.audit())
        app.focus()
        assert app.find(EDITOR).grab_focus()
        app.find(EDITOR, focused)
        details.update(pid=app.owner.pid, audit=app.audit(), mode=path.stat().st_mode & 0o777)
    elif op == "cut-unavailable":
        app.find(EDITOR, focused)
        with clipboard_text("prior clipboard"):
            details["before"] = clipboard()
            press("ctrl+x")
            app.find(command["wait"])
            details["after"] = clipboard()
        log = Path(app.label + ".log").read_text()
        details["fault"] = [line for line in log.splitlines() if line.startswith("editor test:")]
    elif op == "paste-lines":
        path = app.seeds / "clipboard.txt"
        if command.get("allow"):
            path.chmod(0o600)
        before = len(app.audit())
        press("ctrl+v")
        until("clipboard request", lambda: len(app.audit()) > before)
        if command.get("allow"):
            details["clipboard"] = clipboard()
        details.update(pid=app.owner.pid, audit=app.audit(), mode=path.stat().st_mode & 0o777)
    elif op == "compose":
        app.find(EDITOR, focused)
        if command.get("begin"):
            run("fcitx5-remote", "-s", "mozc")
            until("Japanese input engine", lambda: run("fcitx5-remote", "-n").strip() == b"mozc")
            time.sleep(0.35)
        assert app.ime.poll() is None
        details.update(pid=app.ime.pid, engine=run("fcitx5-remote", "-n").decode().strip())
        details["modules"] = sorted(
            {
                Path(line.split()[-1]).name
                for line in Path(f"/proc/{app.ime.pid}/maps").read_text().splitlines()
                if "/fcitx5/" in line
            }
        )
        for key in command["keys"]:
            press(key)
            time.sleep(0.08)
        if command.get("end"):
            run("fcitx5-remote", "-s", "keyboard-us")
    elif op == "accept":
        details["sent"] = "Tab" if "Resize suggestions" in labels(app) else "Escape"
        press(details["sent"])
    elif op == "type":
        from installed import type_text

        app.find(EDITOR, focused)
        type_text(command["text"])
    elif op == "keys":
        if command.get("focus"):
            assert app.find(EDITOR).grab_focus()
            app.find(EDITOR, focused)
        for key in command["keys"]:
            press(key)
    elif op == "click":
        target = command["target"]
        details["target"] = click(app, target)
        if target == "Format":
            app.find(FORMAT_NOTICE.fullmatch)
        elif target == "Get started":
            # The guide can appear before the first workspace write completes.
            persisted("completed onboarding", lambda s: s["onboarded"])
    elif op == "save-file":
        node = app.find("Destination", lambda n: n.get_text_iface() is not None)
        details["proposed"] = Atspi.Text.get_text(node, 0, -1)
        assert re.fullmatch(r"[\w-]+\.(sql|zip)", command["name"])
        out = app.seeds / command["name"]
        assert not out.exists()
        app.edit(str(out), "Destination")
        details["action"] = click(app, "Save")
        until("saved query file", out.is_file)
        assert out.stat().st_size < 65536 and not out.is_symlink()
        details["output"] = digest(out)
        details["bytes"] = base64.b64encode(out.read_bytes()).decode()
    elif op == "open-file":
        assert re.fullmatch(r"[\w-]+/[\w-]+\.(sql|zip)", command["name"])
        file = app.seeds / command["name"]
        file.parent.mkdir(exist_ok=True)
        content = base64.b64decode(command["bytes"], validate=True)
        file.write_bytes(content)
        details["before"] = digest(file)
        details["button"] = click(app, "Import SQL or ZIP")
        app.edit(str(file), "File or folder path")
        details["action"] = click(app, "Open")
        if command.get("wait"):
            app.find(command["wait"])
        details["after"] = digest(file)
        details["files"] = sorted(str(f.relative_to(app.seeds)) for f in app.seeds.rglob("*") if f.is_file())
    elif op == "point":
        node = app.find(command["target"], lambda n: n.get_action_iface() and n.get_n_actions())
        details["target"] = node.get_name()
        details["rect"] = bounds(node)
        details["point"] = coords(details["rect"])
        point(app.pointer, details["point"], mod=command.get("mod"))
    elif op == "cancel":
        with clipboard_text("clipboard unchanged"):
            details["before"] = clipboard()
            details["target"] = click(app, command["target"])
            app.find(EDITOR)
            details["after"] = clipboard()
    elif op == "burst":
        if command.get("pause"):
            time.sleep(command["pause"] / 1000)
        editor = app.find(EDITOR, focused)
        before = Atspi.Text.get_text(editor, 0, -1)
        details["begin"] = time.monotonic_ns()
        press(command["key"], repeat=3)
        details["end"] = time.monotonic_ns()
        after = before + command["key"] * 3
        until("typing burst", lambda: Atspi.Text.get_text(editor, 0, -1) == after)
        persisted("debounced edit", lambda s: active(s)["sql"] == after)
        details["flush"] = time.monotonic_ns()
    elif op == "version":
        details.update(history_version(app, command))
    elif op == "diagnostics":
        details["markers"] = diagnostics(app)
    elif op == "run":
        previous = active(workspace())["info"]["recent"]
        names = labels(app)
        primary = next(n for n in ("Run all", "Run selection", "Run current") if n in names)
        details["buttons"] = {name: bounds(app.find(name)) for name in (primary, "Run options")}
        details["begin"] = time.monotonic_ns()
        details["target"] = click(app, command["target"])
        persisted(
            "executed script",
            lambda s: active(s)["info"]["recent"] != previous and active(s)["cache"]["rows"],
        )
        app.find(lambda name: name.startswith("Result grid."))
        details["end"] = time.monotonic_ns()
        details["memory"] = memory(app)
    elif op == "copy":
        with clipboard_text("no copy yet"):
            details["before"] = clipboard()
            if command.get("target"):
                node = app.find(command["target"], lambda n: n.get_action_iface() and n.get_n_actions())
                details["target"] = node.get_name()
                details["rect"] = bounds(node)
                details["point"] = coords(details["rect"])
                point(app.pointer, details["point"])
            else:
                press(command["key"])
            until("new clipboard content", lambda: clipboard() != details["before"])
            details["plain"] = clipboard()
            if command.get("syntax") or command.get("rich"):
                details["html"] = clipboard(True)
            if command.get("rich"):
                details["pasted"] = paste_into_editor().decode()
                app.focus()
    else:
        raise ValueError("Unknown editor operation " + op)
    if command.get("flush"):
        before = command["flush"]
        if before == "preferences":
            persisted(
                "editor preferences",
                lambda s: all(s["prefs"][name] == value for name, value in desired.items()),
            )
        elif before == "rules":
            # The editor updates its diagnostics before the preference reaches disk.
            persisted("lint rule change", lambda s: s["prefs"]["disabled"] != previous_rules)
        elif before == "binding":
            persisted("data alias", lambda s: active(s)["info"]["binding"] == command["target"])
        elif before == "sql":
            sql = Atspi.Text.get_text(app.find(EDITOR), 0, -1)
            persisted("current text", lambda s: active(s)["sql"] == sql)
        elif before == "auto":
            sql = Atspi.Text.get_text(app.find(EDITOR), 0, -1)
            persisted(
                "auto version",
                lambda s: (
                    active(s)["info"]["versions"] and active(s)["info"]["versions"][-1]["content"] == sql
                ),
            )
        elif before == "tab":
            persisted("tab switch", lambda s: active(s)["info"]["name"] == command["name"])
    if command.get("prefs"):
        # The settings page repaints before autosave publishes the change.
        persisted(
            "changed preferences",
            lambda s: all(s["prefs"][name] == value for name, value in command["prefs"].items()),
        )
    if command.get("readClipboard"):
        details["clipboard"] = clipboard()
    # A control action can return one frame before the accessible tree updates.
    time.sleep(0.14)
    return dict(**details, **inspect(app, command))


def old_history(fixture):
    # This is an input workspace for restart coverage. Preserve the actual
    # in-app prior save and identify both files before starting the new PID.
    assert not locked()
    previous = digest(STATE)
    saved = workspace()
    versions = active(saved)["info"]["versions"]
    if fixture == "yesterday":
        versions[0]["time"] -= 86400 * 10**9
    else:
        assert fixture == "retention" and len(versions) == 1
        current = versions[0]
        entries = []
        for i in range(503):
            label = {0: "First release", 1: "Obsolete", 2: "Second release"}.get(i, "")
            sql = f"SELECT {i} AS value"
            entries.append(
                dict(
                    current,
                    time=current["time"] - (503 - i) * 3600 * 10**9,
                    name=label,
                    kind="named" if label else "manual",
                    content=sql,
                    lines=1,
                    characters=len(sql),
                )
            )
        versions[:0] = entries
    STATE.write_text(json.dumps(saved, ensure_ascii=False), encoding="utf8")
    return {"previous": previous, "fixture": digest(STATE), "state": state()}


def record(header, procedure, peers):
    case = header["id"]
    folder = Path("evidence") / case
    folder.mkdir(parents=True)
    log = folder / "input.log"
    log.write_text(json.dumps(header) + "\n", encoding="utf8")

    def event(command, **data):
        with log.open("a", encoding="utf8") as stream:
            line = dict(ns=time.monotonic_ns(), command=command, **data)
            print(json.dumps(line, ensure_ascii=False), file=stream)

    if FOLDER.exists():
        FOLDER.rename(ROOT / ("prior-" + case))
    seeds = ROOT / case
    seeds.mkdir()
    for name, text in procedure["files"].items():
        assert re.fullmatch(r"(?:[\w-]+/)?[\w-]+\.(sql|csv)", name)
        (seeds / name).parent.mkdir(exist_ok=True)
        (seeds / name).write_bytes(text.encode())
    inputs = [seeds / name for name in procedure["files"]]
    app = None
    transfer = Transfer(procedure, peers) if case == "library.transfer" else None
    try:
        for step, command in enumerate(procedure["commands"]):
            op = command["op"]
            if op == "launch":
                seeded = old_history(command["history"]) if command.get("history") else None
                files = [] if step else inputs
                ime = None
                if case == "editor.ime":
                    from installed_clipboard import japanese

                    ime = peers.enter_context(japanese())
                shim = ROOT.parent / "no-selection.so"
                assert "LD_PRELOAD" not in os.environ
                env = dict(os.environ, LD_PRELOAD=str(shim)) if command.get("denyCut") else None
                app = SqlApp(case + "-" + str(step), *files, env=env)
                app.ime = ime
                app.transfer = transfer
                app.payloads = procedure.get("payloads", {})
                app.pending_frame = ROOT / (case + "-observing.png")
                app.seeds = seeds
                app.focus()
                if files or step:
                    app.find(EDITOR)
                    persisted("script open", lambda s: s["tabs"])
                else:
                    app.find("Get started")
                data = dict(
                    **installed_process(app.process, header, files),
                    seeded=seeded,
                    noSelection=str(shim) in Path(f"/proc/{app.process.pid}/maps").read_text(),
                    transfer=transfer.start() if transfer else None,
                    **inspect(app, command),
                    inputs=[digest(file) for file in inputs],
                    lock=locked(),
                )
            elif op in ("quit", "interrupt"):
                driver = mapped_driver(app.process)
                interrupted = {}
                if op == "interrupt":
                    # A final unacknowledged edit is interrupted before the
                    # autosave deadline. Verify the live editor before SIGKILL.
                    editor = app.find(EDITOR, focused)
                    saved = active(workspace())["sql"]
                    interrupted["begin"] = time.monotonic_ns()
                    press(command["key"])
                    until(
                        "pending edit",
                        lambda field=editor, expected=saved + command["key"]: (
                            Atspi.Text.get_text(field, 0, -1) == expected
                        ),
                    )
                    interrupted["live"] = Atspi.Text.get_text(editor, 0, -1)
                    interrupted["pending"] = digest(STATE)
                    app.process.kill()
                    interrupted["killed"] = time.monotonic_ns()
                    app.process.wait(timeout=10)
                else:
                    app.quit()
                data = {
                    **interrupted,
                    "transfer": transfer.finish() if transfer else None,
                    "driver": driver,
                    "pid": app.process.pid,
                    "exit": app.process.returncode,
                    "lock": locked(),
                    "inputs": [digest(file) for file in inputs],
                    "state": state(),
                    "workspace": digest(STATE),
                    "database": digest(FOLDER / "pondpilot.db"),
                }
            else:
                data = act(app, command, peers)
            # A later accessibility read can still fail after taking the screenshot.
            # Publish only captures whose observation completed.
            if command.get("frame"):
                app.pending_frame.replace(folder / command["frame"])
            event(command, **data)
    except (AssertionError, GLib.Error, OSError, subprocess.SubprocessError, ValueError) as exc:
        print("  interrupted", case, step, command, repr(exc))
        if app and app.process.poll() is None:
            # The accessibility bus may disappear first during a failed quit.
            with suppress(AssertionError, GLib.Error):
                print("  controls", [n[:110] for n in labels(app)][-70:])
        name = "interrupted.png" if (folder / "frame.png").exists() else "frame.png"
        event(command, interrupted=str(exc) or type(exc).__name__, name=name, frame=screenshot(folder / name))
        kill_apps()


def main():
    assert __debug__ and Path(os.environ["XDG_STATE_HOME"]) == FOLDER.parent
    assert Path.home() == ROOT.parent / "Offline User's 100%" and ROOT.name == MODE + "-editor"
    assert os.environ["AT_SPI_BUS_ADDRESS"] == "unix:path=/runtime/a11y.sock"
    assert not FOLDER.exists() and "LD_LIBRARY_PATH" not in os.environ
    headers = json.loads(REQUEST.read_bytes())[MODE]
    plan = json.loads(PLAN.read_bytes())
    assert list(headers) == list(plan) and plan
    SqlApp.pointer = None if X11 else WaylandPointer()
    Atspi.init()
    SqlApp.bus = Gio.DBusConnection.new_for_address_sync(
        os.environ["AT_SPI_BUS_ADDRESS"],
        Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT | Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION,
        None,
        None,
    )
    try:
        for case, procedure in plan.items():
            assert headers[case]["id"] == case and re.fullmatch(r"[a-z0-9][a-z0-9.-]+", case)
            # Reading a 2 MiB text interface over D-Bus can exceed one second
            # during a redraw. Performance limits are enforced on the recorded samples.
            if case in {"editor.layout", "editor.large-analysis"}:
                Atspi.set_timeout(5000, 5000)
            else:
                Atspi.set_timeout(1000, 1500)
            print("  observing", case, flush=True)
            with ExitStack() as peers:
                record(headers[case], procedure, peers)
    finally:
        kill_apps()
        SqlApp.bus.close_sync(None)
        Atspi.exit()
        if SqlApp.pointer:
            SqlApp.pointer.close()


if __name__ == "__main__":
    main()
