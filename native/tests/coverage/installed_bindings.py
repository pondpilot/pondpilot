"""Replay editor commands against an isolated, installed PondPilot desktop."""

from hashlib import sha256
import json
import os
from pathlib import Path
import re
import time

from installed_evidence import (
    MODE,
    REQUEST,
    installed_process,
    mapped_driver,
    screenshot,
)
from installed_grid import WaylandPointer, bounds, focused, point, press
from installed_sql import SqlApp, click, digest, editor_observation, labels, selector
from workspace import (
    Atspi,
    EDITOR,
    FOLDER,
    STATE,
    X11,
    active,
    clipboard_text,
    kill_apps,
    locked,
    persisted,
    until,
    workspace,
)
from gi.repository import Gio

ROOT = Path.cwd()
PLAN = Path("../bindings.json")
ENGINE = "xdotool" if X11 else "wtype"


def tab_state(tab):
    info, cache = tab["info"], tab["cache"]
    return dict(
        id=info["id"],
        name=info["name"],
        kind=info["kind"],
        sql=sha256(tab["sql"].encode()).hexdigest(),
        recent=str(info["recent"]),
        cursor=[info["caret"], info["anchor"]],
        history=[v["content"] for v in info["versions"] if v["kind"] == "run"],
        versions=[
            [v["kind"], sha256(v["content"].encode()).hexdigest()]
            for v in info["versions"]
        ],
        endings=info["line_endings"],
        headers=cache["headers"],
        rows=cache["rows"],
    )


def state():
    saved = workspace()
    return dict(
        active=saved["active"],
        tabs=[tab_state(t) for t in saved["tabs"]],
        prefs=saved["prefs"],
        sources=[[s["alias"], Path(s["path"]).name] for s in saved["sources"]],
    )


def inspect_once(app):
    # State bits from the AT-SPI cache avoid a round trip per picker row.
    # Intersect it with live descendants to exclude just-dismissed popovers.
    packet = app.bus.call_sync(
        app.root.app.bus_name,
        "/org/a11y/atspi/cache",
        "org.a11y.atspi.Cache",
        "GetItems",
        None,
        None,
        Gio.DBusCallFlags.NONE,
        3000,
        None,
    )
    live = {node.path: node for node in app.live_nodes()}
    view, selected, focus, fields, cards = [], [], [], {}, {}
    editor = search = None
    items = packet.unpack()[0]
    observed = {item[0][1] for item in items}
    for item in items:
        path, name = item[0][1], item[6]
        if path not in live or not name:
            continue
        view.append(name)
        flags = item[9][0] | (item[9][1] << 32)
        if flags & (1 << int(Atspi.StateType.SELECTED)):
            selected.append(name)
        if flags & (1 << int(Atspi.StateType.FOCUSED)):
            focus.append(name)
        if name == "Search data sources":
            search = bounds(live[path])
        if name == "Resize suggestions" or (
            flags & (1 << int(Atspi.StateType.READ_ONLY))
            and item[7] != Atspi.Role.ENTRY
        ):
            cards[name] = bounds(live[path])
        if item[7] == Atspi.Role.ENTRY:
            node = live[path]
            data = dict(
                **editor_observation(node, False),
                focused=focused(node),
                rect=bounds(node),
            )
            if name == EDITOR:
                editor = data
            else:
                fields[name] = data
    # A live picker or panel may have appeared after the cache query.
    # Retry the observation, without repeating the triggering input.
    if any(live[path].get_name() for path in live.keys() - observed):
        return None
    return dict(
        editor=editor,
        fields=fields,
        view=view,
        selected=selected,
        focus=focus,
        cards=cards,
        search=search,
        saved=state(),
    )


def inspect(app, after_keys=False):
    for _ in range(4):
        data = until("complete accessibility tree", lambda: inspect_once(app))
        # Only the active text control owns the desktop IME cursor. Collect
        # the independently saved SQL range after a Find command as well.
        if any(
            data["fields"].get(n, {}).get("focused")
            for n in ("Find", "Replace with", "Match number (negative from end)")
        ):
            until("saved search cursor", lambda: "Saving…" not in labels(app))
            data = until("saved search observations", lambda: inspect_once(app))
            break
        if (
            after_keys
            and data["editor"]
            and not data["editor"]["focused"]
            and not data["focus"]
        ):
            time.sleep(0.06)
            continue
        if "Resize suggestions" in data["view"] and not any(
            "  " in s and "\n" not in s for s in data["selected"]
        ):
            time.sleep(0.06)
            continue
        # A changed document can arrive one frame before its accessible
        # cursor. Require a coherent observation after replacing a selection.
        editor = data["editor"]
        # Opening a keyboard hover can also temporarily clear the IME caret
        # on Wayland. Re-sample the whole tree, never synthesize an offset
        # from the status line. A persistent disagreement still fails replay.
        if (
            after_keys
            and editor
            and editor["focused"]
            and editor["caret"] == 0
            and any(
                re.fullmatch(r"Ln \d+, Col \d+", name) and name != "Ln 1, Col 1"
                for name in data["view"]
            )
        ):
            time.sleep(0.25)
            continue
        if (
            after_keys
            and editor
            and editor["focused"]
            and editor["selection"] is None
            and (
                any(re.fullmatch(r"[1-9]\d* selected", s) for s in data["view"])
                or (editor["caret"] == 0 and "Ln 1, Col 1" not in data["view"])
            )
        ):
            time.sleep(0.06)
            continue
        if not (
            "Search editor commands" in data["fields"]
            or "Filter statements, prefix with : to group" in data["fields"]
        ):
            break
        if any("    " in name for name in data["selected"]):
            break
        time.sleep(0.06)
    return data


def focus_field(app, name):
    field = app.find(name, lambda n: n.get_text_iface() is not None)
    if not focused(field):
        assert field.grab_focus()
    return app.find(name, focused)


def paste(app, name, value, commit=None):
    field = focus_field(app, name)

    def observed():
        text = Atspi.Text.get_text(field, 0, -1)
        return (text,) if text == value else None

    with clipboard_text(value):
        press("ctrl+a")
        press("ctrl+v")
        if commit:
            # Save the same edit before AT-SPI and compositor round trips
            # let the 300 ms autosave turn it into a different version.
            press(commit)
        # A busy compositor may delay a text query. Re-read the observation,
        # never repeat the paste or shortcut.
        (pasted,) = until("paste into " + name, observed)
    if commit:
        persisted(
            "saved edit",
            lambda s: (
                active(s)["sql"] == value
                and active(s)["info"]["versions"]
                and active(s)["info"]["versions"][-1]["content"] == value
            ),
        )
    return pasted


def send(shortcuts):
    sent = []
    for key in shortcuts:
        press(key)
        sent.append(key)
    return dict(engine=ENGINE, sent=sent)


def walk(app):
    # Fold state is not a property of the editor's accessible text. Measure
    # it through the rows reachable by Arrow Down, stopping at document end.
    node = app.find(EDITOR, focused)
    doc = Atspi.Text.get_text(node, 0, -1)
    result = send(["ctrl+Home"])
    until("document start", lambda: Atspi.Text.get_caret_offset(node) == 0)
    positions = [0]
    for _ in range(len(doc.splitlines()) + 1):
        press("Down")
        result["sent"].append("Down")
        until(
            "vertical caret progress",
            lambda: Atspi.Text.get_caret_offset(node) != positions[-1],
            timeout=2,
        )
        positions.append(Atspi.Text.get_caret_offset(node))
        if positions[-1] == len(doc):
            break
    return dict(**result, positions=positions)


def act(app, command, pointer):
    op = command["op"]
    result = {}
    if command.get("execution"):
        previous = active(workspace())["info"]["recent"]
    if op == "run":
        # The editor can be ready while Run all is still disabled.
        app.find("●   DuckDB")
        previous = active(workspace())["info"]["recent"]
        result["target"] = click(app, "Run all")
        persisted(
            "fixture result",
            lambda s: (
                active(s)["info"]["recent"] != previous
                and active(s)["cache"]["headers"]
            ),
        )
        app.find(lambda name: name.startswith("Result grid."))
    elif op == "outside":
        result["target"] = click(app, selector)
        app.find("Database and schema")
        result["pasted"] = paste(app, "Search by name", "zz")
        result["before"] = inspect(app)
        result.update(send(command["keys"]))
        if command["keys"] == ["Escape"]:
            app.find(EDITOR, focused)
        elif command["keys"] in (["Tab"], ["shift+Tab"]):
            app.find("Close", focused)
    elif op == "prepare":
        if "Database and schema" in labels(app):
            press("Escape")
            until(
                "close schema picker", lambda: "Database and schema" not in labels(app)
            )
        field = focus_field(app, EDITOR)
        result["before"] = editor_observation(field, False)
        commit = command.get("commit")
        result["pasted"] = paste(app, EDITOR, command["text"], commit)
        if commit:
            result.update(engine=ENGINE, sent=["ctrl+a", "ctrl+v", commit])
    elif op == "paste":
        result["pasted"] = paste(app, command["field"], command["text"])
    elif op == "click":
        result["target"] = click(app, command["target"])
    elif op == "keys":
        result.update(send(command["keys"]))
    elif op == "walk":
        result.update(walk(app))
    elif op == "focus":
        result["target"] = focus_field(app, command["field"]).get_name()
    elif op == "type":
        field = app.find(EDITOR)
        previous = Atspi.Text.get_text(field, 0, -1)
        with clipboard_text(command["text"]):
            result.update(send(["ctrl+v"]))
            # A busy machine can read the clipboard late, so keep owning it until
            # the text changes. The verifier judges text that never does.
            deadline = time.monotonic() + 3
            while Atspi.Text.get_text(field, 0, -1) == previous and time.monotonic() < deadline:
                time.sleep(0.02)
            time.sleep(0.08)
    elif op == "point":
        rect = bounds(app.find(command.get("target", EDITOR)))
        result["rect"] = rect
        x, y, width, height = rect
        start = [x + command["x"], y + command["y"]]
        assert x <= start[0] < x + width and y <= start[1] < y + height
        result["point"] = start
        end = None
        if "delta" in command:
            dx, dy = command["delta"]
            end = [start[0] + dx, start[1] + dy]
            result["end"] = end
        point(pointer, start, end, hover=command.get("hover", False))
    elif op == "version":
        kind = command["kind"]
        result["target"] = click(
            app, lambda name: " UTC   " + kind + "," in name and "Current" not in name
        )
    else:
        raise ValueError("Unexpected binding operation " + op)
    if "wait" in command:
        app.find(command["wait"])
    if "waitFocus" in command:
        app.find(command["waitFocus"], focused)
    if command.get("settle"):
        time.sleep(command["settle"] / 1000)
    if command.get("execution"):
        persisted(
            "binding query",
            lambda s: (
                active(s)["info"]["recent"] != previous
                and active(s)["cache"]["headers"]
                and active(s)["cache"]["rows"]
            ),
        )
        app.find(lambda n: n.startswith("Result grid."))
    return result


def record(header, plan, pointer):
    case = header["id"]
    folder = Path("evidence") / case
    folder.mkdir(parents=True)
    log = folder / "input.log"
    log.write_text(json.dumps(header) + "\n", encoding="utf8")

    def emit(command, **data):
        with log.open("a", encoding="utf8") as stream:
            line = dict(ns=time.monotonic_ns(), command=command, **data)
            print(
                json.dumps(line, ensure_ascii=False, separators=(",", ":")), file=stream
            )

    if FOLDER.exists():
        FOLDER.rename(ROOT / ("prior-" + case))
    seeds = ROOT / case
    seeds.mkdir()
    for name, text in plan["files"].items():
        assert re.fullmatch(r"[\w-]+\.sql|data\.csv", name)
        (seeds / name).write_text(text, encoding="utf8")
    inputs = [seeds / name for name in plan["files"]]
    app = None
    try:
        for step, command in enumerate(plan["commands"]):
            op = command["op"]
            if op == "launch":
                app = SqlApp(case, *inputs)
                app.focus()
                app.find(EDITOR)
                persisted(
                    "open fixture scripts",
                    lambda s: (
                        len(s["tabs"]) >= 2
                        and len(s["sources"]) + len(s["tabs"]) >= len(inputs)
                    ),
                )
                data = dict(
                    **installed_process(app.process, header, inputs),
                    lock=locked(),
                    inputs=[digest(p) for p in inputs],
                )
            elif op == "quit":
                driver = mapped_driver(app.process)
                app.quit()
                emit(
                    command,
                    driver=driver,
                    pid=app.process.pid,
                    exit=app.process.returncode,
                    lock=locked(),
                    inputs=[digest(p) for p in inputs],
                    saved=state(),
                    workspace=digest(STATE),
                    database=digest(FOLDER / "pondpilot.db"),
                )
                continue
            else:
                data = act(app, command, pointer)
            if "frame" in command:
                data["frame"] = screenshot(folder / command["frame"])
            else:
                time.sleep(0.09)
            emit(command, **data, **inspect(app, op == "keys"))
    except Exception as exc:
        reason = str(exc) or type(exc).__name__
        print("  interrupted", case, step, command["op"], reason)
        if app and app.process.poll() is None:
            try:
                print("  controls", [n[:120] for n in labels(app)][-75:])
            except Exception as diagnostic:
                print("  controls unavailable", str(diagnostic))
        name = "interrupted.png" if (folder / "frame.png").exists() else "frame.png"
        partial = {}
        if command.get("frame") and (folder / command["frame"]).exists():
            partial[command["frame"]] = digest(folder / command["frame"])
        emit(
            command,
            interrupted=reason,
            name=name,
            frame=screenshot(folder / name),
            partial=partial,
        )
        kill_apps()


def main():
    assert __debug__ and Path(os.environ["XDG_STATE_HOME"]) == FOLDER.parent
    assert (
        Path.home() == ROOT.parent / "Offline User's 100%"
        and ROOT.name == MODE + "-bindings"
    )
    assert os.environ["AT_SPI_BUS_ADDRESS"] == "unix:path=/runtime/a11y.sock"
    assert not FOLDER.exists() and "LD_LIBRARY_PATH" not in os.environ
    headers = json.loads(REQUEST.read_bytes())[MODE]
    plan = json.loads(PLAN.read_bytes())
    assert list(headers) == list(plan) and plan
    pointer = None if X11 else WaylandPointer()
    Atspi.init()
    Atspi.set_timeout(3000, 5000)
    SqlApp.bus = Gio.DBusConnection.new_for_address_sync(
        os.environ["AT_SPI_BUS_ADDRESS"],
        Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT
        | Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION,
        None,
        None,
    )
    try:
        for case, procedure in plan.items():
            assert headers[case]["id"] == case and re.fullmatch(
                r"binding\.[0-9a-f]{16}", case
            )
            print("  observing", case, flush=True)
            record(headers[case], procedure, pointer)
    finally:
        kill_apps()
        SqlApp.bus.close_sync(None)
        Atspi.exit()
        if pointer:
            pointer.close()


if __name__ == "__main__":
    main()
