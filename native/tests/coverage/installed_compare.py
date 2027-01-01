"""Observe comparisons through the installed UI and its persisted workspace.

Only the action sequence and local test data enter this private desktop. The
host verifies every control, result, original file, TSV and reopened report.
"""

import hashlib
import json
import os
from pathlib import Path
import re
import time

from installed_evidence import MODE, REQUEST, installed_process, mapped_driver, screenshot
from installed_grid import GridApp, WaylandPointer, bounds, coords, focused, point, press
from installed_sql import SqlApp, click, digest, labels
from workspace import (
    Atspi,
    EDITOR,
    THEME,
    FOLDER,
    STATE,
    X11,
    active,
    clipboard_text,
    kill_apps,
    locked,
    persisted,
    run,
    until,
    workspace,
)
from gi.repository import Gio, GLib


ROOT = Path.cwd()
FIELDS = {
    "Source A SQL",
    "Source B SQL",
    "Query A name",
    "Query B name",
    "Find columns or types",
    "Find columns in A or B",
    "Common Filter (WHERE clause)",
    "Source A filter (WHERE clause)",
    "Source B filter (WHERE clause)",
    "Filter Key · id",
    "Filter B · name",
}
BUCKET = re.compile(r"(\d+) of (\d+) buckets complete\s+·\s+(\d+) source rows\s+·\s+(\d+) result rows")


def text(node):
    node.clear_cache()
    return Atspi.Text.get_text(node, 0, -1)


def button(node):
    node.clear_cache()
    states = node.get_state_set()
    return dict(
        name=node.get_name(),
        rect=bounds(node),
        enabled=states.contains(Atspi.StateType.ENABLED),
        checked=states.contains(Atspi.StateType.CHECKED)
        if states.contains(Atspi.StateType.CHECKABLE)
        else None,
        selected=states.contains(Atspi.StateType.SELECTED),
    )


def document(tab):
    info = tab["info"]
    return dict(
        id=info["id"],
        name=info["name"],
        kind=info["kind"],
        binding=info["binding"],
        sql=tab["sql"],
        runs=sum(v["kind"] == "run" for v in info["versions"]),
    )


def saved_state():
    saved = workspace()
    tab = active(saved)
    state = dict(
        active=saved["active"],
        tabs=[document(t) for t in saved["tabs"]],
        sources=[[s["alias"], Path(s["path"]).name] for s in saved["sources"]],
        cache={k: tab["cache"][k] for k in ("headers", "types", "rows", "total")},
    )
    if tab["info"]["kind"] == "comparison":
        state["config"] = tab["info"]["comparison"]
    return state


def file_hashes(paths):
    return {p.name: digest(p) if p.is_file() else None for p in paths}


class CompareApp(GridApp):
    def observe(self):
        names = self.snapshot()
        result = dict(labels=[], buttons=[], fields={}, cells=[])
        for node in self.live_nodes():
            name = names.get(node.path)
            if not name:
                continue
            result["labels"].append(name)
            if name in FIELDS and node.get_text_iface():
                result["fields"][name] = text(node)
            if name.startswith("Row ") and "," in name and len(result["cells"]) < 128:
                result["cells"].append(name)
            if name in (
                "Run Comparison",
                "Auto",
                "Full outer join",
                "Hash diff",
                "Random sampling",
                "Common",
                "Separate",
                "Strict",
                "Coerce",
                "Refresh",
                "Clear",
                "Export Report",
                "Results",
                "Show only rows with differences",
                "✓  Show only rows with differences",
                "id",
                "tenant",
                "weak_id",
                "amount",
                "stamp",
                "note",
                "Exclude",
                "Include",
                "pondpilot.main.source_a",
                "pondpilot.main.source_b",
            ) or re.match(r"^(?:✓  )?(?:Added|Removed|Modified|Unchanged) \(", name):
                if node.get_action_iface() and node.get_n_actions():
                    result["buttons"].append(button(node))
        if any(n.startswith("Result grid.") for n in result["labels"]):
            result["grid"] = self.view()
            # Formatted comparison rows put an accent before the row number
            # and nest the status text inside a coloured badge. Read both
            # painted descendants instead of the otherwise empty containers.
            grid = result["grid"]
            if grid["headers"] and grid["headers"][0]["title"] == "Status":
                body = self.grid().get_child_at_index(0).get_child_at_index(0).get_child_at_index(0)
                visible = {tuple(row["rect"]): row for row in grid["rows"]}
                for index in range(1, body.get_child_count()):
                    row = body.get_child_at_index(index)
                    number = row.get_child_at_index(0)
                    shown = visible.get(tuple(bounds(number)))
                    if shown is None:
                        continue
                    shown["index"] = number.get_child_at_index(number.get_child_count() - 1).get_name()
                    badge = row.get_child_at_index(1).get_child_at_index(0)
                    shown["cells"][0]["text"] = badge.get_child_at_index(0).get_name()
        return result

    def inspect(self, panel):
        def ready():
            live = labels(self)
            if panel == "validation":
                return "Details" in live or "DuckDB validated both filters." in live
            if panel in ("failure", "cancelled"):
                return "Comparison Summary" in live and "Details" in live
            if panel == "menu":
                return any(n in live for n in ("Set as Source B", "Add to Comparison"))
            target = {
                "result": "Comparison Summary",
                "config": "Configure comparison",
                "analyzed": "Schemas and row counts updated.",
                "restored": "Saved preview",
                "schema": "Find columns or types",
                "editor": EDITOR,
                "details": "Comparison error",
                "confirm": "Run comparison without filters?",
            }[panel]
            return target in live

        time.sleep(0.08)
        until("visible " + panel, ready, timeout=60 if panel == "result" else 12)
        # Debounced persistence follows the first painted frame. Wait for its
        # own workspace image, not a copy assembled from accessible labels.
        # A dialog covers the label, so wait for the file itself.
        if panel == "confirm":
            until("saved comparison", lambda: time.time() - (FOLDER / "workspace.json").stat().st_mtime > 0.8)
        elif panel != "menu":
            self.find("Saved locally")
        ui = self.observe()
        if panel == "editor":
            ui["editor"] = text(self.find(EDITOR))
        return dict(ui=ui, state=saved_state())

    def act(self, command):
        label = command["label"]
        context = None
        if label == THEME:
            self.switch_theme()
        if "picker" in command:
            context = self.find("Choose Source " + command["picker"]).get_name()
        if "dialog" in command:
            context = self.find(command["dialog"]).get_name()
        if "mapping" in command:
            context = self.find(lambda n: n.startswith("Choose the column in B to pair with ")).get_name()
        if command.get("binding"):
            context = self.find("Changes apply to this query tab only.").get_name()
        if "row" in command:
            anchor = self.find(command["row"], lambda n: n.get_state_set().contains(Atspi.StateType.CHECKABLE))
            context = button(anchor)

        def suitable(node):
            if not (node.get_action_iface() and node.get_n_actions()):
                return False
            rect = bounds(node)
            if "side" in command and (coords(rect)[0] > 800) != (command["side"] == "B"):
                return False
            if command.get("toggle") and not node.get_state_set().contains(Atspi.StateType.CHECKABLE):
                return False
            if "row" in command:
                return rect[0] > context["rect"][0] and abs(coords(rect)[1] - coords(context["rect"])[1]) < 4
            if command.get("binding") or "picker" in command or "mapping" in command:
                return rect[0] > 250 and rect[1] > 90
            return True

        target = self.find((lambda n: n.startswith(label)) if command.get("prefix") else label, suitable)
        data = button(target)
        assert target.do_action(0), data
        return dict(target=data, context=context)

    def scroll_form(self, end, device):
        self.find("Configure comparison")
        # The form is independently scrollable under the fixed Run toolbar.
        # The short X11 viewport clips the method and filter controls.
        at = [750, 515]
        if X11:
            run(
                "xdotool",
                "mousemove",
                *map(str, at),
                "click",
                "--delay",
                "24",
                "--repeat",
                "18",
                "5" if end else "4",
            )
        else:
            device.move(*at)
            for _ in range(12):
                device.deliver(4, 0, ((60 if end else -60) * 256) & 0xFFFFFFFF)
        time.sleep(0.16)
        target = self.find("Full outer join" if end else "Source A")
        return dict(at=at, control=target.get_name(), rect=bounds(target))

    def select_source(self, name, device):
        node = self.find(name, lambda n: bounds(n)[0] < 250)
        target = button(node)
        at = coords(target["rect"])
        point(device, at, mod="ctrl")
        after = self.find(name, lambda n: n.get_state_set().contains(Atspi.StateType.SELECTED))
        return dict(target=target, at=at, selected=button(after))

    def drag_source(self, name, side, device):
        description = "Drag " + name + " into a comparison"
        node = self.find(
            lambda n: n in ("CSV", "TBL") or n == description,
            lambda n: n.get_description() == description or n.get_name() == description,
        )
        source = dict(**button(node), description=node.get_description())
        target = self.find("Source " + side)
        x, y, _, _ = bounds(target)
        start, end = coords(source["rect"]), [x + 110, y + 38]
        label = target.get_name()
        point(device, start, end)
        time.sleep(0.22)
        return dict(source=source, start=start, end=end, side=label)

    def progress_frame(self):
        # A worker can advance again between Cache.GetItems and a second
        # Collection.GetMatches request. Resolve the live ancestry in the
        # same AT-SPI update. Detached objects have no path to this root.
        assert self.process.poll() is None
        items = self.bus.call_sync(
            self.root.app.bus_name,
            "/org/a11y/atspi/cache",
            "org.a11y.atspi.Cache",
            "GetItems",
            None,
            None,
            Gio.DBusCallFlags.NONE,
            3000,
            None,
        ).get_child_value(0)
        parents, candidates = {}, []
        for i in range(items.n_children()):
            item = items.get_child_value(i)
            path = item.get_child_value(0).get_child_value(1).get_string()
            parents[path] = item.get_child_value(2).get_child_value(1).get_string()
            name = item.get_child_value(6).get_string()
            if name and not item.get_child_value(9).get_child_value(0).get_uint32() & (
                1 << Atspi.StateType.DEFUNCT
            ):
                candidates.append((path, name))
        live = {}
        for path, name in candidates:
            parent = path
            seen = set()
            while parent in parents and parent not in seen and parent != self.root.path:
                seen.add(parent)
                parent = parents[parent]
            if parent == self.root.path:
                live[name] = path
        return live

    def progress(self, action, frame):
        # One render can contain several bucket updates before GetItems
        # returns on Wayland. Listen to new and renamed AT-SPI controls for
        # this process, including the live label on the existing detail node.
        changes = []
        bus = self.root.app.bus_name

        def published(_bus, _sender, _path, _iface, _signal, params):
            record = params.get_child_value(0)
            name = record.get_child_value(6).get_string()
            if name:
                changes.append((name, record.get_child_value(0).get_child_value(1).get_string()))

        def renamed(event):
            if event.source.app.bus_name == bus and isinstance(event.any_data, str):
                changes.append((event.any_data, event.source.path))

        listener = Atspi.EventListener.new(renamed)
        assert listener.register("object:property-change:accessible-name")
        handle = self.bus.signal_subscribe(
            bus,
            "org.a11y.atspi.Cache",
            "AddAccessible",
            "/org/a11y/atspi/cache",
            None,
            Gio.DBusSignalFlags.NONE,
            published,
        )
        try:
            return self.read_progress(action, frame, changes)
        finally:
            self.bus.signal_unsubscribe(handle)
            listener.deregister("object:property-change:accessible-name")

    def read_progress(self, action, frame, changes):
        # Capture actual counts and activate the action in the same live
        # AT-SPI update. The final summary cannot prove an interruption.
        progress = []
        dialogs = []
        prompt = None
        start = time.monotonic_ns()
        deadline = time.monotonic() + 90
        early = action == "finish"
        question = "Finish comparison early?" if early else "Cancel comparison?"
        first = "Finish early" if early else "Cancel"
        confirm = "Finish early" if early else "Cancel comparison"
        context = GLib.MainContext.default()
        live = {}
        next_scan = time.monotonic() + 0.2
        while time.monotonic() < deadline:
            while context.pending():
                context.iteration(False)
            # A frame may already have been published before subscribing.
            # Resolve it directly after a gap in the event stream.
            if not changes and time.monotonic() >= next_scan:
                snapshot = self.progress_frame()
                # Changes queued while GetItems was in flight have a known
                # order on the bus. Do not insert a newer snapshot ahead of
                # them and make a healthy job appear to move backwards.
                while context.pending():
                    context.iteration(False)
                if not changes:
                    live = snapshot
                    changes.extend(live.items())
                next_scan = time.monotonic() + 0.15
            for label, path in changes:
                live[label] = path
                if label in ("Partitioning rows by join key", "Comparing hash buckets") or BUCKET.fullmatch(
                    label
                ):
                    if not any(row[1] == label for row in progress):
                        progress.append([time.monotonic_ns() - start, label])
                        next_scan = time.monotonic() + 0.15
            changes.clear()
            if "Comparison Summary" in live:
                break
            if dialogs and question in live and confirm in live:
                # Allow the compositor to paint the confirmation while the
                # current bucket finishes, then resolve it again for the click.
                opened = time.monotonic_ns()
                image = screenshot(frame)
                prompt = dict(sha256=image, held=time.monotonic_ns() - opened)
                dialogs.append(self.find(question).get_name())
                dialogs.append(click(self, confirm))
                break
            if (
                not dialogs
                and first in live
                and (
                    (early and any((m := BUCKET.fullmatch(name)) and int(m[1]) > 0 for name in live))
                    or (action == "cancel" and "Comparing hash buckets" in live)
                )
            ):
                activated = self.bus.call_sync(
                    self.root.app.bus_name,
                    live[first],
                    "org.a11y.atspi.Action",
                    "DoAction",
                    GLib.Variant("(i)", (0,)),
                    None,
                    Gio.DBusCallFlags.NONE,
                    3000,
                    None,
                )
                assert activated.unpack() == (True,)
                dialogs.append(first)
            time.sleep(0.002)
        else:
            raise AssertionError("Timed out waiting for live comparison progress")
        return dict(progress=progress, dialogs=dialogs, prompt=prompt, elapsed=time.monotonic_ns() - start)

    def query_script(self, statement):
        self.find(EDITOR)
        self.edit(statement)
        editor = text(self.find(EDITOR))
        target = click(self, "Run all")
        persisted(
            "completed setup SQL", lambda s: active(s)["sql"] == statement and active(s)["cache"]["headers"]
        )
        self.find("Copy table")
        self.find("Saved locally")
        return dict(editor=editor, target=target, state=saved_state())

    def save_table(self, output):
        getter = ["xclip", "-selection", "clipboard", "-out"] if X11 else ["wl-paste", "--no-newline"]
        sentinel = "waiting for comparison table"
        with clipboard_text(sentinel):
            if not X11:
                press("Tab")
            target = click(self, "Copy table")

            def changed():
                new = run(*getter, check=False)
                return new if new and new != sentinel.encode() else None

            data = until("copied table", changed, timeout=25)
            output.write_bytes(data)
            return dict(target=target, size=len(data), sha256=digest(output))

    def save_report(self, output):
        target = click(self, "Export Report")
        until("destination prompt", lambda: {"Save file", "Enter path…"} & set(labels(self)))
        if "Enter path…" in labels(self):
            click(self, "Enter path…")
        self.find("Save file")
        self.edit(str(output), "Destination")
        path = text(self.find("Destination", focused))
        save = click(self, "Save")
        until("report file", lambda: output.is_file() and output.stat().st_size)
        self.find("Comparison Summary")
        with output.open("rb") as stream:
            data = stream.read()
        return dict(
            target=target,
            path=Path(path).name,
            save=save,
            size=len(data),
            sha256=hashlib.sha256(data).hexdigest(),
            state=saved_state(),
        )


def record(header, commands, device):
    case = header["id"]
    folder = ROOT / "evidence" / case
    fixture = ROOT / case
    folder.mkdir(parents=True)
    fixture.mkdir()
    log = folder / "input.log"
    log.write_text(json.dumps(header) + "\n", encoding="utf8")

    def emit(operation, **data):
        with log.open("a", encoding="utf8") as stream:
            print(
                json.dumps(dict(ns=time.monotonic_ns(), event=operation, **data), ensure_ascii=False),
                file=stream,
            )

    if FOLDER.exists():
        FOLDER.rename(ROOT / ("prior-" + case))
    app = None
    originals = []
    try:
        for step, command in enumerate(commands):
            prior_files = set(folder.iterdir())
            op = command["op"]
            if op == "launch":
                inputs = []
                for name, content in command["files"].items():
                    assert Path(name).name == name and name.endswith((".sql", ".csv"))
                    path = fixture / name
                    path.write_text(content, encoding="utf8")
                    inputs.append(path)
                for name in command["attachments"]:
                    assert name == "rates.duckdb"
                    inputs.insert(0, ROOT / name)
                originals.extend(inputs)
                before = file_hashes(originals)
                # On fast hosts a hash stage can finish between two compositor
                # frames. Let DuckDB size its pool for one CPU on startup,
                # then restore the application's CPU set before any UI action.
                single = command.get("singleCpu")
                affinity = os.sched_getaffinity(0)
                try:
                    if single:
                        os.sched_setaffinity(0, {max(affinity)})
                    app = CompareApp(case + "-" + str(step), *inputs)
                finally:
                    if single:
                        os.sched_setaffinity(0, affinity)
                app.focus()
                app.find(EDITOR if inputs else "Comparison Summary")
                if inputs:
                    persisted(
                        "test inputs",
                        lambda s: (
                            s["tabs"]
                            and active(s)["info"]["kind"] == "script"
                            and len(s["sources"]) == sum(p.suffix != ".sql" for p in inputs)
                        ),
                    )
                data = dict(
                    **installed_process(app.process, header, inputs), original=before, state=saved_state()
                )
                if single:
                    app.find("●   DuckDB")
                    pid = app.process.pid
                    data["originalCpus"] = sorted(affinity)
                    data["cpus"] = sorted(os.sched_getaffinity(pid))
                    assert app.process.poll() is None
                    for thread in Path(f"/proc/{pid}/task").iterdir():
                        try:
                            os.sched_setaffinity(int(thread.name), affinity)
                        except ProcessLookupError:
                            pass  # A startup thread has already exited.
                    data["restoredCpus"] = sorted(os.sched_getaffinity(pid))
            elif op == "quit":
                driver = mapped_driver(app.process)
                app.find("Saved locally")
                before = saved_state()
                app.quit()
                data = dict(
                    driver=driver,
                    exit=app.process.returncode,
                    lock=locked(),
                    state=before,
                    closed=saved_state(),
                    workspace=digest(STATE),
                    database=digest(FOLDER / "pondpilot.db"),
                    original=file_hashes(originals),
                )
            elif op == "click":
                data = app.act(command)
            elif op == "select":
                data = app.select_source(command["label"], device)
            elif op == "drag":
                data = app.drag_source(command["from"], command["to"], device)
            elif op == "expand":
                app.find("Database actions for rates")
                db = app.find(lambda n: n.startswith(("›  rates", "⌄  rates")))
                data = dict(database=db.get_name())
                if data["database"].startswith("›"):
                    assert db.do_action(0)
                data["table"] = app.find("Actions for " + command["label"]).get_name()
            elif op == "edit":
                field = command["field"]
                app.edit(command["text"], field)
                node = app.find(field)
                data = dict(field=node.get_name(), value=text(node), rect=bounds(node))
            elif op == "press":
                app.focus()
                press(command["shortcut"])
                data = dict(shortcut=command["shortcut"])
            elif op == "query":
                data = app.query_script(command["text"])
            elif op == "inspect":
                data = app.inspect(command["panel"])
            elif op == "scroll":
                data = app.scroll_form(command["end"], device)
            elif op == "progress":
                name = command.get("prompt")
                assert not name or (Path(name).name == name and name.endswith(".png"))
                data = app.progress(command["action"], folder / name if name else None)
            elif op in ("report", "copy"):
                assert Path(command["name"]).name == command["name"]
                output = folder / command["name"]
                assert not output.exists()
                data = app.save_report(output) if op == "report" else app.save_table(output)
            elif op == "availability":
                path = fixture / command["name"]
                assert path in originals and path.suffix == ".csv"
                offline = path.with_suffix(".offline")
                if command["online"]:
                    offline.rename(path)
                else:
                    path.rename(offline)
                data = dict(
                    online=path.exists(),
                    offline=offline.exists(),
                    sha256=digest(path if path.exists() else offline),
                )
            elif op == "settle":
                start = time.monotonic_ns()
                time.sleep(1.2)
                data = dict(elapsed=time.monotonic_ns() - start)
            else:
                raise AssertionError("unknown operation " + op)
            if "frame" in command:
                data["frame"] = screenshot(folder / command["frame"])
            emit(op, command=command, **data)
    except Exception as exc:
        print("  interrupted", case, step, command, repr(exc), flush=True)
        frame = "interrupted.png" if (folder / "frame.png").exists() else "frame.png"
        partial = {p.name: digest(p) for p in set(folder.iterdir()) - prior_files}
        live = []
        if app and app.process.poll() is None:
            live = labels(app)
        emit(
            "interrupted",
            step=step,
            reason=str(exc) or type(exc).__name__,
            partial=partial,
            name=frame,
            frame=screenshot(folder / frame),
            labels=live,
            state=saved_state() if STATE.exists() and workspace()["tabs"] else None,
        )
        kill_apps()


def main():
    assert __debug__ and Path(os.environ["XDG_STATE_HOME"]) == FOLDER.parent
    assert Path.home() == ROOT.parent / "Offline User's 100%" and ROOT.name == MODE + "-compare"
    assert os.environ["AT_SPI_BUS_ADDRESS"] == "unix:path=/runtime/a11y.sock"
    assert not FOLDER.exists() and "LD_LIBRARY_PATH" not in os.environ
    headers = json.loads(REQUEST.read_bytes())[MODE]
    plan = json.loads(Path("../compare.json").read_bytes())
    assert list(headers) == list(plan) and plan
    device = None if X11 else WaylandPointer()
    Atspi.init()
    Atspi.set_timeout(1000, 1500)
    SqlApp.bus = Gio.DBusConnection.new_for_address_sync(
        os.environ["AT_SPI_BUS_ADDRESS"],
        Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT | Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION,
        None,
        None,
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
