"""Run only inside package.sh's offline install. Send raw observations to the host."""

import json
import os
from pathlib import Path
import re
import shutil
import time

from installed_evidence import MODE, REQUEST, installed_process, mapped_driver, screenshot
from installed_grid import GridApp, SAMPLE, WaylandPointer, bounds, coords, focused, point, press
from installed_sql import SqlApp, click, digest, labels, tab_state
from workspace import (
    Atspi, EDITOR, THEME, FOLDER, STATE, X11, active, clipboard_text, kill_apps, locked,
    persisted, run, until, workspace,
)
from gi.repository import Gio, GLib

ROOT = Path.cwd()
SEED = ROOT / "Plot.sql"
SURFACE = re.compile(r".+ chart, \d+ points\.")
NOTICES = ("No data to display", "No numeric columns available", "Configure your chart",
           "Could not display chart", "Chart limit of 10,000 points exceeded")
MESSAGES = []


def announcements(event):
    MESSAGES.append(dict(ns=time.monotonic_ns(), source=event.source.app.bus_name, text=event.any_data))


def snapshot():
    saved = workspace()
    tabs = []
    for tab in saved["tabs"]:
        info = tab["info"]
        tabs.append(dict(**tab_state(tab), chart=info["chart"], mode=info["chart_mode"], cache=tab["cache"]))
    return dict(light=saved["light"], active=saved["active"], tabs=tabs,
                sources=[[s["alias"], Path(s["path"]).name] for s in saved["sources"]])


def clipboard(mime):
    args = ["xclip", "-selection", "clipboard", "-out", "-target", mime] if X11 else [
        "wl-paste", "--no-newline", "--type", mime]
    return run(*args, check=False)


def selected(node):
    return node.get_state_set().contains(Atspi.StateType.SELECTED)


def restricted_helpers():
    # Only the installed application's subprocesses get this private PATH.
    # Disable both genuine clipboard helpers, including the X11 fallback.
    directory = ROOT / "helpers"
    directory.mkdir()
    # wl-copy buffers its stdin via cat. The renderer and this helper must
    # remain available through the same PATH during denial and recovery.
    for name in ("rsvg-convert", "cat"):
        (directory / name).symlink_to("/usr/bin/" + name)
    for name in ("xclip", "wl-copy"):
        shutil.copyfile("/usr/bin/" + name, directory / name)
        (directory / name).chmod(0o600)
    (ROOT / "destination").mkdir(mode=0o500)
    return directory


def permissions():
    paths = [ROOT / "helpers" / name for name in ("xclip", "wl-copy")] + [ROOT / "destination"]
    return {p.name: oct(p.stat().st_mode & 0o777) for p in paths}


class ChartApp(GridApp):
    def stable_labels(self, command):
        # SQL results, chart schema/series and the workspace autosave complete
        # asynchronously. A settled frame has live marks (or a real empty
        # state), the selected controls and the same persisted tab state.
        def current():
            names = labels(self)
            pending = ("Saving…", "Query running", "Loading chart data…", "Cancelling…")
            if not names or any(n in names for n in pending):
                return
            saved = workspace()
            info = active(saved)["info"]
            if info["chart_mode"] != ("‹ Table" in names):
                return
            if command["op"] == "open" and not info["chart_mode"]:
                return
            if command["op"] in ("table", "interrupt") and info["chart_mode"]:
                return
            if command["op"] == "interrupt" and info["chart"]["x"] != command["value"]:
                return
            if command["op"] == "click":
                other = {"Fullscreen": "Exit fullscreen", "Exit fullscreen": "Fullscreen"}
                if command["target"] == THEME:
                    if not saved["light"]:
                        return
                elif other[command["target"]] not in names:
                    return
            if not info["chart_mode"]:
                if EDITOR in names and (not active(saved)["cache"]["headers"]
                                        or any(n.startswith("Result grid.") for n in names)):
                    return names
                return
            if not any(SURFACE.match(n) or n in NOTICES for n in names):
                return
            c = info["chart"]
            for label, key in (("X-axis", "x"), ("Y-axis", "y"), ("Group by", "group_by")):
                if label == "Group by" and not any(n.startswith(label) for n in names):
                    continue
                if label + ("  " + c[key] if c[key] else "") not in names:
                    return
            if "Aggregation · " + c["aggregation"] not in names:
                return
            if command["op"] == "choose":
                target, value = command["target"], command["value"]
                if target in ("Sort", "Aggregation"):
                    caption = target + " · " + value
                else:
                    clear = value.startswith("Clear ") or value == "No grouping"
                    caption = target if clear else target + "  " + value
                if caption not in names or "Done" in names:
                    return
            if command["op"] == "kind" and c["kind"] != command["target"].removesuffix(" bar"):
                return
            if command["op"] == "style" and any(c[key] != value for key, value in command.items() if key != "op"):
                return
            if command["op"] == "compare":
                if "add" in command and c["additional_y"] != command["add"]:
                    return
                if command.get("remove") in c["additional_y"]:
                    return
            return names

        return until("settled toolbar, plot and workspace", current, timeout=15)

    def surface(self):
        return self.find(SURFACE.match)

    def settled(self):
        return self.find(lambda n: SURFACE.match(n) or n in NOTICES)

    def read_announcement(self, start):
        return until("chart value", lambda: next((m for m in MESSAGES if
                     m["source"] == self.root.app.bus_name and m["ns"] > start), None), timeout=12)

    def details(self, command, folder):
        surface = self.surface()
        until("chart keyboard focus", lambda: focused(surface) or surface.grab_focus())
        self.find(SURFACE.match, focused)
        results = []
        for i in range(command["count"]):
            MESSAGES.clear()
            start = time.monotonic_ns()
            key = "Right" if i else "Home"
            press(key)
            entry = dict(start=start, key=key, **self.read_announcement(start))
            capture = command.get("captures", {}).get(str(i))
            if capture:
                entry["frame"] = screenshot(folder / capture)
            results.append(entry)
        return dict(details=results, focused=focused(self.surface()))

    def hover(self, command, folder):
        x, y, _, _ = bounds(self.surface())
        dx, dy = command[MODE]
        target = [x + dx, y + dy]
        point(self.device, [2, 2], hover=True)
        plain = screenshot(folder / "before-hover.png")
        point(self.device, target, hover=True)
        frame = screenshot(folder / command["frame"])
        MESSAGES.clear()
        start = time.monotonic_ns()
        point(self.device, target)
        announcement = self.read_announcement(start)
        return dict(start=start, point=target, plain=plain, frame=frame, announcement=announcement)

    def empty_surface(self, node):
        # Exercise both sides of the former plot, away from the Retry button.
        # A stale keyboard or pointer target must not announce an old value.
        x, y, w, _ = bounds(node)
        points = [[x + w // 2 + dx, y - 60] for dx in (-220, 220)]
        MESSAGES.clear()
        start = time.monotonic_ns()
        for target in points:
            point(self.device, target)
        context = GLib.MainContext.default()
        while context.pending():
            context.iteration(False)
        values = [m for m in MESSAGES if m["source"] == self.root.app.bus_name and m["ns"] > start]
        return dict(start=start, title=node.get_name(), box=bounds(node), points=points, announcements=values)

    def observe_stability(self):
        # Listen for actual AT-SPI child replacements as well as polling the
        # visible tree. A final screenshot alone cannot detect a reload loop.
        surface = self.surface()
        changes = []

        def changed(event):
            if event.source.app.bus_name == self.root.app.bus_name:
                child = event.any_data
                if not child:
                    return
                watched = child.path == surface.path
                if not watched and "add" in event.type:
                    name = child.get_name() or ""
                    watched = bool(SURFACE.match(name)) or name == "Loading chart data…"
                if watched:
                    changes.append(dict(ns=time.monotonic_ns(), event=event.type, path=child.path))

        listener = Atspi.EventListener.new(changed)
        assert listener.register("object:children-changed")
        samples = []
        try:
            while True:
                context = GLib.MainContext.default()
                while context.pending():
                    context.iteration(False)
                names = self.snapshot()
                names = {node.path: names[node.path] for node in self.live_nodes() if node.path in names}
                paths = [path for path, name in names.items() if SURFACE.match(name)]
                samples.append(dict(ns=time.monotonic_ns(), plots=[[p, names[p]] for p in paths],
                                    loading="Loading chart data…" in names.values()))
                if len(samples) >= 12 and samples[-1]["ns"] - samples[0]["ns"] >= 2_100_000_000:
                    break
                time.sleep(0.016)
        finally:
            listener.deregister("object:children-changed")
        return dict(samples=samples, changes=changes)

    def query(self, command):
        previous = active(workspace())["info"]["recent"]
        if command["op"] == "query":
            self.edit(command["sql"])
        editor = self.find(EDITOR)
        text = Atspi.Text.get_text(editor, 0, -1)
        button = click(self, "Run all")

        def complete():
            current = active(workspace())
            return current["info"]["recent"] != previous and current["cache"]["headers"]

        until("completed SQL", complete, timeout=60)
        self.find("Run all")
        if command.get("chart"):
            self.settled()
        else:
            self.find("Chart")
        return dict(editor=text, button=button)

    def choose(self, command):
        target = command["target"]
        button = click(self, lambda n: n == target or n.startswith(target + "  ") or n.startswith(target + " · "))
        self.find("Done")
        menu = labels(self)
        previous = active(workspace())["info"]["chart"]["sort"]
        start = time.monotonic_ns()
        value = click(self, command["value"])
        if target == "Sort" and button != "Sort · " + value:
            # In fullscreen there is no save-status indicator. The displayed
            # sort can change before the workspace records the new selection.
            persisted("chart sort", lambda s: active(s)["info"]["chart"]["sort"] != previous)
        return dict(button=button, menu=menu, option=value, start=start)

    def style(self, command):
        current = active(workspace())["info"]["chart"]
        data = dict(button=click(self, "Chart settings"), fields={})
        self.find("Color scheme")
        for name, hint in (("title", "Enter a title"), ("x_label", current["x"]), ("y_label", current["y"])):
            if name in command:
                self.edit(command[name], hint)
                data["fields"][name] = dict(field=hint, text=Atspi.Text.get_text(self.find(hint, focused), 0, -1))
        if "scheme" in command:
            data["scheme"] = click(self, command["scheme"])
            data["selected"] = self.find(data["scheme"], selected).get_name()
        data["close"] = click(self, "Done")
        return data

    def compare(self, command, folder):
        data = dict(button=click(self, "Compare metrics"), choices=[])
        self.find("Done")
        for name in command.get("add", []) or [command["remove"]]:
            node = self.find(name)
            before = selected(node)
            button = click(self, name)
            self.find(name, lambda n: selected(n) != before)
            self.settled()
            data["choices"].append(dict(button=button, selected=selected(self.find(name))))
        if "attempt" in command:
            node = self.find(lambda n: n.strip() == command["attempt"])
            data["disabled"] = dict(name=node.get_name(), rect=bounds(node),
                                    actions=node.get_n_actions() if node.get_action_iface() else 0)
            data["point"] = coords(bounds(node))
            data["frame"] = screenshot(folder / command["frame"])
            point(self.device, data["point"])
            # A disabled row is inert, so the click can dismiss the popover
            # through its backdrop. Inspect the selection again either way.
            if "Done" not in labels(self):
                data["reopen"] = click(self, "Compare metrics")
                self.find("Done")
            data["after"] = labels(self)
            data["retained"] = [name for name in command["add"] if selected(self.find(name))]
        data["close"] = click(self, "Done")
        return data

    def interrupt(self, command, folder):
        # Observe loading before each edit. Do not infer cancellation from the
        # size of the input or from the eventual value of the second series.
        start = time.monotonic_ns()
        button = click(self, "Chart")
        target = command["axis"]

        def act(label, test, action):
            def ready():
                names = self.snapshot()
                nodes = {names[n.path]: n for n in self.live_nodes() if n.path in names}
                key = next((key for key in nodes if test(key)), None)
                busy = ("Loading chart data…" in nodes and "Cancel" in nodes
                        and any(n.startswith("Reading the full filtered result") for n in nodes))
                settled = any(SURFACE.match(n) or n in NOTICES for n in nodes)
                if key and (not action or action in nodes) and (busy or settled):
                    return list(nodes), nodes[action or key], action or key

            names, node, key = until(label, ready)
            # Resolve controls using the live path and its cache name together.
            # Extra round trips here race the query between observation and click.
            when = time.monotonic_ns()
            assert node.do_action(0)
            return names, key, when

        before, axis, opened = act("loading axis", lambda n: n.startswith(target + "  "), None)
        during, choice, picked = act("column choice", lambda n: n == command["value"], None)
        after, close, returned = act("changed axis", lambda n: n == target + "  " + choice, "‹ Table")
        stamp = time.monotonic_ns()
        self.grid()
        return dict(start=start, button=button, axis=axis, before=before, during=during, choice=choice,
                    after=after, opened=opened, picked=picked, returned=returned, stamp=stamp, close=close,
                    frame=screenshot(folder / command["frame"]))

    def copy_png(self, command, folder):
        plain = "UTF8_STRING" if X11 else "text/plain;charset=utf-8"
        with clipboard_text("no image"):
            before = clipboard(plain).decode()
            button = click(self, "Copy PNG")
            notice = self.find(lambda n: n == "PNG copied" or n.startswith("Clipboard unavailable")).get_name()
            args = ["xclip", "-selection", "clipboard", "-out", "-target", "TARGETS"] if X11 else [
                "wl-paste", "--list-types"]
            targets = run(*args).decode().splitlines()
            data = dict(before=before, button=button, notice=notice, targets=targets)
            if command["op"] == "denyCopy":
                data.update(permissions=permissions(), after=clipboard(plain).decode())
            else:
                output = folder / command["name"]
                assert not output.exists()
                payload = clipboard("image/png")
                assert payload, f"Clipboard returned no PNG bytes after {notice}, offered {targets}"
                output.write_bytes(payload)
                data["image"] = digest(output)
            return data

    def save_png(self, command, folder):
        denied = command["op"] == "denySave"
        directory = ROOT / "destination" if folder.name == "chart.image-denied" else folder.resolve()
        output = directory / command.get("name", "retry-save.png")
        assert not output.exists()
        button = click(self, "Export PNG")
        self.find("Save file")
        self.edit(str(output), "Destination")
        field = Atspi.Text.get_text(self.find("Destination", focused), 0, -1)
        confirm = click(self, "Save")
        notice = self.find(lambda n: n == "PNG saved" or n.startswith("Could not confirm the save")).get_name()
        data = dict(button=button, destination=field, confirm=confirm, notice=notice)
        if denied:
            data.update(permissions=permissions(), files=sorted(p.name for p in directory.iterdir()),
                        frame=screenshot(folder / command["frame"]), dialog=labels(self))
            data["cancel"] = click(self, "Cancel")
        else:
            data.update(image=digest(output), mode=oct(output.stat().st_mode & 0o777))
            if output.parent != folder.resolve():
                shutil.copyfile(output, folder / output.name)
                data["files"] = sorted(p.name for p in directory.iterdir())
        return data

    def act_chart(self, command, folder):
        op = command["op"]
        data = {}
        if op in ("query", "rerun"):
            data = self.query(command)
        elif op == "cell":
            row = self.view()["rows"][1]
            data["rect"] = row["cells"][1]["rect"]
            data["point"] = coords(data["rect"])
            point(self.device, data["point"])
        elif op == "open":
            data["button"] = click(self, "Chart")
            self.settled()
        elif op == "choose":
            data = self.choose(command)
        elif op == "kind":
            if command["target"].endswith(" bar"):
                data["menu"] = click(self, "More chart types")
            data["button"] = click(self, command["target"])
            self.settled()
        elif op == "style":
            data = self.style(command)
        elif op == "legend":
            data["button"] = click(self, "Series")
            self.find("Search series")
            data["menu"] = labels(self)
            data["close"] = click(self, "Done")
        elif op == "compare":
            data = self.compare(command, folder)
        elif op == "click":
            if command["target"] == THEME:
                self.switch_theme()
            data["button"] = click(self, command["target"])
        elif op == "points":
            data = self.details(command, folder)
        elif op == "hover":
            data = self.hover(command, folder)
        elif op == "settle":
            data = self.observe_stability()
        elif op == "interrupt":
            data = self.interrupt(command, folder)
        elif op == "view":
            node = self.settled()
            if node.get_name() in NOTICES:
                data = self.empty_surface(node)
        elif op in ("copy", "denyCopy"):
            data = self.copy_png(command, folder)
        elif op in ("save", "denySave"):
            data = self.save_png(command, folder)
        elif op == "restore":
            for name in ("xclip", "wl-copy"):
                (ROOT / "helpers" / name).chmod(0o700)
            (ROOT / "destination").chmod(0o700)
            data["permissions"] = permissions()
        elif op == "table":
            data["button"] = click(self, "‹ Table")
            self.grid()
        elif op == "filter":
            self.edit(command["text"], "Filter rows")
            data["field"] = Atspi.Text.get_text(self.find("Filter rows", focused), 0, -1)
            data["button"] = click(self, "Filter")
            until("filter applied", lambda: active(workspace())["cache"]["filter"] == data["field"], timeout=60)
            self.find("Clear filter")
        elif op in ("page", "jump"):
            before = active(workspace())["cache"]["offset"]
            if op == "jump":
                self.edit(str(command["row"]), "Row #")
                data["row"] = Atspi.Text.get_text(self.find("Row #", focused), 0, -1)
            data["button"] = click(self, command.get("target", "Go"))
            persisted("new page", lambda s: active(s)["cache"]["offset"] != before)
        elif op == "tab":
            before = active(workspace())["info"]["id"]
            data["button"] = click(self, command["target"])
            persisted("switched query", lambda s: active(s)["info"]["id"] != before)
            self.find(EDITOR)
        else:
            raise ValueError("Unknown chart action " + op)
        names = self.stable_labels(command)
        if op == "choose":
            data.update(visible=next(n for n in names if SURFACE.match(n) or n in NOTICES),
                        settled=time.monotonic_ns())
        if "frame" in command and "frame" not in data:
            data["frame"] = screenshot(folder / command["frame"])
        data["labels"] = names
        if any(n.startswith("Result grid.") for n in names):
            data["grid"] = self.view()
            data["labels"] = [n for n in names if n in ("Chart", "Next page", "Previous page", "Saved preview", "No rows")]
        if any(SURFACE.match(n) for n in names):
            data["rect"] = bounds(self.surface())
        data["state"] = snapshot()
        if op in ("points", "hover"):
            press("Escape")
            point(self.device, [2, 2], hover=True)
        return data


def launch(command, case, step, header, device):
    files = [] if step else ([SAMPLE] if command.get("sample") else []) + [SEED]
    path = os.environ["PATH"]
    if command.get("denied"):
        os.environ["PATH"] = str(restricted_helpers())
    # Limit only this disposable child to a single CPU. DuckDB initializes
    # its worker pool at startup and SQL cannot change locked configuration.
    affinity = os.sched_getaffinity(0)
    try:
        if command.get("singleCpu"):
            os.sched_setaffinity(0, {max(affinity)})
        app = ChartApp(case + "-" + str(step), *files)
    finally:
        if command.get("singleCpu"):
            os.sched_setaffinity(0, affinity)
        os.environ["PATH"] = path
    app.device = device
    app.find(EDITOR)
    app.focus()
    persisted("open query", lambda s: s["tabs"] and active(s)["info"]["name"] == "Plot")
    if command.get("sample"):
        mounted = persisted("source mounted", lambda s: s["sources"])
        assert Path(mounted["sources"][0]["path"]).samefile(SAMPLE)
    if step:
        app.find("Saved preview")
    data = dict(**installed_process(app.process, header, files), state=snapshot(), lock=locked(),
                seed=digest(SEED), sample=digest(SAMPLE), bus=app.root.app.bus_name, labels=labels(app))
    if command.get("singleCpu"):
        # The workspace database is now open and has sized its worker pool.
        # Give the private application its original CPU mask back so software
        # rendering and accessibility input remain responsive during the read.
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
    if command.get("denied"):
        data["permissions"] = permissions()
    return app, data


def record(header, commands, device):
    case = header["id"]
    folder = Path("evidence") / case
    folder.mkdir(parents=True)
    log = folder / "input.log"
    log.write_text(json.dumps(header) + "\n", encoding="utf8")

    def event(op, **data):
        with log.open("a", encoding="utf8") as stream:
            print(json.dumps(dict(ns=time.monotonic_ns(), event=op, **data), ensure_ascii=False), file=stream)

    if FOLDER.exists():
        FOLDER.rename(ROOT / ("prior-" + case))
    app = None
    try:
        for step, command in enumerate(commands):
            prior = set(folder.iterdir())
            op = command["op"]
            if op == "launch":
                app, data = launch(command, case, step, header, device)
            elif op == "quit":
                driver = mapped_driver(app.process)
                app.quit()
                data = dict(driver=driver, pid=app.process.pid, exit=app.process.returncode, lock=locked(),
                            workspace=digest(STATE), database=digest(FOLDER / "pondpilot.db"),
                            state=snapshot(), seed=digest(SEED), sample=digest(SAMPLE))
            else:
                data = app.act_chart(command, folder)
            event(op, command=command, **data)
    except Exception as exc:
        # Retain failures as failed traces, even when the app or the bus
        # has disappeared and it is no longer possible to query controls.
        print("  interrupted", case, step, command["op"], repr(exc))
        frame = "interrupted.png" if (folder / "frame.png").exists() else "frame.png"
        partial = {path.name: digest(path) for path in set(folder.iterdir()) - prior}
        event("interrupted", step=step, reason=str(exc) or type(exc).__name__,
              partial=partial, name=frame, frame=screenshot(folder / frame))
        kill_apps()


def main():
    assert __debug__ and Path(os.environ["XDG_STATE_HOME"]) == FOLDER.parent
    assert Path.home() == ROOT.parent / "Offline User's 100%" and ROOT.name == MODE + "-chart"
    assert os.environ["AT_SPI_BUS_ADDRESS"] == "unix:path=/runtime/a11y.sock"
    assert not FOLDER.exists() and "LD_LIBRARY_PATH" not in os.environ
    headers = json.loads(REQUEST.read_bytes())[MODE]
    plan = json.loads(Path("../chart.json").read_bytes())
    assert list(headers) == list(plan) and plan
    SEED.write_text("SELECT 0 AS waiting")
    device = None if X11 else WaylandPointer()
    Atspi.init()
    Atspi.set_timeout(5000, 6000)
    SqlApp.bus = Gio.DBusConnection.new_for_address_sync(
        os.environ["AT_SPI_BUS_ADDRESS"],
        Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT | Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION,
        None, None,
    )
    listener = Atspi.EventListener.new(announcements)
    assert listener.register("object:announcement")
    try:
        for case, commands in plan.items():
            assert headers[case]["id"] == case and re.fullmatch(r"[a-z0-9][a-z0-9.-]+", case)
            print("  observing", case, flush=True)
            record(headers[case], commands, device)
    finally:
        kill_apps()
        listener.deregister("object:announcement")
        SqlApp.bus.close_sync(None)
        Atspi.exit()
        if device:
            device.close()


if __name__ == "__main__":
    main()
