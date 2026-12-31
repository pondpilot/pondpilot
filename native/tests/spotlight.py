"""Exercise Spotlight in the real Linux app, on a private display and AT-SPI bus."""

from contextlib import ExitStack
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time


ROOT = Path(__file__).resolve().parents[1]
APP = ROOT / "pondpilot"


def run(*args):
    return subprocess.check_output(args, text=True, timeout=8).strip()


def launch(stack, name, *args, output=None, stdin=None, **env):
    log = stack.enter_context(open(name + ".log", "w"))
    process = subprocess.Popen(
        args, stdin=stdin, stdout=output or log, stderr=log, env={**os.environ, **env}
    )

    def stop():
        if process.poll() is None:
            process.terminate()
            try:
                process.wait(timeout=3)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()

    stack.callback(stop)
    return process


def wait_for(label, get, timeout=10):
    limit = time.monotonic() + timeout
    while True:
        value = get()
        if value:
            return value
        if time.monotonic() > limit:
            raise AssertionError("Timed out waiting for " + label)
        time.sleep(0.06)


def session(mode, stack):
    work = Path.cwd()
    runtime = work / "run"
    assert os.environ["HOME"] == str(work / "home")
    assert os.environ["XDG_RUNTIME_DIR"] == str(runtime)
    assert os.environ["XDG_STATE_HOME"] == str(work / "state")
    assert not any(k in os.environ for k in ("DISPLAY", "WAYLAND_DISPLAY", "SWAYSOCK"))
    if mode == "x11":
        display = launch(stack, "xvfb", "Xvfb", "-screen", "0", "1280x860x24",
                         "-displayfd", "1", "-nolisten", "tcp", "-noreset", output=subprocess.PIPE)
        number = display.stdout.readline().strip()
        assert number.isdigit()
        os.environ["DISPLAY"] = ":" + number.decode()
        os.environ["MESA_VK_WSI_DEBUG"] = "sw"
        os.environ["XMODIFIERS"] = "@im=fcitx"
        profile = Path.home() / ".config/fcitx5"
        (profile / "conf").mkdir(parents=True)
        (profile / "conf/xim.conf").write_text("UseOnTheSpot=True\n")
        (profile / "profile").write_text(
            "[Groups/0]\nName=Default\nDefault Layout=us\nDefaultIM=hangul\n\n"
            "[Groups/0/Items/0]\nName=keyboard-us\n\n[Groups/0/Items/1]\nName=hangul\n\n"
            "[GroupOrder]\n0=Default\n"
        )
        launch(stack, "fcitx", "fcitx5", "-D", "--disable=all", "--enable=keyboard,dbus,hangul,xcb,xim")
        run("gdbus", "wait", "--session", "--timeout", "5", "org.fcitx.Fcitx5")
    else:
        (work / "sway.conf").write_text(
            "xwayland disable\noutput * resolution 850x550\nseat seat0 fallback true\n"
            "default_border none\nfocus_follows_mouse no\n"
        )
        launch(stack, "sway", "sway", "-c", str(work / "sway.conf"),
               WLR_BACKENDS="headless", WLR_RENDERER="gles2", WLR_HEADLESS_OUTPUTS="1",
               WLR_LIBINPUT_NO_DEVICES="1",
               WLR_RENDER_DRM_DEVICE=os.environ.get("WLR_RENDER_DRM_DEVICE", "/dev/dri/renderD128"))
        sock = wait_for("Sway", lambda: next(runtime.glob("sway-ipc.*.sock"), None))
        wayland = wait_for("Wayland", lambda: next(runtime.glob("wayland-?"), None))
        os.environ.update(SWAYSOCK=str(sock), WAYLAND_DISPLAY=wayland.name)
        launch(stack, "keyboard", "wtype", "-s", "180000", "-k", "Shift_L")
        # Supply a pointer before PondPilot binds the seat. Sway's cursor
        # commands alone do not advertise pointer capabilities to clients.
        run("clang", "-std=c23", str(ROOT / "tests/desktop-pointer.c"), "-o", "pointer", "-lwayland-client")
        pointer = launch(stack, "pointer", "./pointer", str(wayland), stdin=subprocess.PIPE, output=subprocess.PIPE)
        assert pointer.stdout.readline().strip() == b"ready"
        wait_for("virtual keyboard", lambda: "keyboard" in run("swaymsg", "-t", "get_inputs"))
    bus = "unix:path=" + str(runtime / "a11y.sock")
    os.environ["AT_SPI_BUS_ADDRESS"] = bus
    launch(stack, "bus", "dbus-daemon", "--session", "--address=" + bus, "--nofork", "--nopidfile")
    wait_for("private AT-SPI bus", lambda: (runtime / "a11y.sock").is_socket())
    registry = Path("/usr/lib/at-spi2-registryd")
    if not registry.exists():
        registry = Path("/usr/libexec/at-spi2-registryd")
    launch(stack, "registry", str(registry))
    run("gdbus", "wait", "--address", bus, "--timeout", "5", "org.a11y.atspi.Registry")


def main():
    if not APP.is_file():
        raise SystemExit("Build pondpilot before running this check.")
    temp = Path(os.environ["TMPDIR"])
    if not temp.is_absolute() or run("stat", "-f", "-c", "%T", str(temp)) in ("tmpfs", "ramfs"):
        raise SystemExit("Set TMPDIR to an absolute disk-backed directory.")
    for mode in ("wayland", "x11"):
        with tempfile.TemporaryDirectory(dir=temp, prefix="ppk.") as directory:
            work = Path(directory).resolve()
            for folder in ("home", "run", "state", "tmp"):
                (work / folder).mkdir(mode=0o700)
            env = {
                "PATH": os.environ["PATH"], "HOME": str(work / "home"), "LANG": "C.UTF-8",
                "TMPDIR": str(work / "tmp"), "XDG_RUNTIME_DIR": str(work / "run"),
                "XDG_STATE_HOME": str(work / "state"), "XDG_SESSION_TYPE": mode,
                "GDK_BACKEND": mode, "GSETTINGS_BACKEND": "memory", "GIO_USE_VFS": "local",
                "POND_DUCKDB_EXTENSIONS": str(ROOT / ".blood/extensions"),
            }
            for name in ("VK_DRIVER_FILES", "WLR_RENDER_DRM_DEVICE", "LD_LIBRARY_PATH", "SPOTLIGHT_SHOTS"):
                if name in os.environ:
                    env[name] = os.environ[name]
            try:
                subprocess.run(
                    ["dbus-run-session", "--", sys.executable, str(Path(__file__).resolve()), "--session", mode],
                    cwd=work, env=env, timeout=180, check=True,
                )
            except Exception:
                for log in sorted(work.glob("*.log")):
                    print(log.name, log.read_text(errors="replace")[-1800:], file=sys.stderr)
                raise


def exercise(mode, stack):
    import gi
    gi.require_version("Atspi", "2.0")
    from gi.repository import Atspi, GLib

    Atspi.init()
    desktop = Atspi.get_desktop(0)
    app = wid = None
    state_file = Path(os.environ["XDG_STATE_HOME"]) / "pondpilot/workspace.json"
    # Only the recorder is on the application's PATH. A broken recorder can
    # never fall through to a system browser.
    commands = Path.cwd() / "commands"
    commands.mkdir()
    recorder = commands / "xdg-open"
    recorder.write_text('#!/bin/sh\nprintf "%s\\n" "$@" >> "$HOME/links"\n')
    recorder.chmod(0o700)

    def nodes(root=desktop):
        if app.poll() is not None:
            raise AssertionError(f"PondPilot exited early with {app.returncode}")
        while GLib.MainContext.default().iteration(False):
            pass
        for i in range(root.get_child_count()):
            child = root.get_child_at_index(i)
            if child is not None and (root != desktop or child.get_process_id() == app.pid):
                yield child
                yield from nodes(child)

    def dump():
        for node in nodes():
            role = node.get_role_name()
            rect = node.get_extents(Atspi.CoordType.WINDOW)
            states = node.get_state_set()
            print(role, repr(node.get_name()), repr(node.get_description()),
                  (rect.x, rect.y, rect.width, rect.height),
                  "focused" if states.contains(Atspi.StateType.FOCUSED) else "",
                  "selected" if states.contains(Atspi.StateType.SELECTED) else "")

    def key(keysym):
        if mode == "x11":
            run("xdotool", "key", "--delay", "65", keysym)
        else:
            *mods, key = keysym.split("+")
            run("wtype", *[arg for mod in mods for arg in ("-M", mod)], "-k", key,
                *[arg for mod in reversed(mods) for arg in ("-m", mod)])
        time.sleep(0.16)

    def text(value):
        if mode == "x11":
            run("xdotool", "type", "--delay", "28", "--", value)
        else:
            run("wtype", "-d", "32", "--", value)
        time.sleep(0.16)

    def screenshot(name):
        if out := os.environ.get("SPOTLIGHT_SHOTS"):
            path = str(Path(out) / f"{mode}-{name}.png")
            if mode == "x11":
                run("magick", "import", "-window", wid, path)
            else:
                run("grim", path)

    def find(role, name, focused=False, selected=False):
        def lookup():
            for node in nodes():
                if node.get_role_name() != role or node.get_name() != name:
                    continue
                states = node.get_state_set()
                if focused and not states.contains(Atspi.StateType.FOCUSED):
                    continue
                if selected and not states.contains(Atspi.StateType.SELECTED):
                    continue
                return node
        return wait_for(f"{role} {name!r} (focused={focused}, selected={selected})", lookup)

    def click(name):
        button = find("button", name)
        rect = button.get_extents(Atspi.CoordType.WINDOW)
        x, y = str(rect.x + rect.width // 2), str(rect.y + rect.height // 2)
        if mode == "x11":
            run("xdotool", "mousemove", "--window", wid, x, y, "click", "1")
        else:
            run("swaymsg", "-q", "seat", "seat0", "cursor", "set", x, y)
            run("swaymsg", "-q", "seat", "seat0", "cursor", "press", "button1")
            run("swaymsg", "-q", "seat", "seat0", "cursor", "release", "button1")
        time.sleep(0.16)

    def entry(name, expected):
        node = find("entry", name, focused=True)
        wait_for(f"{name} text {expected!r}", lambda: Atspi.Text.get_text(node, 0, -1) == expected)

    def start(label, *args):
        nonlocal app, wid
        app = launch(stack, label, str(APP), *args, PATH=str(commands))
        if mode == "x11":
            wid = run("xdotool", "search", "--sync", "--all", "--onlyvisible",
                      "--pid", str(app.pid), "--name", "^PondPilot$")
            run("xdotool", "windowfocus", wid, "windowsize", wid, "850", "550")
        find("frame", "PondPilot")

    def quit_app():
        key("ctrl+q")
        assert app.wait(timeout=8) == 0

    def open_menu(value="", pointer=False):
        if pointer:
            click("Go to anything")
        else:
            key("ctrl+k")
        entry("Search or go to…", "")
        find("button", "New Query, Ctrl Alt N", selected=True)
        if value:
            text(value)
            entry("Search or go to…", value)

    def action(value, pointer=False):
        open_menu(value)
        find("button", value, selected=True)
        if pointer:
            click(value)
        else:
            key("Return")

    def persisted(label, condition):
        def check():
            if state_file.exists():
                state = json.loads(state_file.read_text())
                if condition(state, state["tabs"][state["active"]]):
                    return state

        return wait_for(label, check)

    def saved(names, selected=0):
        return persisted(f"saved tabs {names} active {selected}", lambda state, tab:
                         [item["info"]["name"] for item in state["tabs"]] == names and state["active"] == selected)

    def preview(name, rows):
        return persisted(f"permanent preview of {name}", lambda state, tab:
                         tab["info"]["kind"] == "file" and tab["info"]["name"] == name
                         and not tab["info"]["preview"] and tab["cache"]["rows"] == rows)

    start("app")
    try:
        find("button", "Get started")
        key("Return")
        find("button", "Go to anything")
        frame = find("frame", "PondPilot").get_extents(Atspi.CoordType.WINDOW)
        assert frame.width == 850 and frame.height == 550, (frame.width, frame.height)
        first, second = "select 3 as spotlight_query_1", "select 4 as spotlight_query_2"
        for sql in (first, second):
            open_menu(pointer=True)
            screenshot("spotlight")
            click("New Query, Ctrl Alt N")
            entry("SQL editor", "")
            text(sql)
            entry("SQL editor", sql)
        key("ctrl+1")
        entry("SQL editor", first)
        key("ctrl+2")
        entry("SQL editor", second)
        saved(["query", "query_1"], 1)
        open_menu()
        for _ in range(9):
            key("Down")
        find("button", "Close All Tabs", selected=True)
        screenshot("close")
        key("Return")
        state = saved(["Start"])
        assert len(state["closed"]) == 2
        for name in ("query", "query_1"):
            open_menu("&")
            click(name + ".sql")
            entry("SQL editor", first if name == "query" else second)
        open_menu()
        key("Return")
        entry("SQL editor", "")
        saved(["query", "query_1", "query_2"], 2)
        key("ctrl+1")
        action("Close All But Active Tab", pointer=True)
        entry("SQL editor", first)
        saved(["query"])
        for name in ("query_1", "query_2"):
            open_menu("&")
            click(name + ".sql")
        saved(["query", "query_1", "query_2"], 2)
        key("ctrl+2")
        action("Close All But Active Tab", pointer=True)
        entry("SQL editor", second)
        saved(["query_1"])
        for name in ("query", "query_2"):
            open_menu("&")
            click(name + ".sql")
        action("Close All Tabs", pointer=True)
        assert len(saved(["Start"])["closed"]) == 3

        long_name = "ThisIsAVeryLongActionNameThatShouldBeTruncatedInTheSpotlightSearchResults12"
        assert len(long_name) == 75
        open_menu("orders?")
        find("button", "Search for Queries, &", selected=True)
        key("Return")
        entry("Search or go to…", "&")
        text(long_name)
        create = f'Create "{long_name}" query'
        button = find("button", create, selected=True)
        visible = button.get_child_at_index(0).get_name()
        assert visible.endswith("…") and create.startswith(visible[:-1])
        screenshot("named")
        key("Return")
        entry("SQL editor", "")
        text("select 7")
        open_menu("&" + long_name[:12])
        find("button", long_name + ".sql", selected=True)
        key("Return")
        entry("SQL editor", "select 7")
        action("Show Minimap")
        entry("SQL editor", "select 7")
        open_menu("Hide Minimap")
        find("button", "Hide Minimap", selected=True)
        key("Escape")
        entry("SQL editor", "select 7")
        assert saved([long_name])["prefs"]["minimap"]
        action("Hide Minimap")
        entry("SQL editor", "select 7")
        persisted("hidden minimap", lambda state, tab: not state["prefs"]["minimap"])

        open_menu("Data Sources")
        key("Return")
        entry("Search data sources", "")
        key("Escape")
        entry("Search or go to…", "")
        click("Show search modes")
        click("Search for Files, /")
        entry("Search or go to…", "/")
        find("label", "Nothing found…")
        key("Return")
        entry("Search or go to…", "/")
        key("Escape")
        entry("SQL editor", "select 7")
        open_menu("Format SQL")
        find("button", "Format SQL, Ctrl Shift F", selected=True)
        key("Return")
        entry("SQL editor", "SELECT\n  7")
        key("ctrl+z")
        entry("SQL editor", "select 7")
        open_menu("Settings")
        find("button", "Settings, Ctrl ,", selected=True)
        key("Return")
        find("button", "Back to workspace")
        key("Escape")
        entry("SQL editor", "select 7")
        action("Report a bug")
        entry("Description", "")
        text("Local draft")
        open_menu("Queries")
        key("Escape")
        entry("Description", "Local draft")
        key("Escape")
        entry("SQL editor", "select 7")
        for name in ("Documentation", "Report an Issue", "PondPilot on GitHub"):
            action(name)
            entry("SQL editor", "select 7")
        repo = "https://github.com/pondpilot/pondpilot"
        assert (Path.home() / "links").read_text().splitlines() == [
            repo + "/blob/main/README.md", repo + "/issues", repo,
        ]
        if mode == "x11":
            open_menu("&")
            run("fcitx5-remote", "-s", "hangul")
            wait_for("Hangul input", lambda: run("fcitx5-remote", "-n") == "hangul")
            run("xdotool", "key", "--delay", "160", "r", "k", "space")
            run("fcitx5-remote", "-s", "keyboard-us")
            entry("Search or go to…", "&가 ")
            find("button", 'Create "가" query', selected=True)
            key("Escape")
            entry("SQL editor", "select 7")
        quit_app()

        csv = Path.cwd() / "sales.csv"
        db = Path.cwd() / "warehouse.duckdb"
        csv.write_text("order_id,amount\n11,72\n")
        run("duckdb", str(db), "-c", """
            CREATE TABLE orders AS SELECT 11 AS order_id, 74 AS amount;
            CREATE SCHEMA archive;
            CREATE VIEW archive.orders AS SELECT 22 AS order_id, 17 AS amount;
        """)
        original = [path.read_bytes() for path in (csv, db)]
        start("sources", str(db), str(csv))
        persisted("database and file registration", lambda state, tab:
                  len(state["sources"]) == 2 and tab["cache"]["rows"] == [["11", "72"]])
        open_menu("/sales")
        click("sales (sales.csv)")
        state = preview("sales", [["11", "72"]])
        assert state["tabs"][state["active"]]["info"]["binding"] == "sales"
        assert len(state["tabs"]) == 2
        open_menu("/ord")
        click("orders, warehouse.archive")
        state = preview("orders", [["22", "17"]])
        archive = '"warehouse"."archive"."orders"'
        primary = '"warehouse"."main"."orders"'
        assert state["tabs"][state["active"]]["info"]["object"] == archive
        open_menu("/warehouse.main.orders")
        key("Return")
        state = preview("orders", [["11", "74"]])
        assert state["tabs"][state["active"]]["info"]["object"] == primary
        assert state["table_access"][primary] > state["table_access"][archive] > 0
        first_access = state["table_access"][primary]
        open_menu("/ord")
        find("button", "orders, warehouse.main", selected=True)
        click("orders, warehouse.archive")
        state = preview("orders", [["22", "17"]])
        assert state["table_access"][archive] > first_access == state["table_access"][primary]
        assert len(state["tabs"]) == 4
        open_menu("Format SQL")
        key("Return")
        find("button", "Format SQL is only available in SQL script tabs")
        open_menu("New Comparison")
        key("Return")
        state = persisted("new comparison", lambda state, tab: tab["info"]["kind"] == "comparison")
        config = state["tabs"][state["active"]]["info"]["comparison"]
        assert not config["left"] and not config["right"]
        for side, value, label in (("left", "/sales", "sales (sales.csv)"),
                                   ("right", "/ord", "orders, warehouse.archive")):
            click("Select a file or table")
            click("Spotlight")
            entry("Search data sources", "")
            text(value)
            click(label)
            state = persisted(f"comparison {side}", lambda state, tab:
                              tab["info"]["kind"] == "comparison" and tab["info"]["comparison"][side])
        config = state["tabs"][state["active"]]["info"]["comparison"]
        assert config["left"] == '"pondpilot"."main"."sales"' and config["right"] == archive
        assert not config["summary"]["available"] and len(state["tabs"]) == 5
        action("Close All Tabs")
        saved(["Start"])
        quit_app()
        start("restored")
        find("button", "Go to anything")
        open_menu("/ord")
        find("button", "orders, warehouse.archive", selected=True)
        screenshot("order")
        key("Return")
        state = preview("orders", [["22", "17"]])
        assert state["table_access"][primary] == first_access
        action("Queries")
        entry("Search queries", "")
        text("Comparison")
        click("Comparison")
        state = persisted("comparison reopened", lambda state, tab: tab["info"]["kind"] == "comparison")
        assert state["tabs"][state["active"]]["info"]["comparison"] == config
        assert len(state["tabs"]) == 2 and not state["remotes"]
        assert [path.read_bytes() for path in (csv, db)] == original

        # Register both sheets from an actual workbook. Keep a duplicate
        # object name in the script library to check both search modes.
        quit_app()
        book = Path.cwd() / "book.xlsx"
        extensions = os.environ["POND_DUCKDB_EXTENSIONS"].replace("'", "''")
        run("duckdb", ":memory:", "-c", f"""
            SET autoinstall_known_extensions=false;
            SET autoload_known_extensions=false;
            SET extension_directory='{extensions}';
            LOAD excel;
            COPY (SELECT 'North' AS region) TO 'book.xlsx' (FORMAT xlsx, HEADER TRUE, SHEET 'Budget');
            COPY (SELECT 'West' AS region) TO 'book.xlsx' (FORMAT xlsx, HEADER TRUE, SHEET 'Q4', MODE 'append');
        """)
        source_bytes = book.read_bytes()
        unicode_name = "École des finances – 東京" + "界" * 52
        assert len(unicode_name) == 75
        files = [Path.cwd() / (name + ".sql") for name in ("orders", "orders_archive", unicode_name)]
        for i, path in enumerate(files):
            path.write_text(f"select {i}")
        start("workbook", *files, book)
        persisted("workbook registration", lambda state, tab: len(state["sources"]) == 4)
        open_menu("&ecole")
        title = unicode_name + ".sql"
        row = find("button", title, selected=True)
        assert row.get_child_at_index(0).get_name().endswith("…")
        screenshot("unicode")
        click(title)
        entry("SQL editor", "select 2")
        action("Data Sources")
        entry("Search data sources", "")
        text("book.xlsx")
        find("button", "book_Budget (book.xlsx::Budget)")
        click("book_Q4 (book.xlsx::Q4)")
        state = preview("book_Q4", [["West"]])
        assert state["tabs"][state["active"]]["info"]["binding"] == "book_Q4"
        open_menu("/book")
        find("button", "book_Q4 (book.xlsx::Q4)", selected=True)
        key("Escape")
        assert book.read_bytes() == source_bytes
        open_menu("&ord")
        find("button", "orders_archive.sql", selected=True)
        click("orders.sql")
        entry("SQL editor", "select 0")
        quit_app()
        start("recent")
        open_menu("&ord")
        find("button", "orders.sql", selected=True)
        key("Return")
        entry("SQL editor", "select 0")
        assert all(path.read_text() == f"select {i}" for i, path in enumerate(files))
        quit_app()

        # A PRQL query, from the palette to a restart. It is typed like a user
        # would, so the suggestions must not get in the way.
        state_file.unlink()
        csv.write_text("region,amount\nnorth,10\nsouth,200\nnorth,300\n")
        start("prql", str(csv))
        persisted("sales registration", lambda state, tab: len(tab["cache"]["rows"]) == 3)
        action("New PRQL Query")
        entry("SQL editor", "")
        for i, step in enumerate(("from sales", "filter amount > 50", "derive net = amount / 2", "sort net")):
            if i:
                key("Return")
            text(step)
            key("Escape")
        query = "from sales\nfilter amount > 50\nderive net = amount / 2\nsort net"
        entry("SQL editor", query)
        # Nobody pressed Run. The results follow the cursor.
        state = persisted("PRQL result", lambda state, tab: tab["cache"]["headers"] == ["region", "amount", "net"])
        tab = state["tabs"][state["active"]]
        assert tab["cache"]["rows"] == [["south", "200", "100.0"], ["north", "300", "150.0"]]
        assert tab["info"]["language"] == "prql" and tab["sql"] == query
        screenshot("prql")
        for _ in range(2):
            key("Up")
        persisted("rows up to the cursor", lambda state, tab: tab["cache"]["headers"] == ["region", "amount"]
                  and len(tab["cache"]["rows"]) == 2)
        screenshot("prql-step")
        key("ctrl+Return")
        persisted("PRQL run", lambda state, tab: tab["cache"]["headers"] == ["region", "amount", "net"])
        key("Up")
        key("ctrl+shift+Return")
        persisted("run up to the cursor", lambda state, tab: len(tab["cache"]["rows"]) == 3)
        # A right click on a value adds a step behind the one on screen.
        grid = next(node for node in nodes() if (node.get_description() or node.get_name() or "").startswith("Result grid."))
        rect = grid.get_extents(Atspi.CoordType.WINDOW)
        x, y = str(rect.x + 90), str(rect.y + 40 + 14)
        if mode == "x11":
            run("xdotool", "mousemove", "--window", wid, x, y, "click", "3")
        else:
            run("swaymsg", "-q", "seat", "seat0", "cursor", "set", x, y)
            run("swaymsg", "-q", "seat", "seat0", "cursor", "press", "button3")
            run("swaymsg", "-q", "seat", "seat0", "cursor", "release", "button3")
        find("button", 'Keep only "north"')
        screenshot("prql-click")
        click('Remove "north"')
        entry("SQL editor", query.replace("sales\n", 'sales\nfilter region != "north" || region == null\n', 1))
        persisted("step from a click", lambda state, tab: [row[0] for row in tab["cache"]["rows"]] == ["south"])
        screenshot("prql-clicked")
        key("ctrl+a")
        text("from sales")
        key("Return")
        text("where amount > 50")
        key("Escape")
        key("ctrl+Return")
        wait_for("PRQL error", lambda: any('The step is called filter.' in (node.get_name() or "") for node in nodes()))
        screenshot("prql-error")
        key("ctrl+z")
        quit_app()
        start("prql-restored")
        wait_for("PRQL title", lambda: any((node.get_name() or "").endswith(".prql") for node in nodes()))
    except Exception:
        if app.poll() is None:
            screenshot("failure")
            dump()
        raise
    quit_app()
    Atspi.exit()
    print(mode, "passed", flush=True)


if __name__ == "__main__":
    if len(sys.argv) == 1:
        main()
    elif len(sys.argv) == 3 and sys.argv[1] == "--session" and sys.argv[2] in ("x11", "wayland"):
        with ExitStack() as stack:
            session(sys.argv[2], stack)
            exercise(sys.argv[2], stack)
    else:
        raise SystemExit("Run the test without arguments.")

