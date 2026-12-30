"""Record installed grid actions. The host alone supplies the expected values."""

from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import re
import socket
import struct
import subprocess
import time

from installed_evidence import MODE, REQUEST, installed_process, mapped_driver, screenshot
from installed_sql import SqlApp, click, digest, labels, tab_state
from workspace import (
    THEME,
    Atspi, EDITOR, FOLDER, STATE, X11, active, clipboard_text, keys, kill_apps, locked,
    persisted, run, until, workspace,
)
from gi.repository import Gio, GLib


ROOT = Path.cwd()
SEED = ROOT / "Grid.sql"
SAMPLE = (Path.home() / ".local/bin/pondpilot").resolve().parent.parent / (
    "share/pondpilot/sample-data/regional_sales_metrics_2024.csv"
)
GRID = "Result grid."


def scores(case, count):
    assert count in (3, 1000300)
    directory = ROOT / case
    directory.mkdir()
    csv = directory / "scores.csv"
    rows = (f"{i},{9007199254740992+i}\n" for i in range(1, count + 1))
    csv.write_text("id,amount\n" + "".join(rows))
    return csv


def file_state(path):
    stat = path.stat()
    return dict(sha256=digest(path), inode=stat.st_ino, device=stat.st_dev)


def readers(process, source=None):
    matches = []
    for fd in Path(f"/proc/{process.pid}/fd").iterdir():
        try:
            target = fd.readlink()
        except FileNotFoundError:
            continue
        if (source and target.parent == source.parent) or ".db.tmp/" in str(target):
            matches.append(target.name)
    return sorted(matches)


def spill():
    return sorted(path.name for path in (FOLDER / "pondpilot.db.tmp").rglob("*") if path.is_file())


def read_clipboard():
    getter = ["xclip", "-selection", "clipboard", "-out"] if X11 else [
        "wl-paste", "--type", "text/plain;charset=utf-8", "--no-newline",
    ]
    return subprocess.run(getter, timeout=15, capture_output=True, check=True).stdout


class WaylandPointer:
    """Send wlroots virtual-pointer events to the private headless Sway seat."""

    def __init__(self):
        self.socket = socket.socket(socket.AF_UNIX)
        self.socket.settimeout(5)
        self.socket.connect(str(Path("/runtime") / os.environ["WAYLAND_DISPLAY"]))
        self.incoming = self.socket.makefile("rb")
        self.callback = 3
        self.send(1, 1, 2)  # wl_display.get_registry
        self.global_id = None
        self.sync()
        assert self.global_id is not None
        interface = b"zwlr_virtual_pointer_manager_v1\0"
        padded = interface.ljust((len(interface) + 3) & ~3, b"\0")
        self.send(2, 0, self.global_id, len(interface), *struct.unpack(f"{len(padded)//4}I", padded), 1, 4)
        self.send(4, 0, 0, 5)  # create_virtual_pointer(NULL)
        self.sync()

    def send(self, obj, op, *args):
        self.socket.sendall(struct.pack(f"{2+len(args)}I", obj, ((8 + 4*len(args)) << 16) | op, *args))

    def sync(self):
        self.send(1, 0, self.callback)
        while True:
            obj, opcode, size = struct.unpack("IHH", self.incoming.read(8))
            data = self.incoming.read(size - 8)
            if obj == 1 and opcode == 0:
                raise RuntimeError("Private display rejected input", data)
            if obj == 2 and opcode == 0 and data[8:].startswith(b"zwlr_virtual_pointer_manager_v1\0"):
                self.global_id = struct.unpack_from("I", data)[0]
            if obj == self.callback:
                return

    def deliver(self, op, *args):
        self.send(5, op, (time.monotonic_ns() // 1_000_000) & 0xffffffff, *args)
        self.send(5, 4)
        self.sync()

    def move(self, x, y):
        self.deliver(1, x, y, 1360, 1440)

    def button(self, down):
        self.deliver(2, 272, int(down))

    def close(self):
        self.incoming.close()
        self.socket.close()


@contextmanager
def modifier(key):
    if not key:
        yield
    elif X11:
        run("xdotool", "keydown", key)
        try:
            yield
        finally:
            run("xdotool", "keyup", key)
    else:
        # Keep a virtual keyboard's modifier held while the pointer is down.
        with subprocess.Popen(["wtype", "-M", key, "-s", "650", "-m", key]) as proc:
            time.sleep(0.15)
            yield
            assert proc.wait(timeout=3) == 0


def point(device, start, end=None, mod=None, hover=False):
    def move(x, y):
        if X11:
            run("xdotool", "mousemove", str(x), str(y))
        else:
            device.move(x, y)

    def button(down):
        if X11:
            run("xdotool", "mousedown" if down else "mouseup", "1")
        else:
            device.button(down)

    with modifier(mod):
        move(*start)
        time.sleep(0.06)
        if not hover:
            button(True)
            if end:
                time.sleep(0.06)
                move(*end)
                time.sleep(0.06)
            button(False)


def press(shortcut, repeat=1):
    *mods, key = shortcut.split("+")
    if X11:
        run("xdotool", "key", "--clearmodifiers", "--delay", "35", *([shortcut] * repeat))
    else:
        args = [item for mod in mods for item in ("-M", mod)]
        args += ["-k", key, "-s", "35"] * repeat
        args += [item for mod in reversed(mods) for item in ("-m", mod)]
        run("wtype", *args)


def bounds(node):
    box = node.get_extents(Atspi.CoordType.SCREEN)
    return [box.x, box.y, box.width, box.height]


def focused(node):
    return node.get_state_set().contains(Atspi.StateType.FOCUSED)


def coords(rect, edge=False):
    x, y, w, h = rect
    return [x + (w - 4 if edge else w // 2), y + h // 2]


def payload(data):
    return dict(bytes=len(data), sha256=hashlib.sha256(data).hexdigest(),
                text=data.decode() if len(data) <= 2048 else None)


def paste_into_editor():
    # Independent GTK text editor. It receives a paste command and
    # exposes the resulting document without reading PondPilot's clipboard API.
    import gi

    gi.require_version("Gtk", "3.0")
    gi.require_version("Gdk", "3.0")
    from gi.repository import Gdk, Gtk

    window = Gtk.Window()
    editor = Gtk.TextView()
    window.add(editor)
    window.show_all()
    window.present()
    editor.grab_focus()
    try:
        if X11:
            until("editor mapped", lambda: window.get_mapped())
            run("xdotool", "windowfocus", str(window.get_window().get_xid()))
        until("editor focus", editor.has_focus)
        clip = editor.get_clipboard(Gdk.SELECTION_CLIPBOARD)
        until("paste target", clip.wait_is_text_available)
        editor.emit("paste-clipboard")
        buf = editor.get_buffer()
        return until("paste into independent GTK editor",
                     lambda: buf.get_text(*buf.get_bounds(), True)).encode()
    finally:
        window.destroy()


class GridApp(SqlApp):
    def switch_theme(self):
        self.focus()
        press("ctrl+k")
        self.edit("Switch light", "Search or go to…")
        self.find(THEME)

    def grid(self):
        return self.find(lambda n: n.startswith(GRID))

    def first_range(self):
        # A one-chunk query can finish between cache requests. The ATK
        # bridge may reuse an existing control and emit only a name change.
        changes = []
        bus = self.root.app.bus_name

        def published(_bus, _sender, _path, _iface, signal, params):
            record = params.get_child_value(0)
            if signal == "RemoveAccessible":
                changes.append((record.get_child_value(1).get_string(), None))
                return
            if signal != "AddAccessible":
                return
            name = record.get_child_value(6).get_string()
            if name:
                changes.append((record.get_child_value(0).get_child_value(1).get_string(), name))

        def renamed(event):
            if event.source.app.bus_name == bus and isinstance(event.any_data, str):
                changes.append((event.source.path, event.any_data))

        listener = Atspi.EventListener.new(renamed)
        assert listener.register("object:property-change:accessible-name")
        handle = self.bus.signal_subscribe(
            bus, "org.a11y.atspi.Cache", None, "/org/a11y/atspi/cache",
            None, Gio.DBusSignalFlags.NONE, published,
        )
        try:
            button = click(self, "Run all")
            return dict(button=button, first=self.first_display(changes))
        finally:
            self.bus.signal_unsubscribe(handle)
            listener.deregister("object:property-change:accessible-name")

    @staticmethod
    def displayed_range(names):
        title = next((name for name in names if name.startswith(GRID)), None)
        if title is None:
            return None
        ranges = [name for name in names if re.fullmatch(r"[\d,]+-[\d,]+ out of [\d,]+\+? rows", name)]
        if len(ranges) != 1 or not title.startswith(GRID + " " + ranges[0] + ". "):
            return None
        progress = [name for name in names if name.startswith("Reading rows")]
        # Work shorter than a third of a second shows no progress text.
        if "+" in title and "Next page" not in names:
            return None
        return dict(grid=title, footer=ranges, progress=progress, next="Next page" in names)

    def first_display(self, changes):
        context = GLib.MainContext.default()
        deadline = time.monotonic() + 12
        controls = {}
        # GetItems/GetMatches run at a higher priority than ATK's idle
        # cache publication. Polling them here can starve AddAccessible
        # until a one-chunk result has already replaced the preview.
        while time.monotonic() < deadline:
            while context.pending():
                context.iteration(False)
            # Replay control updates in order. An exact total replacing the
            # label on the same node must not erase the first visible page.
            for path, name in changes:
                if name is None:
                    controls.pop(path, None)
                else:
                    controls[path] = name
                if current := self.displayed_range(controls.values()):
                    return current
            changes.clear()
            time.sleep(0.002)
        raise AssertionError("No displayed row range")

    def streaming_grid(self, folder):
        # A normal exact-name lookup retries whenever the text changes
        # between GetItems and GetMatches. That can hide the entire stream.
        # Take the lower bound and progress from the same AT-SPI update.
        def live_preview():
            cache = self.snapshot()
            if not any(name.startswith(GRID) and "+ rows" in name for name in cache.values()):
                return None
            nodes = [node for node in self.live_nodes() if node.path in cache]
            table = next((node for node in nodes if cache[node.path].startswith(GRID)
                          and "+ rows" in cache[node.path]), None)
            if table:
                return table, cache[table.path], [cache[node.path] for node in nodes]

        _, first, names = until("first visible query preview", live_preview, timeout=30)
        progress = [name for name in names if name.startswith("Reading rows")]
        frame = screenshot(folder / "stream.png")

        def digits(title):
            return len(re.search(r"out of ([\d,]+)", title)[1].replace(",", ""))

        def measure():
            # As the count grows, the row-number gutter widens. Keep the
            # first observation, then measure a frame whose digit count
            # stays constant across all of the separate geometry requests.
            # Grab the actual hierarchy and labels in one transaction. The
            # per-node AT-SPI calls can take longer than the whole stream.
            items = self.bus.call_sync(
                self.root.app.bus_name, "/org/a11y/atspi/cache", "org.a11y.atspi.Cache",
                "GetItems", None, None, Gio.DBusCallFlags.NONE, 3000, None,
            ).unpack()[0]
            live = {n.path: n for n in self.live_nodes()}
            cache = {item[0][1]: item for item in items if item[0][1] in live}
            table = next((path for path, item in cache.items() if item[6].startswith(GRID)
                          and "+ rows" in item[6]), None)
            if not table:
                return None
            title = cache[table][6]
            children = {(item[2][1], item[3]): path for path, item in cache.items()}
            try:
                view = self.view(live[table], title, [item[6] for item in cache.values()],
                                 child=lambda node, i: live[children[node.path, i]],
                                 count=lambda node: cache[node.path][4],
                                 label=lambda node: cache[node.path][6])
            except KeyError:
                return None  # a redraw occurred between GetItems and GetMatches
            after = next((name for name in labels(self)
                          if name.startswith(GRID) and "+ rows" in name), None)
            if after and digits(title) == digits(after):
                return dict(first=first, view=view, progress=progress, frame=frame, after=after)

        return until("streaming viewport measurement", measure)

    def view(self, table=None, title=None, names=None, *, child=lambda n, i: n.get_child_at_index(i),
             count=lambda n: n.get_child_count(), label=lambda n: n.get_name()):
        # Use the actual hierarchy to distinguish identical text in headers,
        # row indexes, data, tooltips and selected-cell accessibility names.
        if table is None:
            table = self.grid()
        body = child(child(child(table, 0), 0), 0)
        head = child(body, 0)
        headers = []
        fields = count(head)
        for index in range(1, fields):
            column = child(head, index)
            # A clipped fragment at the far edge has no measurable label.
            # The scan pans it fully into view before awarding coverage.
            rect = bounds(column)
            if rect[2] < 80:
                break
            panel = child(column, 0)
            order = child(column, 1) if count(column) > 1 else None
            headers.append(dict(label=label(column), rect=rect,
                                title=label(child(panel, 0)), order=label(order) if order else None))
        # Measure the first five rows and the last visible row directly.
        # Walking the intervening rows adds several bus calls per row and
        # risks spanning more than one layout when a result is streaming.
        last = count(body) - 1
        sample = list(range(1, min(5, last) + 1))
        if last > 5:
            sample.append(last)
        rows = []
        for index in sample:
            row = child(body, index)
            if count(row) != fields:
                continue
            number = child(row, 0)
            cells = []
            for col in range(1, len(headers) + 1):
                cell = child(row, col)
                cells.append(dict(rect=bounds(cell), text=label(child(cell, 0))))
            rows.append(dict(index=label(child(number, 0)), rect=bounds(number), cells=cells))
        tip = child(table, 1) if count(table) > 1 else None
        tips = []
        if tip and count(tip):
            tips.append(label(child(tip, 0)))
        if names is None:
            names = labels(self)
        return dict(summary=[n for n in names if n.startswith("COUNT:")], grid=title or table.get_name(), rect=bounds(table), focused=focused(table),
                    headers=headers, rows=rows, tips=tips,
                    footer=[name for name in names if re.fullmatch(
                        r"(?:[\d,]+(?:-[\d,]+)? out of )?[\d,]+\+? rows?", name)],
                    controls=[name for name in names if name in (
                        "Next page", "Previous page", "Row #", "Go", "Saved preview", "Refresh",
                        "Run script", "No rows", "Show full selection summary", "Filter rows",
                        "Clear filter", "Copy table", "Cell copied",
                        "Clipboard text cannot contain NUL. Export this value to a file.",
                    )])

    def capture(self):
        saved = workspace()
        tab = active(saved)
        return {**tab_state(tab), "cache": tab["cache"], "tabs": [t["info"]["id"] for t in saved["tabs"]],
                "sources": [[s["alias"], Path(s["path"]).name] for s in saved["sources"]]}

    def focus_grid(self):
        assert self.grid().grab_focus()
        self.find(lambda n: n.startswith(GRID), focused)

    def copy(self, command, device):
        mode = command["mode"]
        if mode == "editor":
            assert self.find(EDITOR).grab_focus()
            self.find(EDITOR, focused)
            keys("ctrl+a")
        elif mode not in ("table", "paste"):
            self.focus_grid()
        with clipboard_text(command["sentinel"]):
            before = read_clipboard()
            if mode in ("table", "paste"):
                button = self.find("Copy table")
                trigger = button.get_name()
                point(device, coords(bounds(button)))
            else:
                trigger = "ctrl+c"
                keys(trigger)
            if mode in ("unchanged", "denied"):
                if mode == "denied":
                    self.find("Clipboard text cannot contain NUL. Export this value to a file.")
                time.sleep(0.4)
            else:
                until("new clipboard owner", lambda: read_clipboard() != before, timeout=25)
            after = read_clipboard()
            paste = payload(paste_into_editor()) if mode == "paste" else None
            if mode == "paste":
                self.focus()
            return dict(before=payload(before), clipboard=payload(after), pasted=paste, trigger=trigger)

    def interrupt(self, target, prefix, stop="Cancel"):
        if target == "ctrl+c":
            self.focus_grid()
            button = target
            keys(target)
        else:
            button = click(self, target)

        def cancel_pending():
            # Resolve both controls on the same live frame. Detached AT-SPI
            # cache entries must never pass as an in-flight operation.
            snapshot = self.snapshot()
            if not any(n.startswith(prefix) for n in snapshot.values()):
                return None
            live = {snapshot[n.path]: n for n in self.live_nodes() if n.path in snapshot}
            progress = next((n for n in live if n.startswith(prefix)), None)
            if progress and stop in live and live[stop].get_name() == stop:
                assert live[stop].do_action(0)
                return dict(button=button, progress=progress, stop=stop)

        return until("interrupt " + prefix, cancel_pending, timeout=5)

    def pointer(self, device, command, view):
        op = command["op"]

        def position(row, column):
            index = -1
            if column:
                index = next(i for i, c in enumerate(view["headers"]) if c["label"].endswith(f", column {column}"))
            if row:
                line = next(r for r in view["rows"] if r["index"] == str(row))
                return coords(line["rect"] if not column else line["cells"][index]["rect"])
            return coords(view["headers"][index]["rect"], op in ("resize", "reset"))

        start = position(command["row"], command["col"])
        end = None
        if op == "resize":
            end = [start[0] + command["delta"], start[1]]
        if op == "drag":
            end = position(*command["to"])
        point(device, start, end, command.get("mod"), op == "hover")
        if op == "reset":
            point(device, start)
        return dict(start=start, end=end)

    def act(self, command, device, prior, folder):
        op = command["op"]
        before = self.capture()
        cache = before["cache"]
        result = {}
        if op == "query":
            self.edit(command["sql"])
            editor = self.find(EDITOR, focused)
            result["editor"] = Atspi.Text.get_text(editor, 0, -1)
            if command.get("first"):
                result.update(self.first_range())
            else:
                result["button"] = click(self, "Run all")
            if command.get("stream"):
                result["stream"] = self.streaming_grid(folder)
            def result_saved():
                tab = active(workspace())
                return (tab["sql"] == command["sql"] and str(tab["info"]["recent"]) != before["recent"]
                        and tab["cache"]["headers"])

            until("new result", result_saved, timeout=90 if command.get("stream") else 15)
            self.find("Run all")
        elif op == "copy":
            result = self.copy(command, device)
        elif op in ("point", "drag", "resize", "hover", "reset"):
            result = self.pointer(device, command, prior)
            if op in ("resize", "reset"):
                persisted("resized column", lambda s: active(s)["cache"]["widths"] != cache["widths"])
        elif op == "scroll":
            x, y, w, h = prior["rect"]
            direction = command["direction"]
            result["start"] = {
                "right": [x + w - 16, y + h - 6], "left": [x + 56, y + h - 6],
                "down": [x + w - 6, y + h - 16], "up": [x + w - 6, y + 46],
            }[direction]
            point(device, result["start"])
            axis = "top" if direction in ("down", "up") else "left"
            persisted("scrolled " + direction, lambda s: active(s)["cache"][axis] != cache[axis])
        elif op == "key":
            self.focus_grid()
            press(command["key"], command.get("repeat", 1))
        elif op == "text":
            self.edit(command["text"], "Filter rows")
            field = self.find("Filter rows", focused)
            result["field"] = Atspi.Text.get_text(field, 0, -1)
        elif op == "click":
            target = command["target"]
            result["button"] = click(self, target)
            if target in ("Next page", "Previous page"):
                persisted("page change", lambda s: active(s)["cache"]["headers"] and
                          active(s)["cache"]["offset"] != cache["offset"])
            if target in ("Filter", "Clear filter"):
                persisted("filter change", lambda s: active(s)["cache"]["headers"] and
                          active(s)["cache"]["filter"] != cache["filter"])
            if target == "Refresh":
                self.find("Refresh")
        elif op == "pan":
            result["points"] = []
            for step in range(command["count"]):
                x, y, w, h = prior["rect"]
                start = [x + w // 2, y + h // 2]
                point(device, start, hover=True)
                # One notch of the horizontal wheel is one column.
                if X11:
                    run("xdotool", "click", "7")
                else:
                    device.deliver(3, 1, 15 * 256)
                result["points"].append(start)
                time.sleep(0.08)
            persisted("column scroll", lambda s: active(s)["cache"]["left"] != cache["left"])
        elif op == "tab":
            result["button"] = click(self, command["target"])
            persisted("switched tab", lambda s: active(s)["info"]["id"] != before["tab"])
            if active(workspace())["info"]["kind"] == "script":
                self.find(EDITOR)
            if not active(workspace())["cache"]["headers"]:
                return dict(**result, state=self.capture(), view=None)
        elif op == "open":
            csv = scores(folder.name, command["csv"])
            result["button"] = click(self, "Add data source")
            result["choose"] = click(self, "Add files")
            self.edit(str(csv), "File or folder path")
            result["open"] = click(self, "Open")
            tab = active(persisted("CSV opened", lambda s: s["sources"] and
                         active(s)["info"]["kind"] == "file" and active(s)["cache"]["headers"]))
            assert Path(workspace()["sources"][0]["path"]).samefile(csv)
            result.update(source=file_state(csv), binding=tab["info"]["binding"], kind=tab["info"]["kind"])
        elif op == "interrupt_refresh":
            assert "Query cancelled." not in labels(self)
            result["button"] = click(self, "Refresh")
            # Enumerating the large live subtree before sending the shortcut
            # can take longer than the refresh itself. The worker reports a
            # cancellation only after the running DuckDB query was interrupted.
            result["stop"] = "Escape"
            keys(result["stop"])
            result["notice"] = self.find("Query cancelled.").get_name()
            self.find("Refresh")
            persisted("page after cancellation", lambda s: active(s)["cache"]["headers"])
        elif op == "close_busy":
            with clipboard_text(command["sentinel"]):
                result["before"] = payload(read_clipboard())
                result["copy"] = self.interrupt("ctrl+c", "Copy selection")
                result["notice"] = self.find("Copy cancelled").get_name()
                result["after"] = payload(read_clipboard())
                result["page"] = self.interrupt("Next page", "Loading page", "Close " + before["name"])
                persisted("closed busy tab", lambda s: active(s)["info"]["id"] != before["tab"])
                self.find("Copy table")
                result["clipboard"] = payload(read_clipboard())
                result["readers"] = readers(self.process)
                result["spill"] = spill()
        elif op == "idle":
            # Check the same viewport after the watcher has had time to scan.
            time.sleep(command["ms"] / 1000)
        elif op == "unavailable":
            csv = ROOT / folder.name / "scores.csv"
            offline = csv.with_suffix(".offline")
            page = self.find("Next page", lambda n: n.get_action_iface() and n.get_n_actions())
            result["button"] = page.get_name()
            csv.rename(offline)
            assert page.do_action(0)
            result["notice"] = self.find(lambda n: "source is missing" in n or "No files found" in n).get_name()
            result["readers"] = readers(self.process, csv)
            result["saved"] = self.find("Saved preview").get_name()
            result["missing"] = not csv.exists()
            result["source"] = file_state(offline)
        elif op == "reload":
            csv = ROOT / folder.name / "scores.csv"
            if command.get("online"):
                csv.with_suffix(".offline").rename(csv)
            result["button"] = click(self, "Refresh")
            self.find(lambda n: n.startswith(GRID) and "Use arrow keys" in n)
            self.find("Copy table")
            persisted("file preview refreshed", lambda s: active(s)["cache"]["headers"])
            result["source"] = file_state(csv)
            result["readers"] = readers(self.process, csv)
        elif op == "inspect":
            self.focus_grid()
            keys("Return")
            self.find("Copy value")
            result["detail"] = labels(self)
            result["inspector"] = screenshot(folder / "inspector.png")
            keys("Escape")
        elif op == "export":
            from installed import type_text
            label = command.get("format", "CSV")
            output = folder.resolve() / ("values." + label.lower())
            assert not output.exists()
            result["button"] = click(self, "Export…")
            click(self, "Advanced…")
            self.find("Export results")
            if label != "CSV":
                click(self, label)
            result["format"] = self.find(label, lambda n: n.get_state_set().contains(Atspi.StateType.SELECTED)).get_name()
            if label == "Parquet":
                result["precision"] = self.find(lambda n: n.startswith("PondPilot writes ")).get_name()
            field = self.find("Destination", lambda n: n.get_state_set().contains(Atspi.StateType.EDITABLE))
            assert field.grab_focus()
            self.find("Destination", focused)
            keys("ctrl+a")
            type_text(str(output))
            self.text(str(output), "Destination")
            result["destination"] = output.name
            result["action"] = click(self, "Export")
            until("export complete", output.is_file)
            result["export"] = digest(output)
        elif op == "chart":
            result["button"] = click(self, "Chart")
            chart = self.find(lambda n: " chart," in n)
            result["chart"] = chart.get_name()
            result["render"] = screenshot(folder / "chart.png")
            result["back"] = click(self, "‹ Table")
        elif op == "popup":
            result["button"] = click(self, "Export…")
            click(self, "Advanced…")
            self.find("Export results")
            assert self.find("Destination", lambda n: n.get_state_set().contains(Atspi.StateType.EDITABLE)).grab_focus()
            result["field"] = self.find("Destination", focused).get_name()
            result["dialog"] = screenshot(folder / "dialog.png")
            keys("Escape")
        elif op == "window":
            width, height = command["size"]
            if X11:
                run("xdotool", "windowsize", run("xdotool", "getwindowfocus").strip().decode(),
                    str(width), str(height))
            else:
                run("swaymsg", "-q", f"[pid={self.process.pid}] floating enable, "
                    f"resize set width {width} px height {height} px, move position 0 0")
            time.sleep(0.4)
            result["window"] = bounds(self.root.get_child_at_index(0))
        else:
            raise ValueError("Unknown grid input")
        if op in ("key", "point", "drag", "resize", "hover", "click"):
            time.sleep(0.18)
        if command.get("summary"):
            self.find(lambda n: n.startswith(GRID) and "COUNT:" in n)
        if command.get("sorted"):
            persisted("sort order", lambda s: active(s)["cache"]["headers"] and
                      active(s)["cache"]["order"] != cache["order"])
        if command.get("moved"):
            persisted("scrolled viewport", lambda s: active(s)["cache"]["headers"] and
                      active(s)["cache"]["top"] != cache["top"])
        self.grid()
        if command.get("stream"):
            result["rss"] = next(int(n.split()[1]) for n in Path(
                f"/proc/{self.process.pid}/status").read_text().splitlines() if n.startswith("VmHWM:"))
        view = self.view()
        if op in ("pan", "scroll", "key") or (op == "click" and command["target"] == "Refresh"):
            # Refresh can also reset the page before autosave. Wait for the actual
            # first column and row before recording the independent snapshot.
            left = int(view["headers"][0]["label"].rsplit(", column ", 1)[1]) - 1
            top = int(view["rows"][0]["index"]) - 1 if view["rows"] else 0
            persisted("saved viewport", lambda s: active(s)["cache"]["left"] == left
                      and active(s)["cache"]["top"] == top)
        return dict(**result, view=view, state=self.capture())


def record(header, commands, device):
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
    prior = None
    app = None
    csv = None
    try:
        for step, command in enumerate(commands):
            prior_files = set(folder.iterdir())
            op = command["op"]
            if op == "launch":
                inputs = [SEED] if not step else []
                if command.get("sample"):
                    inputs.insert(0, SAMPLE)
                if command.get("csv"):
                    csv = scores(case, command["csv"])
                    inputs = [csv]
                app = GridApp(case + "-" + str(step), *inputs)
                app.focus()
                if csv:
                    tab = active(persisted("CSV preview", lambda s: s["tabs"] and
                                 active(s)["info"]["kind"] == "file" and active(s)["cache"]["headers"]))
                    app.find("Copy table")
                    assert Path(workspace()["sources"][0]["path"]).samefile(csv)
                else:
                    app.find(EDITOR)
                    persisted("script open", lambda s: s["tabs"] and active(s)["info"]["name"] == "Grid")
                if command.get("sample"):
                    mounted = persisted("sample mounted", lambda s: s["sources"])
                    assert len(mounted["sources"]) == 1
                    assert Path(mounted["sources"][0]["path"]).samefile(SAMPLE), mounted["sources"]
                if step:
                    app.find("Saved preview")
                data = dict(**installed_process(app.process, header, inputs), state=app.capture(),
                            view=app.view() if step or csv else None, seed=digest(SEED), sample=digest(SAMPLE))
                if csv:
                    data.update(source=file_state(csv), binding=tab["info"]["binding"], kind=tab["info"]["kind"])
            elif op == "quit":
                driver = mapped_driver(app.process)
                saved = app.capture()
                app.quit()
                data = dict(driver=driver, exit=app.process.returncode, lock=locked(),
                            workspace=digest(STATE), database=digest(FOLDER / "pondpilot.db"),
                            seed=digest(SEED), sample=digest(SAMPLE), state=saved, closed=app.capture(),
                            spill=spill())
                if csv:
                    data.update(source=file_state(csv))
            else:
                data = app.act(command, device, prior, folder)
                if op == "open":
                    csv = ROOT / case / "scores.csv"
            if csv:
                data["binding"] = active(workspace())["info"]["binding"]
            if "frame" in command:
                data["frame"] = screenshot(folder / command["frame"])
            event(op, command=command, **data)
            prior = data.get("view")
    except Exception as exc:
        print("  interrupted", case, step, command["op"], repr(exc))
        frame = "interrupted.png" if (folder / "frame.png").exists() else "frame.png"
        partial = {path.name: digest(path) for path in set(folder.iterdir()) - prior_files}
        event("interrupted", step=step, reason=str(exc) or type(exc).__name__,
              partial=partial, name=frame, frame=screenshot(folder / frame))
        kill_apps()


def main():
    assert __debug__ and Path(os.environ["XDG_STATE_HOME"]) == FOLDER.parent
    assert Path.home() == ROOT.parent / "Offline User's 100%" and ROOT.name == MODE + "-grid"
    assert os.environ["AT_SPI_BUS_ADDRESS"] == "unix:path=/runtime/a11y.sock"
    assert not FOLDER.exists() and "LD_LIBRARY_PATH" not in os.environ
    headers = json.loads(REQUEST.read_bytes())[MODE]
    plan = json.loads(Path("../grid.json").read_bytes())
    assert list(headers) == list(plan) and plan
    SEED.write_text("SELECT 0 AS waiting")
    device = None if X11 else WaylandPointer()
    Atspi.init()
    Atspi.set_timeout(1000, 1500)
    SqlApp.bus = Gio.DBusConnection.new_for_address_sync(
        os.environ["AT_SPI_BUS_ADDRESS"],
        Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT | Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION,
        None, None,
    )
    try:
        for case, commands in plan.items():
            assert headers[case]["id"] == case and re.fullmatch(r"[a-z0-9][a-z0-9.-]+", case)
            print("  observing", case, flush=True)
            record(headers[case], commands, device)
    finally:
        kill_apps()
        SqlApp.bus.close_sync(None)
        Atspi.exit()
        if device:
            device.close()


if __name__ == "__main__":
    main()
