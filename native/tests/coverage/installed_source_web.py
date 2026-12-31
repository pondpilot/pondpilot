"""Installed explorer cases with the shipping web fixture data and gestures."""

import shutil

from installed_grid import GridApp, WaylandPointer, bounds, coords, point, press
from installed_sql import labels, selector
from workspace import Atspi, X11, active, persisted, run as command, until, workspace


USERS = "id,name,email\n1,John Doe,john@example.com\n2,Jane Smith,jane@example.com"
DATA = "name,value\ntest1,1\ntest2,2"
READSTAT = {
    "bfd81c84ba778588": "dta",
    "c9250ceb4016623b": "sav",
    "b177d0a1a5ff7c33": "sas7bdat",
    "4e77d6f5541772ec": "por",
    "4d121a32168b9404": "xpt",
}


def leaf_button(case, name, predicate=lambda n: True):
    # A preview tab can have exactly the same name. Resolve the button in
    # the row beside its column toggle so a tab click cannot pass as a
    # click on a selected file, or a tab selection as a tree selection.
    x, y, w, h = bounds(case.app.find("Toggle columns for " + name))

    def same_row(node):
        left, top, _, height = bounds(node)
        return (left >= x + w and y <= top + height // 2 < y + h
                and node.get_action_iface() and node.get_n_actions() and predicate(node))

    return case.app.find(name, same_row)


def pointer(case, name, modifier=None, node=None, context=False):
    case.app.focus()
    target = node if node is not None else leaf_button(case, name)
    box = bounds(target)
    selected = coords(box)
    role = target.get_role_name()
    actions = target.get_n_actions() if target.get_action_iface() else 0
    device = None if X11 else WaylandPointer()
    try:
        point(device, selected, mod=modifier, hover=context)
        if context:
            if X11:
                command("xdotool", "click", "3")
            else:
                for down in (1, 0):
                    device.deliver(2, 273, down)  # BTN_RIGHT
    finally:
        if device:
            device.close()
    case.emit("context" if context else "pointer", target=name, key=modifier, position=selected,
              bounds=box, role=role, actions=actions)


def selected(case, name, value):
    def is_selected(node):
        node.clear_cache()
        return node.get_state_set().contains(Atspi.StateType.SELECTED)

    node = leaf_button(case, name, lambda n: is_selected(n) == value)
    return is_selected(node)


def controls(case, names, leaves=False):
    def state(name):
        node = (leaf_button(case, name) if leaves else
                case.app.find(name, lambda n: n.get_action_iface() and n.get_n_actions()))
        node.clear_cache()
        return dict(name=node.get_name(), role=node.get_role_name(), description=node.get_description() or "",
                    selected=node.get_state_set().contains(Atspi.StateType.SELECTED))

    return [state(name) for name in names]


def columns(case):
    case.launch()
    case.add(case.inputs / "users.csv")
    case.registered(1)
    case.app.find("Toggle columns for users")
    case.record("collapsed", columns=column_labels(case))
    if case.case == "150574dd11d90a09":
        pointer(case, "users", context=True)
        case.app.find("Toggle columns")
        case.frame("menu.png")
        case.click("Toggle columns")
    elif case.case == "32692bcd19c2c647":
        pointer(case, "users", "alt")
    else:
        # The file picker opens a preview. Clear its selection before
        # proving that the plain pointer gesture actually selects the row.
        case.click("Start.sql")
        case.record("unselected", selected=selected(case, "users", False), columns=column_labels(case))
        pointer(case, "users")
        case.record("selected", selected=selected(case, "users", True), columns=column_labels(case))
        case.frame()
        return
    case.app.find("Copy email, VARCHAR")
    case.record("expanded", columns=column_labels(case))
    case.frame()
    if case.case == "32692bcd19c2c647":
        pointer(case, "users", "alt")
        until("columns collapsed", lambda: not column_labels(case))
        case.record("collapsed", columns=column_labels(case))
        case.frame("closed.png")


def column_labels(case):
    return [name for name in labels(case.app) if name.startswith("Copy ") and ", " in name]


def filters(case):
    empty = case.case == "d67319c586d0ca96"
    categories = case.case == "375a4789068d78d6"
    if not empty:
        case.text_file("test.csv", DATA)
        case.text_file("data.json", '{"test": "data"}')
        if categories:
            case.fixture("test.duckdb")
    case.launch()
    # The app offers a filter only for the kinds of sources that exist.
    quick = ["Show all", "Files", "Local databases", "Remote data sources"]
    case.app.find("Open files…")
    case.record("empty", buttons=controls(case, quick))
    if empty:
        case.frame()
        return
    files = [case.inputs / "test.csv", case.inputs / "data.json"]
    if categories:
        files.append(case.inputs / "test.duckdb")
    case.choose(files)
    case.registered(len(files))
    case.app.find("Toggle columns for test")
    if categories:
        case.app.find("Database actions for test_1")
    case.record("registered")
    quick = quick[: 3 if categories else 2]
    case.click("Files")
    case.app.find("All file types")
    case.press("Escape")
    case.app.find("Toggle columns for data")
    case.record("files", buttons=controls(case, quick))
    if categories:
        case.frame("files.png")
        case.click("Local databases")
        case.app.find("Database actions for test_1")
        case.record("databases", buttons=controls(case, quick))
        case.frame()
        case.click("Show all")
        case.app.find("Toggle columns for data")
        case.record("all", buttons=controls(case, quick))
        case.frame("all.png")
        case.query("SELECT id, value FROM test_1.main.sample")
    else:
        # The menu stays open while its boxes are ticked. Inspect the live file
        # list after each choice, once Escape has closed it.
        for i, (option, expected) in enumerate([("All file types", 0), ("CSV", 1), ("JSON", 2), ("All file types", 0)]):
            case.click("Files")
            case.app.find("All file types")
            case.record("options")
            case.click(option)
            case.press("Escape")
            case.app.find("Toggle columns for data" if expected == 2 else "Clear filter")
            case.record("filtered")
            case.frame("frame.png" if i == 1 else f"filter-{i}.png")


def sections(case):
    key = case.case
    if key == "71c1e414700d4093":
        files = [case.text_file(f"file{i}.csv", f"col\nval{i}") for i in range(1, 4)]
    elif key == "74b7b8d82b438d7a":
        files = [case.text_file("spreadsheet.csv", "data"), case.text_file("config.json", "{}")]
    else:
        files = [case.text_file("data.csv", DATA)]
        if key == "294d1cdf71407950":
            files.append(case.text_file("report.json", '{"data": "test"}'))
    case.launch()
    case.app.find("Open files…")
    case.record("empty")
    if len(files) > 1:
        case.choose(files)
    else:
        case.add(files[0])
    case.registered(len(files))
    for path in files:
        case.app.find("Toggle columns for " + path.stem)
    case.app.find("Local Files")
    case.record("listed")
    if key == "44630bd9e2241b3d":
        case.open("data", 2, "data")
    elif key == "71c1e414700d4093":
        pointer(case, "file1")
        selected(case, "file1", True)
        case.record("selected", buttons=controls(case, [p.stem for p in files], leaves=True))
    elif key == "9bf7927af16acea8":
        case.click("Actions for data")
        case.click("Remove…")
        case.click("Remove")
        case.registered(0)
        case.app.find("Open files…")
        case.record("removed")
        case.query("SELECT count(*) AS remaining FROM duckdb_views() WHERE NOT internal AND view_name='data'")
    elif key == "560f6426f16b211e":
        pointer(case, "Local Files", node=case.app.find("Local Files"))
        case.app.find("Toggle columns for data")
        case.record("heading")
    case.frame()


def scripts(case):
    database = case.case == "dd41ac7c3b797b09"
    leaf = "test_view" if database else "test_selection"
    path = (case.fixture("view.duckdb", "test_selection.duckdb") if database
            else case.text_file("test_selection.csv", "col\ntest_value"))
    case.launch()
    case.add(path)
    case.registered(1)
    if database:
        expand(case, "test_selection")
        case.app.find("⌄  main")
    case.app.find("Toggle columns for " + leaf)
    case.record("registered")
    for i in range(1 if database else 2):
        pointer(case, leaf)
        selected(case, leaf, True)
        case.grid(leaf, 1, leaf)
        case.record("selected", buttons=controls(case, [leaf], leaves=True))
        case.frame(f"selected-{i}.png")
        if not database and not i:
            case.click("Actions for " + leaf)
            case.click("Create a query")
        else:
            case.app.focus()
            press("ctrl+alt+n")
            case.emit("key", shortcut="ctrl+alt+n")
        selected(case, leaf, False)
        saved = persisted("new script", lambda s: active(s)["info"]["kind"] == "script"
                          and active(s)["info"]["name"] != "Start")
        docs = [dict(name=t["info"]["name"], id=t["info"]["id"], sql=t["sql"],
                     versions=t["info"]["versions"], headers=t["cache"]["headers"])
                for t in saved["tabs"] if t["info"]["kind"] == "script"]
        def in_editor(node):
            node.clear_cache()
            return (node.get_state_set().contains(Atspi.StateType.FOCUSED)
                    and Atspi.Text.get_text(node, 0, -1) == active(saved)["sql"])

        editor = case.app.find("SQL editor", in_editor)
        case.record("new", buttons=controls(case, [leaf], leaves=True), scripts=docs, active=active(saved)["info"]["id"],
                    focus=editor.get_name(), text=Atspi.Text.get_text(editor, 0, -1),
                    sidebar=[n for n in labels(case.app) if n.endswith(".sql") and not n.startswith(("Actions", "Close"))])
        case.frame("frame.png" if not i else "created.png")
    if database:
        case.query("SELECT value FROM test_selection.main.test_view")


def readstat(case):
    ext = READSTAT[case.case]
    stem = "sample" if ext == "dta" else "sample_" + ext
    path = case.fixture(f"in_{ext}.{ext}", stem + "." + ext)
    case.launch()
    case.add(path)
    case.registered(1)
    case.app.find("Toggle columns for " + stem)
    case.record("registered")
    case.open(stem, 5 if ext in ("dta", "sas7bdat") else 3, stem)
    case.frame()
    case.query("SELECT database_name, schema_name, view_name FROM duckdb_views() "
               "WHERE NOT internal AND database_name <> 'temp' ORDER BY 1,2,3")


def reload_file(case):
    path = case.text_file("test-file-for-reload.csv", "test content")
    for i in range(2):
        case.launch()
        if not i:
            case.add(path)
        case.registered(1)
        case.app.find("Toggle columns for " + path.stem)
        case.record("restored" if i else "registered")
        case.frame("frame.png" if i else "first.png")
        if not i:
            case.quit()


def invalid(case):
    path = case.inputs / "invalid.csv"
    path.write_bytes(bytes([255]) * 1000)
    case.launch()
    case.add(path)
    message = case.app.find(lambda n: n.startswith("Cannot add files") and "invalid.csv" in n).get_name()
    case.app.find("Open files…")
    case.record("rejected", message=message)
    case.frame()
    case.query("SELECT count(*) AS remaining FROM duckdb_views() WHERE NOT internal")


def ready(case, name):
    return case.app.find("Toggle columns for " + name)


def expand(case, name):
    label = case.app.find(lambda n: n in ("›  " + name, "⌄  " + name)).get_name()
    if label.startswith("›"):
        case.click(label)
    case.emit("expanded", before=label, after=case.app.find("⌄  " + name).get_name())


def full_explorer(case):
    # A new SQL query reopens the Queries section. Collapse it before
    # interacting with lower rows so the actions are inside the viewport.
    pane = case.app.find(lambda n: n in ("⌄  Queries", "›  Queries"))
    if pane.get_name() == "⌄  Queries":
        case.click("⌄  Queries")
    case.app.find("›  Queries")


def visible_tree(case):
    # AT-SPI returns existing objects before some newly expanded children.
    # Measure the rendered rows to establish order across expansion levels.
    names = case.app.snapshot()
    rows = []
    for node in case.app.live_nodes():
        name = names.get(node.path, "")
        if name.startswith(("Toggle columns for ", "Workbook actions for ", "›   dir-", "⌄   dir-")):
            rows.append(dict(label=name, box=bounds(node)))
    return sorted(rows, key=lambda r: r["box"][1])


def remove(case, title, workbook=False):
    case.click(title)
    case.click("Remove workbook…" if workbook else "Remove…")
    case.click("Remove")


def rename(case, title, name, workbook=False):
    case.click(title)
    case.click("Rename")
    case.edit(name, "Name")
    case.click("Save")
    field = "workbook" if workbook else "alias"
    persisted("rename " + name, lambda s: any(item[field] == name for item in s["sources"]))


def reserved(case):
    paths = [case.fixture("view.duckdb", name + ".duckdb") for name in ("temp", "system", "view", "regular")]
    case.launch()
    for index, path in enumerate(paths):
        case.add(path)
        alias = case.registered(1)["sources"][0]["alias"]
        label = alias if alias == path.stem else f"{alias} ({path.stem})"
        expand(case, label)
        case.app.find("⌄  main")
        ready(case, "test_view")
        case.record("expanded", handles=case.observed(paths))
        case.open("test_view", 1, "test_view", f'"{alias}"."main"."test_view"')
        case.frame("frame.png" if not index else path.stem + ".png")
        remove(case, "Database actions for " + alias)
        case.registered(0)
        case.app.find("Open files…")
        case.record("detached", handles=case.observed(paths))


def database_tree(case):
    path = case.fixture("testdb.duckdb")
    case.fixture("testdb.duckdb", "dir-a/testdb.duckdb")
    case.fixture("testdb.duckdb", "dir-a/dir-b/testdb.duckdb")
    case.launch(path, case.seed)
    case.app.find("Database actions for testdb")
    case.add(case.inputs / "dir-a")
    case.registered(3)
    case.app.find("Database actions for testdb_2")
    case.record("registered")
    rename(case, "Database actions for testdb", "testdb_renamed")
    case.app.find("Database actions for testdb_renamed")
    case.record("renamed")
    case.frame("before.png")
    case.quit()
    case.launch()
    for name in ["testdb_renamed", "testdb_1", "testdb_2"]:
        case.app.find("Database actions for " + name)
    case.record("restored")
    case.frame()
    remove(case, "Database actions for testdb_renamed")
    case.registered(2)
    case.app.find("Database actions for testdb_1")
    case.record("removed")
    for name in ["testdb_1", "testdb_2"]:
        case.click("Database actions for " + name)
        case.app.find("Copy name")
        case.record("nested", menu=[n for n in labels(case.app) if n in
                                    ("Copy name", "Remove…", "Rename")])
        case.press("Escape")
    case.query("SELECT a.value, b.value AS second FROM testdb_1.main.testview a CROSS JOIN testdb_2.main.testview b")
    case.frame("survivors.png")


def sheet(case):
    book = case.fixture("test.xlsx")
    for repeat in (False, True):
        case.launch()
        if not repeat:
            case.add(book)
        case.registered(2)
        expand(case, "test")
        ready(case, "Products")
        ready(case, "Employees")
        case.record("restored" if repeat else "expanded")
        for name in ("Employees", "Products"):
            case.open(name, 3, "test_" + name)
        case.frame("reopened.png" if repeat else "frame.png")
        if not repeat:
            case.quit()
    remove(case, "Workbook actions for test", True)
    case.registered(0)
    case.app.find("Open files…")
    case.record("removed")
    case.query("SELECT count(*) AS remaining FROM duckdb_views() WHERE NOT internal AND database_name='pondpilot'")


def add_many(case):
    first = case.text_file("test1.csv", "id,name\n1,test1\n2,test2")
    others = [case.text_file(f"select_two_files/test{i}.csv", f"col\ntest{i}") for i in (2, 3)]
    files = [case.text_file(f"test_dir/test_dir_file{i}.csv", f"col\ntest_dir_file{i}") for i in (1, 2)]
    case.launch()
    case.add(first)
    case.registered(1)
    case.open("test1", 2, "test1")
    case.choose(others)
    case.registered(3)
    for item in others:
        case.open(item.stem, 1, item.stem)
    case.add(files[0].parent)
    case.registered(5)
    case.click("›   test_dir")
    for item in files:
        case.open(item.stem, 1, item.stem)
    case.record("registered")
    case.frame()
    case.quit()
    first.unlink()
    shutil.rmtree(files[0].parent)
    case.changed()
    case.launch()
    for item in others:
        case.open(item.stem, 1, item.stem)
    case.query("SELECT view_name FROM duckdb_views() WHERE NOT internal AND database_name='pondpilot' ORDER BY 1")
    case.record("restored", errors=[n for n in labels(case.app) if n == "!"])
    case.frame("reopened.png")


def large(case):
    many = case.case == "be92b92e4abd8eef"
    name = "multiple_large_lines" if many else "large_line"
    if many:
        content = "id,description,data\n"
        for i, label in enumerate(["First", "Second", "Third"]):
            content += f"{i + 1},'{label} large row','" + "abc"[i] * 1_500_000 + "'\n"
    else:
        content = "id,data\n1,'" + "x" * 3_200_000 + "'\n2,'small data'\n"
    path = case.text_file(name + ".csv", content)
    case.launch()
    case.add(path)
    case.registered(1)
    case.click("Actions for " + name)
    case.click("Open in tab")
    case.app.find("Copy table")
    tab = active(persisted("large file preview", lambda s:
                 active(s)["info"]["kind"] == "file" and active(s)["cache"]["headers"]))
    view = case.app.view()
    case.record("preview", name=tab["info"]["name"], columns=[c["title"] for c in view["headers"]],
                cells=[[c["text"] for c in row["cells"]] for row in view["rows"]], total=tab["cache"]["total"])
    case.frame()
    fields = "id, description, " if many else "id, "
    case.query("SELECT " + fields + "length(data) AS n, left(data,10) AS prefix, right(data,10) AS suffix "
               "FROM pondpilot.main." + name + " ORDER BY id")
    case.frame("lengths.png")


def schema_change(case):
    name = "bug-118-test"
    path = case.text_file(name + ".csv", "id,name\n1,Alice\n2,Bob")
    case.launch()
    case.add(path)
    case.registered(1)
    case.open(name, 2, name)
    for index, glyph in enumerate(["↕", "↑"]):
        header = case.app.find("name, VARCHAR, column 2")
        indicator = header.get_child_at_index(1)
        assert indicator.get_name() == glyph
        if index:
            path.write_text("id,name,department\n1,Alice,Engineering\n2,Bob,Marketing\n3,Charlie,Sales")
            case.changed()
        pointer(case, glyph, node=indicator)
        result = active(persisted("file sort", lambda s:
                        active(s)["cache"]["order"] == ([-2] if index else [2])))
        case.record("sorted", order=result["cache"]["order"], id=result["info"]["id"])
        case.grid(name, 3 if index else 2, name)
        case.frame("frame.png" if index else "ascending.png")


def startup(case):
    paths = [case.text_file("startup_alpha.csv", "id,label\n1,alpha\n2,beta"),
             case.text_file("startup_beta.csv", "id,value\n1,10\n2,20"),
             case.text_file("startup_gamma.csv", "id,enabled\n1,true\n2,false"),
             case.fixture("startup_database.duckdb")]
    case.launch(*paths, case.seed)
    case.registered(4)
    case.app.find("Database actions for startup_database")
    case.record("registered")
    case.quit()
    case.launch()
    # This is the first interaction after launch. Do not wait for the
    # attached database to appear before trying the restored file.
    case.open("startup_alpha", 2, "startup_alpha")
    case.frame("first.png")
    expand(case, "startup_database")
    case.app.find("⌄  main")
    ready(case, "startup_table")
    case.record("ready")
    case.open("startup_table", 1, "startup_table")
    case.click("Go to anything")
    case.edit("startup_table", "Search or go to…")
    target = case.app.find(lambda n: n.startswith("startup_table, ")).get_name()
    case.record("found", result=target)
    case.frame("found.png")
    case.press("Escape")
    case.click("Go to anything")
    case.click("New Comparison, Ctrl Alt C")
    for name, source in [("startup_table", "startup_database"), ("startup_alpha", "pondpilot")]:
        case.click("Select a file or table")
        field = "Search files, tables and open scripts"
        case.edit(name, field)
        case.click(source + ".main." + name)
    cfg = active(persisted("selected comparison", lambda s: active(s)["info"]["comparison"]["right"]))["info"]["comparison"]
    case.record("picked", bindings=[cfg["left"], cfg["right"]], buttons=[n for n in labels(case.app)
                if n.startswith(("startup_database.main.", "pondpilot.main."))])
    case.frame()


def tree(case):
    brief = case.case == "duck.rename"
    rename_roots = case.case != "duck.tree"

    def make(parent):
        paths = [case.text_file(parent + "a.csv", "col\ndata1"), case.text_file(parent + "a.json", '{"col": "data2"}')]
        paths.extend(case.fixture("a." + ext, parent + "a." + ext) for ext in ("xlsx", "parquet"))
        return paths

    root = make("")
    if brief:
        case.text_file("dir-a/a.csv", "col\nnested")
    else:
        make("dir-a/")
        make("dir-a/dir-b/")
    case.launch(*root, case.seed)
    case.registered(4)
    case.add(case.inputs / "dir-a")
    count = 5 if brief else 12
    case.registered(count)

    def inspect(step):
        full_explorer(case)
        case.app.find("›   dir-a")
        case.record(step + "-closed")
        case.click("›   dir-a")
        if not brief:
            case.app.find("›   dir-b")
            case.record(step + "-first")
            case.click("›   dir-b")
            case.app.find("⌄   dir-b")
        source = case.registered(count)["sources"]
        books = [row["workbook"] for row in source if row["sheet"] == "testSheet"]
        for book in sorted(books):
            expand(case, book + " (a)")
        ready(case, "testSheet")
        case.record(step, rows=visible_tree(case), bottom=bounds(case.app.find("›  Queries"))[1])
        case.frame("frame.png" if step == "restored" else step + ".png")
        collated = []
        for item in sorted(source, key=lambda s: s["alias"]):
            name = item["alias"]
            literal = name.replace("'", "''")
            ident = name.replace('"', '""')
            collated.append(f"""SELECT '{literal}' AS source, * FROM "pondpilot"."main"."{ident}" """.strip())
        case.query(" UNION ALL ".join(collated) + " ORDER BY 1")

    inspect("added")
    case.quit()
    case.launch()
    inspect("restored")
    if rename_roots:
        full_explorer(case)
        for i in range(4):
            name = "a" if i == 0 else f"a_{i}"
            label = name if not i else name + " (a)"
            is_book = any(item["workbook"] == name for item in workspace()["sources"])
            rename(case, ("Workbook actions for " if is_book else "Actions for ") + label,
                   name + "_renamed", is_book)
        case.record("renamed")
        case.quit()
        case.launch()
        inspect("reopened")


def attached(case):
    db = case.fixture("external.duckdb")
    file = case.case == "duck.file-view"
    book = case.case == "duck.spreadsheet"
    name = 'West "net"' if file else "West.net"
    if not book:
        path = case.text_file(name + ".csv", "n\n7\n")
    if not file:
        workbook = case.fixture("Sales.xlsx")
    case.launch(db, case.seed)
    case.registered(1)
    case.app.find("Database actions for external")
    case.click(selector)
    case.click("external.main")
    saved = active(persisted("selected catalog", lambda s: active(s)["info"]["defaults"]["catalog"] == "external"))
    case.record("default", tab=saved["info"]["id"], catalog=saved["info"]["defaults"]["catalog"])

    def copied(label):
        case.click("Actions for " + label)
        ref = case.copied("Copy full name").decode()
        case.emit("clipboard", text=ref)
        case.click("Start.sql")
        case.query("SELECT current_database() AS catalog, * FROM " + ref)

    def catalog_views():
        case.query("SELECT database_name, schema_name, view_name FROM duckdb_views() "
                   "WHERE NOT internal AND database_name <> 'temp' ORDER BY 1,2,3")

    if not book:
        case.add(path)
        case.registered(2)
        ready(case, name)
        case.record("file")
        copied(name)
        if file:
            rename(case, "Actions for " + name, 'Prices "Q1"')
            label = 'Prices "Q1" (' + name + ")"
            ready(case, label)
            case.record("renamed")
            copied(label)
            catalog_views()
            case.frame()
            remove(case, "Actions for " + label)
    if not file:
        case.add(workbook)
        case.registered(3 if book else 4)
        expand(case, "Sales")
        ready(case, 'East "gross"')
        ready(case, 'West "net"')
        case.record("sheets")
        for label in (['West "net"', 'East "gross"'] if book else ['West "net"']):
            case.open(label, 1, "Sales_" + label)
            copied(label)
        case.frame()
        if book:
            rename(case, "Workbook actions for Sales", "Q1", True)
            case.app.find("Workbook actions for Q1 (Sales)")
            case.record("renamed")
            for label in ['West "net"', 'East "gross"']:
                copied(label)
            catalog_views()
            remove(case, "Workbook actions for Q1 (Sales)", True)
    if file or book:
        case.registered(1)
        case.record("removed")
        case.click("Start.sql")
        case.query('SELECT current_database() AS catalog, n, (SELECT count(*) FROM duckdb_views() '
                   'WHERE NOT internal AND database_name IN (\'pondpilot\', \'external\', \'memory\')) AS views '
                   'FROM external.main."West ""net"""')
        case.frame("removed.png")
    else:
        case.click("Start.sql")
        case.query('SELECT current_database() AS catalog, a.n, b.A1 FROM "pondpilot"."main"."West.net" a '
                   'CROSS JOIN "pondpilot"."main"."Sales_West ""net""" b')
        case.frame("joined.png")


def all_files(case):
    kinds = ["csv", "tsv", "json", "xlsx", "parquet", "db", "duckdb", "dta", "sas7bdat", "sav", "zsav", "xpt", "por"]
    ignored = [".git", ".svn", ".hg", "node_modules", ".venv", ".env", ".idea",
               ".vscode", ".settings", ".project", ".cache", "__pycache__"]
    for ext in kinds:
        filename = f"in_{ext}.{ext}"
        case.fixture(filename, "all/" + filename)
    hidden = [case.text_file(f"all/{name}/hidden.csv", "id\n999\n") for name in ignored]
    watched = [*hidden, *(path.parent for path in hidden), case.text_file("all/note.txt", "not data")]
    case.launch()
    watch = case.watch(watched)
    try:
        for repeat in (False, True):
            case.add(case.inputs / "all")
            case.registered(14)
            full_explorer(case)
            if not repeat:
                case.click("›   all")
                expand(case, "in_xlsx")
            else:
                case.app.find("⌄   all")
            ready(case, "in_csv")
            ready(case, "Other")
            case.app.find("Database actions for in_db")
            case.app.find("Database actions for in_duckdb")
            case.record("repeated" if repeat else "registered")
            case.frame("second.png" if repeat else "frame.png")
            queries = []
            for name in sorted(kinds):
                alias = "in_" + name
                table = alias + ".main.t" if name in ("db", "duckdb") else "pondpilot.main." + alias
                if name == "xlsx":
                    queries.append("SELECT 'Other' AS ext, count(*) AS n FROM " + table + "_Other")
                    table += "_Sales"
                queries.append(f"SELECT '{name}' AS ext, count(*) AS n FROM {table}")
            case.query(" UNION ALL ".join(queries) + " ORDER BY 1")
    finally:
        observed = watch.finish()
    case.record("audited", watch=observed, handles=case.observed(watched))


def run(case):
    case.app_type = GridApp
    if case.case in ("150574dd11d90a09", "32692bcd19c2c647", "a831049d52b7c4e9"):
        case.text_file("users.csv", USERS)
        columns(case)
    elif case.case in ("d67319c586d0ca96", "375a4789068d78d6", "14c398a2239ca2d9"):
        filters(case)
    elif case.case in ("294d1cdf71407950", "dc942de430006a55", "44630bd9e2241b3d", "71c1e414700d4093",
                       "9bf7927af16acea8", "74b7b8d82b438d7a", "560f6426f16b211e"):
        sections(case)
    elif case.case in ("dd41ac7c3b797b09", "0d1b7da89a2600c4"):
        scripts(case)
    elif case.case in READSTAT:
        readstat(case)
    elif case.case == "05d174c405169c49":
        reload_file(case)
    elif case.case == "d0393b0473388155":
        invalid(case)
    elif case.case == "85cb993828438041":
        all_files(case)
    elif case.case == "20a3e337b38dfb27":
        startup(case)
    elif case.case == "074dc6ea89c936a7":
        database_tree(case)
    elif case.case == "60510dc148a371df":
        add_many(case)
    elif case.case == "452c945734322634":
        sheet(case)
    elif case.case == "44ebd5ec31de95b6":
        reserved(case)
    elif case.case == "542aa85095c77aa6":
        schema_change(case)
    elif case.case in ("3ff69e657a4aefb2", "be92b92e4abd8eef"):
        large(case)
    elif case.case in ("duck.tree", "duck.rename", "f88037e51a6738a1"):
        tree(case)
    elif case.case in ("duck.file-view", "duck.spreadsheet", "duck.copy-qualified"):
        attached(case)
    else:
        raise ValueError("Unknown installed web source case " + case.case)
