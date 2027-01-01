"""Exercise export and Convert To in the offline Linux installer and read the files independently."""

import csv
from hashlib import sha256
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from xml.etree import ElementTree as XML

from installed_format_evidence import Readers, Trace, digest


ROOT = Path.cwd()
READERS = Readers()
FORMATS = dict(csv="CSV", tsv="TSV", xlsx="Excel", sql="SQL", xml="XML", md="Markdown", parquet="Parquet",
               json="JSON", ndjson="NDJSON")
CODECS = dict(snappy="Snappy", gzip="Gzip", zstd="Zstd", uncompressed="None")
HEADER = "Include header row"
CREATE = "Include DROP and CREATE TABLE"
TYPES = "Preserve column types"
ALIGN = "Align columns"
NAMES = ("id", "amount", "label")
PAIRS = "SELECT i AS id, i*2 AS amount FROM range(205) t(i) ORDER BY i"
QUERY = (
    """SELECT i AS id, i*2 AS amount, IF(i%2=0, NULL, 'O''Brien, "東京" & <2> | ' """
    "|| chr(9) || 'next' || chr(10) || i) AS label FROM range(205) t(i) ORDER BY i"
)
MIXED = (
    "SELECT 7 AS id, 12.34::DECIMAL(10,2) AS price, true AS ok, "
    "NULL::VARCHAR AS missing, 'O''Brien' AS label"
)
OPTIONS = """SELECT 17::BIGINT AS id, NULL::BIGINT AS amount, '東京, "P&L" | <2>' || chr(9) || 'next' AS label"""
QUICK = (
    "CREATE TABLE IF NOT EXISTS export_audit(n INTEGER); INSERT INTO export_audit VALUES(1); "
    "SELECT i, IF(i%3=0, NULL, '東京, ' || i) AS label FROM range(2058) t(i) ORDER BY i DESC"
)
ROUNDTRIP = '"col,""name"\n"all in: comma, dobule"""",\nafter newline"'
SAMPLES = {
    "convert_test.csv": "id,name\n1,alice\n2,bob",
    "filter_test.csv": "col\nvalue",
    "test_file.csv": ROUNDTRIP,
    "pairs.csv": "id,amount\n" + "".join(f"{i},{i * 2}\n" for i in range(205)),
    "Orders.sql": QUERY,
}


READSTAT = ("dta", "sas7bdat", "sav", "zsav", "por", "xpt")
SOURCES = ("csv", "tsv", "json", "parquet", "xlsx", "table", "view", *READSTAT)


def prepare(work, cli):
    import openpyxl
    import pyarrow as pa
    import pyarrow.parquet as pq
    from shutil import copyfile

    folder = work / "conversion"
    folder.mkdir()
    pairs = [dict(id=i, amount=2 * i) for i in range(205)]
    (folder / "in_csv.csv").write_text(SAMPLES["pairs.csv"])
    (folder / "in_tsv.tsv").write_text(SAMPLES["pairs.csv"].replace(",", "\t"))
    (folder / "in_json.json").write_text(json.dumps(pairs))
    pq.write_table(pa.Table.from_pylist(pairs), folder / "in_parquet.parquet")
    book = openpyxl.Workbook()
    book.active.title = "Sales"
    book.active.append(NAMES[:2])
    for pair in pairs:
        book.active.append(list(pair.values()))
    marker = book.create_sheet("Other")
    marker.append(["value"])
    marker.append([42])
    book.save(folder / "in_xlsx.xlsx")
    sql = f"CREATE TABLE in_table AS {PAIRS}; CREATE VIEW in_view AS SELECT * FROM in_table ORDER BY id;"
    subprocess.run([cli, "-no-agent", "-init", "/dev/null", "-bail", folder / "stores.duckdb", "-c", sql],
                   env=dict(HOME=str(work), TMPDIR=str(work / "tmp"), PATH="/usr/bin:/bin"), check=True, timeout=20)
    fixtures = Path(__file__).resolve().parents[2] / "tests/fixtures/readstat"
    for ext in READSTAT:
        copyfile(fixtures / ("sample." + ext), folder / f"in_{ext}.{ext}")
    (folder / "untouched.sql").write_text("CREATE TABLE never_run AS SELECT 42 AS marker")


def conversion_menu(source, original):
    # The explorer labels a worksheet under its workbook by the sheet name.
    # Its SQL alias still identifies the destination and the result tab.
    return "Actions for " + ("Sales" if original == "xlsx" else source)


def installed_driver():
    # Only the sandbox has the private accessibility bus and desktop tools.
    from workspace import App, Atspi, FOLDER, X11, active, keys, persisted, run, until

    class ExportApp(App):
        def __init__(self, label, *inputs):
            super().__init__(label, *inputs)
            self.trace = Trace(self.process, inputs)

        def click(self, name):
            super().click(name)
            self.trace.event("click", target=name)

        def edit(self, text, field="SQL editor", save=False):
            if field == "Destination" and not X11:
                # Keep selection and replacement on the same virtual keyboard.
                # Repeated clipboard ownership changes race Sway's data offers.
                self.focus()
                assert self.find(field).grab_focus()
                self.find(field, lambda n: n.get_state_set().contains(Atspi.StateType.FOCUSED))
                run("wtype", "-M", "ctrl", "-k", "a", "-m", "ctrl", "-d", "2", "--", text)
                self.text(text, field)
            else:
                super().edit(text, field, save)
            self.trace.event("edit", field=field, text=text)

        def keys(self, *shortcuts):
            keys(*shortcuts)
            self.trace.event("keys", shortcuts=shortcuts)

        def quit(self):
            self.trace.quitting()
            super().quit()
            self.trace.closed()

        def error(self, message):
            node = self.find(lambda name: name.startswith(message))
            self.trace.event("error", message=node.get_name())
            self.trace.frame()

        def find(self, name, predicate=lambda node: True):
            # An option's label and editable field share their accessible name.
            if name in ("Destination", "Delimiter", "Table name", "Sheet name", "Root element", "Row element"):
                return super().find(name, lambda n: n.get_state_set().contains(Atspi.StateType.EDITABLE) and predicate(n))
            return super().find(name, predicate)

        def selected(self, name):
            self.find(name, lambda n: n.get_state_set().contains(Atspi.StateType.SELECTED))
            self.trace.event("selected", name=name)

        def checked(self, name, value=True):
            self.find(name, lambda n: n.get_state_set().contains(Atspi.StateType.CHECKED) == value)
            self.trace.event("switch", name=name, checked=value)

        def run(self, sql, count):
            self.edit(sql)
            self.keys("ctrl+Return")
            state = persisted(f"{count} rows from {sql}", lambda s: active(s)["sql"] == sql
                              and active(s)["cache"]["headers"] and active(s)["cache"]["total"] == count)
            self.find("Export…")
            self.trace.event("query", sql=sql, rows=active(state)["cache"]["total"])
            return active(state)["cache"]

        def options(self, ext, *, quick=False, convert=False):
            if quick:
                self.click("Export…")
                self.click("CSV")
                self.trace.event("click", target="Quick CSV export")
            elif not convert:
                self.click("Export…")
                self.click("Advanced…")
            self.find("Export results")
            if quick:
                self.find(lambda name: name.endswith("Enter the full path."))
            if not convert and ext != "csv":
                self.click(FORMATS[ext])
            self.selected(FORMATS[ext])
            field = self.find("Destination", lambda n: Atspi.Text.get_text(n, 0, -1).endswith("." + ext))
            self.trace.event("options", format=ext, convert=convert, quick=quick,
                             suggested=Atspi.Text.get_text(field, 0, -1))
            if ext in ("csv", "tsv", "xlsx", "md"):
                self.checked(HEADER)
            if ext == "csv":
                self.text(",", "Delimiter")
            elif ext == "xlsx":
                self.text("Sheet1", "Sheet name")
            elif ext == "sql":
                self.text("exported_table", "Table name")
                for label in (CREATE, TYPES, "Include header comments"):
                    self.checked(label)
            elif ext == "xml":
                self.text("data", "Root element")
                self.text("row", "Row element")
                self.checked("Include empty elements for NULL values")
            elif ext == "md":
                self.selected("GitHub")
                self.checked(ALIGN)
            elif ext == "parquet":
                self.selected("Snappy")

        def menu(self, source, original="csv"):
            self.click(conversion_menu(source, original))
            self.click("Convert to")
            self.find("SQL")
            choices = {n.get_name() for n in self.nodes() if n.get_action_iface() and n.get_n_actions()}
            found = choices.intersection(ext.upper() for ext in FORMATS)
            assert found == {ext.upper() for ext in FORMATS if ext != original}, (source, found)
            self.trace.event("menu", source=source, original=original, choices=sorted(found))

        def clean(self):
            assert not (FOLDER / "workspace.export").exists()
            assert not list(ROOT.rglob(".pondpilot-export-*"))

        def save(self, kind):
            output = ROOT / ("exported." + kind)
            assert not output.exists()
            self.edit(str(output), "Destination")
            self.trace.frame()
            self.click("Export")
            until(output.name, lambda: output.is_file() and output.stat().st_size)
            self.find("Export…")
            self.clean()
            self.trace.output(output)
            print("  saved", output.name, digest(output))
            return output

        def export(self, kind, fields=None, *, disable=(), select=None, quick=False):
            self.options(kind.split(".")[-1], quick=quick)
            for name, value in (fields or {}).items():
                self.edit(value, name)
            for switch in disable:
                self.click(switch)
                self.checked(switch, False)
            if select:
                self.click(select)
                self.selected(select)
            return self.save(kind)

    return ExportApp


def exercise_formats(app):
    from workspace import active, persisted

    app.trace.start("ebf35e4e3106cb4f")
    app.click("Next page")
    app.find("101-200 out of 205 rows")
    persisted("second page", lambda s: active(s)["cache"]["offset"] == 100)
    before = set(ROOT.iterdir())
    app.options("csv", quick=True)
    app.click("Cancel")
    app.find("101-200 out of 205 rows")
    app.options("csv")
    for ext, label in FORMATS.items():
        app.click(label)
        app.selected(label)
        app.text("Orders." + ext, "Destination")
        app.trace.event("extension", name="Orders." + ext)
    app.trace.frame()
    app.click("Cancel")
    app.find("101-200 out of 205 rows")
    app.menu("pairs")
    app.trace.frame()
    app.keys("Escape")
    app.find("101-200 out of 205 rows")
    assert before == set(ROOT.iterdir())
    for ext in FORMATS:
        app.trace.start("format." + ext)
        app.export(ext)
        if ext == "csv":
            app.export("custom.csv", {"Delimiter": ";"}, disable=(HEADER,))
        elif ext == "tsv":
            app.export("custom.tsv", disable=(HEADER,))
        elif ext == "xlsx":
            app.export("custom.xlsx", {"Sheet name": "P&L 2024"}, disable=(HEADER,))
        app.find("101-200 out of 205 rows")
        app.trace.event("page", first=101, last=200, total=205)
    app.trace.start("export.markdown")
    app.export("standard.md", disable=(ALIGN,), select="Standard")
    app.export("github.md")
    app.find("101-200 out of 205 rows")
    app.trace.stop()

    app.run(PAIRS, 205)
    for ext, label in CODECS.items():
        app.trace.start("parquet." + ext)
        app.export(ext + ".parquet", select=label)
    app.trace.start("export.xml-options")
    app.run(OPTIONS, 1)
    app.export("custom.xml", {"Root element": "orders", "Row element": "order"})

    app.trace.start("a4d73a9dd0fd48f8")
    app.export("single.csv", {"Delimiter": ";"}, disable=(HEADER,))
    app.export("single.tsv")
    app.export("single.xlsx", {"Sheet name": "Orders"})
    app.export("single.sql", {"Table name": "orders_2"})
    app.export("single.xml", {"Root element": "orders", "Row element": "order"})
    app.export("single.md", disable=(ALIGN,))
    for ext, label in CODECS.items():
        app.export("single." + ext + ".parquet", select=label)

    app.trace.start("export.sql-options")
    app.run(MIXED, 1)
    for kind, switches in (("typed", ()), ("strings", (TYPES,)), ("insert", (CREATE, "Include header comments"))):
        app.export(kind + ".sql", {"Table name": "orders_2"}, disable=switches)


def exercise_errors(app):
    app.trace.start("export.validation")
    app.options("csv")
    # Keep the same dialog open through corrections and format changes.
    for name in ("   ", str(ROOT / "invalid.")):
        app.edit(name, "Destination")
        app.click("Export" if name.startswith("/") else "Export…")
        app.error("Enter a file name.")
    app.edit(str(ROOT / "invalid.csv"), "Destination")
    for ext, field, bad, error, valid in (
        ("csv", "Delimiter", "||", "Enter one delimiter", ";"),
        ("xlsx", "Sheet name", "s" * 32, "A sheet name must", "Sales"),
        ("xlsx", "Sheet name", "Sales?", "Use a valid Excel sheet name", "Sales"),
        ("sql", "Table name", "2orders", "Table names must start", "orders_2"),
        ("xml", "Root element", "XmlRoot", "Use valid XML names", "orders"),
        ("xml", "Row element", "xmlRow", "Use valid XML names", "order"),
    ):
        if ext != "csv":
            app.click(FORMATS[ext])
        app.edit(bad, field)
        app.click("Export")
        app.error(error)
        app.text(str(ROOT / ("invalid." + ext)), "Destination")
        assert not list(ROOT.glob("invalid.*"))
        app.clean()
        app.edit(valid, field)
    app.text("orders", "Root element")
    app.save("corrected.xml")

    app.trace.start("export.input")
    app.options("csv")
    alias = ROOT / "second-name.csv"
    alias.hardlink_to(ROOT / "pairs.csv")
    denied = ROOT / "denied"
    denied.mkdir(mode=0o500)
    try:
        for path in (ROOT / "pairs.csv", alias, denied / "output.csv"):
            app.edit(str(path), "Destination")
            app.click("Export")
            app.error("Permission denied" if path.parent == denied
                      else "Choose a destination outside the workspace and its input files.")
            app.clean()
        assert alias.read_text() == SAMPLES["pairs.csv"] and not list(denied.iterdir())
        app.trace.event("protected", original=digest(ROOT / "pairs.csv"), alias=digest(alias),
                        linked=alias.samefile(ROOT / "pairs.csv"), denied=list(denied.iterdir()))
    finally:
        denied.chmod(0o700)
    app.click("Cancel")

    # The old workbook survives a result beyond Excel's row ceiling.
    app.trace.start("export.xlsx-limit")
    app.run("SELECT i FROM range(1048577) t(i)", 1048577)
    prior = ROOT / "exported.xlsx"
    workbook = prior.read_bytes()
    app.options("xlsx")
    app.edit(str(prior), "Destination")
    app.click("Export")
    app.click("Replace file")
    app.error("Excel supports at most 1,048,576 rows per sheet")
    assert prior.read_bytes() == workbook
    app.trace.event("preserved", before=sha256(workbook).hexdigest(), after=digest(prior))
    app.clean()
    app.click("Cancel")
    app.run("SELECT 7 AS n", 1)
    app.export("small.xlsx", disable=(HEADER,))
    app.trace.start("export.empty")
    app.run("SELECT 1 AS n WHERE FALSE", 0)
    app.options("csv", quick=True)
    app.click("Cancel")
    assert app.export("empty.csv").read_bytes() == b"n"


def exercise_web_rows(app):
    # The four queries and expected bytes follow tests/integration/data-viewer/export.spec.ts.
    app.trace.start("ae9a9888c788e8c3")
    app.run("""SELECT 'normal val' AS normal_col, 'comma,val' AS 'comma,col',
        'comma quote, "val"' AS 'comma quote,"col"'""", 1)
    app.export("web.csv")
    app.export("web2.csv", {"Delimiter": ";"}, disable=(HEADER,))
    app.trace.start("a25c0bd835258a7c")
    app.run("""SELECT 'normal val' AS normal_col, 'comma\tval' AS tab_col,
        'tab quote\t"val"' AS 'tab quote,"col"'""", 1)
    app.export("web.tsv")
    app.export("web2.tsv", disable=(HEADER,))
    app.trace.start("0b23efb66994a8ae")
    app.export("web.xlsx")
    app.trace.start("808b384596657cfb")
    app.run("""SELECT 'normal val' AS normal_col, 'comma,val' AS comma_col, 'sql "quote"' AS sql_quote_col""", 1)
    app.export("web.sql")
    app.trace.start("dde8939292c29278")
    app.export("web.xml")
    app.trace.start("4e6f43bd51c7f8df")
    app.run("SELECT 'normal val' AS normal_col, 'comma,val' AS comma_col, 'md | pipe' AS md_pipe_col", 1)
    app.export("web.md")
    app.export("web2.md", disable=(ALIGN,))


def exercise_conversions(app):
    from workspace import active, persisted

    app.trace.start("5c5e8ebe89a6580a")
    app.menu("filter_test")
    app.trace.frame()
    app.focus()
    app.keys("Escape")
    app.find("Export…")
    app.trace.start("0fe870c4816472bf")
    before = set(ROOT.iterdir())
    app.click("convert_test")
    app.find("2 rows")
    app.menu("convert_test")
    app.click("PARQUET")
    app.options("parquet", convert=True)
    app.trace.frame()
    app.click("Cancel")
    app.find("Export…")
    assert set(ROOT.iterdir()) == before
    app.trace.start("9a36631fd08d2285")
    app.click("test_file")
    app.find("1 row")
    state = persisted("web CSV preview", lambda s: active(s)["cache"]["headers"] == ['col,""name'])
    assert active(state)["cache"]["rows"] == [['all in: comma, dobule"""",\nafter newline']]
    app.export("roundtrip.csv", quick=True)
    app.clean()


def exercise_matrix(driver):
    from workspace import active, persisted, workspace

    folder = ROOT.parent / "conversion"
    files = sorted(folder.glob("in_*")) + [folder / "stores.duckdb", folder / "untouched.sql"]
    originals = {path: sha256(path.read_bytes()).digest() for path in files}
    app = driver("convert", *files)
    app.text(files[-1].read_text())
    state = persisted("conversion inputs", lambda s: len(s["sources"]) == len(SOURCES))
    assert not active(state)["cache"]["headers"]
    sheets = {entry["sheet"]: entry["alias"] for entry in state["sources"] if entry["path"].endswith(".xlsx")}
    assert set(sheets) == {"Sales", "Other"}, sheets
    for source in SOURCES:
        name = sheets["Sales"] if source == "xlsx" else "in_" + source
        app.edit(name, "Filter by name")
        if source in ("csv", "xlsx", "table", "view"):
            app.trace.start("export.convert")
            app.menu(name, source)
            app.click("PARQUET")
            app.options("parquet", convert=True)
            app.click("XML")
            app.selected("XML")
            app.trace.frame()
            app.click("Cancel")
            app.find("Export…")
            app.menu(name, source)
            app.click("PARQUET")
            app.options("parquet", convert=True)
            app.text(name + ".parquet", "Destination")
            app.save("retry." + source + ".parquet")
        for ext in FORMATS:
            app.trace.start("convert." + source + "." + ext)
            app.menu(name, source)
            if ext == source:
                app.trace.frame()
                app.keys("Escape")
                app.find(conversion_menu(name, source))
                app.clean()
                continue
            app.click(ext.upper())
            app.options(ext, convert=True)
            app.text(name + "." + ext, "Destination")
            app.save("convert." + source + "." + ext)
            displayed = active(persisted(f"{source} preview", lambda s: active(s)["info"]["name"] == name
                                         and active(s)["cache"]["headers"]))
            assert displayed["info"]["kind"] == "file"
            assert displayed["cache"]["total"] == (5 if source in READSTAT[:2] else 3 if source in READSTAT else 205)
        app.trace.stop()
        print(f"  verified conversion choices for {name}", flush=True)
    app.quit()
    script, = [tab for tab in workspace()["tabs"] if tab["info"]["name"] == "untouched"]
    assert script["sql"] == files[-1].read_text() and not script["cache"]["headers"]
    assert all(sha256(path.read_bytes()).digest() == digest for path, digest in originals.items())


def exercise_full_disk(app):
    from workspace import until

    # Reserve enough space for the receipt and the start of the export,
    # then force the actual writer to report ENOSPC on the private image.
    app.trace.start("export.no-space")
    disk = ROOT.parent / "full"
    assert disk.is_mount()
    space = os.statvfs(disk)
    size = space.f_bavail * space.f_frsize
    assert 1 << 20 < size <= 16 << 20, size
    output = disk / "previous.csv"
    output.write_bytes(b"original\n")
    filler = disk / "filler"
    with filler.open("xb") as stream:
        stream.write(bytes(size - 64 * 1024))
        os.fsync(stream.fileno())
    space = os.statvfs(disk)
    assert 8192 < space.f_bavail * space.f_frsize <= 64 * 1024
    app.run("SELECT i AS id FROM range(40000) t(i) ORDER BY i", 40000)
    app.options("csv")
    app.edit(str(output), "Destination")
    app.click("Export")
    app.click("Replace file")
    app.error("No space left on device")
    app.trace.event("preserved", before=sha256(b"original\n").hexdigest(), after=digest(output),
                    bytesFree=space.f_bavail * space.f_frsize)
    assert output.read_bytes() == b"original\n" and not list(disk.glob(".pondpilot-export-*"))
    app.clean()
    filler.unlink()
    app.click("Export")
    app.click("Replace file")
    until("complete retry", lambda: output.stat().st_size > 65536)
    app.find("Export…")
    delimited(output, [("id",), *((str(i),) for i in range(40000))])
    assert not list(disk.glob(".pondpilot-export-*"))
    app.clean()
    retained = ROOT / "exported.resumed.csv"
    retained.write_bytes(output.read_bytes())
    app.trace.output(retained)
    output.unlink()
    print("  verified real ENOSPC, previous output preservation and all 40,000 retried rows")


def exercise(conversions):
    from workspace import Atspi, FOLDER, active, diagnostics, keys, kill_apps, locked, persisted

    assert Path.home() == ROOT.parent / "Offline User's 100%" and not FOLDER.exists()
    assert Path(os.environ["XDG_STATE_HOME"]) == FOLDER.parent and os.environ["XDG_RUNTIME_DIR"] == "/runtime"
    assert os.environ["AT_SPI_BUS_ADDRESS"] == "unix:path=/runtime/a11y.sock"
    Atspi.init()
    Atspi.set_timeout(1000, 1500)
    try:
        driver = installed_driver()
        if conversions:
            exercise_matrix(driver)
            assert not locked()
            return
        paths = [ROOT / name for name in SAMPLES]
        for path in paths:
            path.write_text(SAMPLES[path.name])
        app = driver("formats", *paths)
        app.text(QUERY)
        assert Path(f"/proc/{app.process.pid}/exe").samefile(Path.home() / ".local/bin/pondpilot")
        app.focus()
        keys("ctrl+Return")
        state = persisted("all format results", lambda s: active(s)["cache"]["total"] == 205)
        assert active(state)["cache"]["headers"] == list(NAMES)
        exercise_formats(app)
        exercise_errors(app)
        exercise_full_disk(app)
        exercise_web_rows(app)
        exercise_conversions(app)
        app.trace.start("export.quick")
        app.click("Orders")
        app.run(QUICK, 2058)
        app.click("Next page")
        app.find("101-200 out of 2,058 rows")
        app.options("csv", quick=True)
        app.text("Orders.csv", "Destination")
        app.save("quick.csv")
        app.find("101-200 out of 2,058 rows")
        app.trace.start("export.reopen")
        app.menu("convert_test")
        app.click("PARQUET")
        app.options("parquet", convert=True)
        app.click("Cancel")
        app.find("Export…")
        app.click("Orders")
        app.text(QUICK)
        app.quit()

        app = driver("formats-reopen")
        app.text(QUICK)
        app.trace.start("export.reopen")
        app.find("Saved preview")
        app.trace.frame()
        assert not any(n.get_name() in ("Export results", "Export…")
                       for n in app.nodes())
        app.trace.event("stale", quick=False, advanced=False)
        app.click("Create new query")
        audit = app.run("SELECT count(*) AS executions FROM export_audit", 1)
        assert audit["rows"] == [["1"]], audit["rows"]
        app.trace.event("audit", rows=audit["rows"])
        app.click("Orders")
        app.text(QUICK)
        app.focus()
        app.keys("ctrl+Return")
        app.find("1-100 out of 2,058 rows")
        app.export("reopened.csv")
        app.quit()
        assert not locked() and all(path.read_text() == SAMPLES[path.name] for path in paths)
        app.clean()
    except Exception:
        diagnostics()
        raise
    finally:
        kill_apps()
        Atspi.exit()


def delimited(path, expected, delimiter=","):
    with path.open(encoding="utf-8", newline="") as stream:
        rows = [tuple(row) for row in csv.reader(stream, delimiter=delimiter, strict=True)]
    assert rows == expected, path
    READERS.record(path, "csv", rows, delimiter=delimiter, width=len(rows[0]))


def excel(path, expected, name="Sheet1"):
    from openpyxl import load_workbook

    book = load_workbook(path, read_only=True)
    try:
        assert book.sheetnames == [name]
        rows = list(book.active.values)
        assert rows == expected, path
        READERS.record(path, "openpyxl", rows, sheet=book.active.title, width=len(rows[0]))
    finally:
        book.close()


def parquet(path, headers, expected, codec="snappy", schema=None):
    from datetime import date, time
    import pyarrow.parquet as pq

    with pq.ParquetFile(path) as data:
        assert data.schema_arrow.names == list(headers)
        if schema is None:
            schema = ["string" if name == "label" else "int64" for name in headers]
        assert [str(field.type) for field in data.schema_arrow] == schema, (path, data.schema_arrow)
        rows = []
        for group in range(data.num_row_groups):
            metadata = data.metadata.row_group(group)
            for column in range(metadata.num_columns):
                assert metadata.column(column).compression == codec.upper(), (path, metadata.column(column))
            for row in data.read_row_group(group).to_pylist():
                rows.append(tuple(str(cell) if isinstance(cell, (date, time)) else cell for cell in row.values()))
        assert rows == expected, path
        READERS.record(path, "pyarrow", rows, schema=schema, codec=data.metadata.row_group(0).column(0).compression,
                       groups=data.num_row_groups, headers=data.schema_arrow.names)


def json_rows(path, headers, expected):
    text = path.read_text()
    values = json.loads(text) if path.suffix == ".json" else [json.loads(line) for line in text.splitlines()]
    assert all(tuple(row) == tuple(headers) for row in values), path
    rows = [tuple(row.values()) for row in values]
    assert rows == expected, path
    READERS.record(path, "json", rows, headers=list(headers))


def xml_table(path, root_name, row_name, headers, expected):
    root = XML.parse(path).getroot()
    assert root.tag == root_name
    rows = []
    for row, text in zip(root, expected, strict=True):
        assert row.tag == row_name and tuple(node.tag for node in row) == headers
        rows.append(tuple(node.text or "" for node in row))
        assert rows[-1] == text, (path, text)
    READERS.record(path, "ElementTree", rows, root=root.tag, row=root[0].tag, headers=[child.tag for child in root[0]])


def markdown(path, headers, expected, *, standard=False, align=True):
    from markdown_it import MarkdownIt

    raw = path.read_text()
    if any("|" in cell for row in expected for cell in row):
        assert ("&#124;" if standard else "\\|") in raw
    widths = [len(s.strip()) for s in raw.splitlines()[1].split("|")[1:-1]]
    assert all(width >= 3 for width in widths) and (max(widths) > 3) == align
    if align:
        assert len({len(line) for line in raw.splitlines()}) == 1
    html = MarkdownIt().enable("table").render(raw)
    table = XML.fromstring(html.replace("<br>", "\n"))
    assert tuple(th.text for th in table.findall(".//thead//th")) == headers
    rows = [tuple(cell.text or "" for cell in row) for row in table.findall(".//tbody/tr")]
    assert rows == expected, (path, rows[:2])
    READERS.record(path, "markdown-it-py", rows, widths=widths, aligned=align, standard=standard,
                   headers=[th.text for th in table.findall(".//thead//th")])


def replay(cli, path, types, table="exported_table", before=""):
    # -c passes one SQL string, never interactive CLI commands. Safe mode
    # disables filesystem and network access in the disposable database.
    with tempfile.TemporaryDirectory() as folder:
        env = dict(HOME=folder, TMPDIR=folder, PATH="/usr/bin:/bin")
        sql = before + path.read_text() + f'\nDESCRIBE "{table}"; SELECT * FROM "{table}";'
        command = [cli, "-safe", "-no-agent", "-init", "/dev/null", "-bail", "-json", "-batch", ":memory:", "-c", sql]
        result = subprocess.run(command, env=env, capture_output=True, text=True, timeout=15)
        assert result.returncode == 0, (path, result.stderr)
        schema, end = json.JSONDecoder().raw_decode(result.stdout)
        rows = json.loads(result.stdout[end:])
        headers = [col["column_name"] for col in schema]
        actual = [col["column_type"] for col in schema]
        assert headers == list(rows[0]) and actual == types, (path, schema)
        READERS.record(path, "DuckDB 2.0.1", rows, table=table, precreated=bool(before), headers=headers, schema=actual)
        return rows


def verify_options(root, cli):
    expected = [(i, i * 2, f'O\'Brien, "東京" & <2> | \tnext\n{i}' if i % 2 else None) for i in range(205)]
    assert sum(row[1] for row in expected) == 41820
    strings = [tuple("" if cell is None else str(cell) for cell in row) for row in expected]
    delimited(root / "exported.csv", [NAMES, *strings])
    delimited(root / "exported.custom.csv", strings, ";")
    delimited(root / "exported.tsv", [NAMES, *strings], "\t")
    delimited(root / "exported.custom.tsv", strings, "\t")
    excel(root / "exported.xlsx", [NAMES, *expected])
    excel(root / "exported.custom.xlsx", expected, "P&L 2024")
    excel(root / "exported.small.xlsx", [(7,)])
    xml_table(root / "exported.xml", "data", "row", NAMES, strings)
    markdown(root / "exported.md", NAMES, strings)
    markdown(root / "exported.github.md", NAMES, strings)
    markdown(root / "exported.standard.md", NAMES, strings, standard=True, align=False)
    json_rows(root / "exported.json", NAMES, expected)
    json_rows(root / "exported.ndjson", NAMES, expected)
    sql = root / "exported.sql"
    assert sql.read_text().count('INSERT INTO "exported_table"') == 3
    types = ["BIGINT", "BIGINT", "VARCHAR"]
    assert replay(cli, sql, types) == [dict(zip(NAMES, row, strict=True)) for row in expected]
    parquet(root / "exported.parquet", NAMES, expected)
    for codec in CODECS:
        parquet(root / f"exported.{codec}.parquet", NAMES[:2], [row[:2] for row in expected], codec)

    single = (17, None, '東京, "P&L" | <2>\tnext')
    text = [("17", "", single[2])]
    xml_table(root / "exported.custom.xml", "orders", "order", NAMES, text)
    delimited(root / "exported.single.csv", text, ";")
    delimited(root / "exported.single.tsv", [NAMES, *text], "\t")
    excel(root / "exported.single.xlsx", [NAMES, single], "Orders")
    xml_table(root / "exported.single.xml", "orders", "order", NAMES, text)
    markdown(root / "exported.single.md", NAMES, text, align=False)
    assert replay(cli, root / "exported.single.sql", types, "orders_2") == [dict(zip(NAMES, single, strict=True))]
    for codec in CODECS:
        parquet(root / f"exported.single.{codec}.parquet", NAMES, [single], codec)

    # The DuckDB CLI renders exact DECIMAL values as JSON strings.
    values = dict(id=7, price="12.34", ok=True, missing=None, label="O'Brien")
    types = ["INTEGER", "DECIMAL(10,2)", "BOOLEAN", "VARCHAR", "VARCHAR"]
    typed = root / "exported.typed.sql"
    assert replay(cli, typed, types, "orders_2") == [values]
    strings = root / "exported.strings.sql"
    assert replay(cli, strings, ["VARCHAR"] * 5, "orders_2") == [
        dict(id="7", price="12.34", ok="true", missing=None, label="O'Brien")]
    insert = root / "exported.insert.sql"
    assert insert.read_text().startswith('INSERT INTO "orders_2"')
    before = "CREATE TABLE orders_2(id INTEGER, price DECIMAL(10,2), ok BOOL, missing VARCHAR, label VARCHAR);\n"
    assert replay(cli, insert, types, "orders_2", before) == [values]
    xml_table(root / "exported.corrected.xml", "orders", "order", tuple(values), [("7", "12.34", "true", "", "O'Brien")])
    delimited(root / "exported.empty.csv", [("n",)])
    delimited(root / "exported.resumed.csv", [("id",), *((str(i),) for i in range(40000))])
    ordered = [("i", "label"), *((str(i), f"東京, {i}" if i % 3 else "") for i in range(2057, -1, -1))]
    delimited(root / "exported.quick.csv", ordered)
    delimited(root / "exported.reopened.csv", ordered)


def verify_web_rows(root, cli):
    csv_header = 'normal_col,"comma,col","comma quote,""col"""'
    csv_row = 'normal val,"comma,val","comma quote, ""val"""'
    assert (root / "exported.web.csv").read_bytes() == f"{csv_header}\n{csv_row}".encode()
    assert (root / "exported.web2.csv").read_bytes() == b'normal val;"comma,val";"comma quote, ""val"""'
    heading = ("normal_col", "comma,col", 'comma quote,"col"')
    record = ("normal val", "comma,val", 'comma quote, "val"')
    delimited(root / "exported.web.csv", [heading, record])
    delimited(root / "exported.web2.csv", [record], ";")
    tsv_header = 'normal_col\ttab_col\t"tab quote,""col"""'
    tsv_row = 'normal val\t"comma\tval"\t"tab quote\t""val"""'
    assert (root / "exported.web.tsv").read_bytes() == f"{tsv_header}\n{tsv_row}".encode()
    assert (root / "exported.web2.tsv").read_bytes() == tsv_row.encode()
    heading = ("normal_col", "tab_col", 'tab quote,"col"')
    record = ("normal val", "comma\tval", 'tab quote\t"val"')
    delimited(root / "exported.web.tsv", [heading, record], "\t")
    delimited(root / "exported.web2.tsv", [record], "\t")
    excel(root / "exported.web.xlsx", [heading, record])

    sql = root / "exported.web.sql"
    assert sql.read_text().strip() == '''DROP TABLE IF EXISTS "exported_table";
CREATE TABLE "exported_table" (
  "normal_col" VARCHAR,
  "comma_col" VARCHAR,
  "sql_quote_col" VARCHAR
);

-- Inserting data into exported_table
-- Columns: normal_col, comma_col, sql_quote_col

INSERT INTO "exported_table" ("normal_col", "comma_col", "sql_quote_col") VALUES
('normal val', 'comma,val', 'sql "quote"');'''
    record = dict(normal_col="normal val", comma_col="comma,val", sql_quote_col='sql "quote"')
    assert replay(cli, sql, ["VARCHAR"] * 3) == [record]
    xml = root / "exported.web.xml"
    assert xml.read_text().strip() == '''<?xml version="1.0" encoding="UTF-8"?>
<data>
  <row>
    <normal_col>normal val</normal_col>
    <comma_col>comma,val</comma_col>
    <sql_quote_col>sql &quot;quote&quot;</sql_quote_col>
  </row>
</data>'''
    xml_table(xml, "data", "row", tuple(record), [tuple(record.values())])

    # The web fixture uses a raw pipe, which the GFM parser splits into an
    # extra column. Preserve the whole value and check the rendered table.
    heading = ("normal_col", "comma_col", "md_pipe_col")
    record = ("normal val", "comma,val", "md | pipe")
    header = "| normal_col | comma_col | md_pipe_col |\n"
    for kind, divider, suffix in (("web", "---------- | --------- | -----------", " "), ("web2", "--- | --- | ---", "")):
        path = root / f"exported.{kind}.md"
        expected = header + f"| {divider} |\n| normal val | comma,val | md \\| pipe{suffix} |\n"
        assert path.read_bytes() == expected.encode(), path.read_bytes()
        markdown(path, heading, [record], align=kind == "web")

    path = root / "exported.roundtrip.csv"
    # The single-column auto-detection in DuckDB 2.0.1 preserves doubled
    # quotes. Match the web round-trip fixture's displayed values and bytes.
    expected = '"col,""""name"\n"all in: comma, dobule"""""""",\nafter newline"'
    assert path.read_bytes() == expected.encode(), path.read_bytes()
    delimited(path, [('col,""name',), ('all in: comma, dobule"""",\nafter newline',)])


def conversion_fixture(source):
    # tests/integration/file-import-export/readstat.spec.ts describes the
    # displayed rows. The output uses raw numeric values without grouping.
    if source in ("dta", "sas7bdat"):
        headers = ("mychar", "mynum", "mydate", "dtime", "mylabl", "myord", "mytime")
        flag = "int8" if source == "dta" else "double"
        schema = ["string", "double", "date32[day]", "timestamp[us]", flag, flag, "time64[us]"]
        cast = int if source == "dta" else float
        rows = [
            ("a", 1.1, "2018-05-06", "2018-05-06 10:10:10", cast(1), cast(1), "10:10:10"),
            ("b", 1.2, "1880-05-06", "1880-05-06 10:10:10", cast(2), cast(2), "23:10:10"),
            ("c", -1000.3, "1960-01-01", "1960-01-01 00:00:00", cast(1), cast(3), "00:00:00"),
            ("d", -1.4, "1583-01-01", "1583-01-01 00:00:00", cast(2), cast(1), "16:10:10"),
            ("e", 1000.3, None, None, cast(1), cast(1), None),
        ]
        return headers, schema, rows
    if source in READSTAT:
        headers = ("NAME", "AGE", "SCORE") if source == "por" else ("name", "age", "score")
        rows = [("Alice", 30.0, 95.5), ("Bob", 25.0, 87.3), ("Carol", 35.0, 91.0)]
        return headers, ["string", "double", "double"], rows
    cast = float if source == "xlsx" else int
    schema = ["double", "double"] if source == "xlsx" else ["int64", "int64"]
    return NAMES[:2], schema, [(cast(i), cast(i * 2)) for i in range(205)]


def verify_matrix(root, cli):
    sql_types = {"string": "VARCHAR", "int8": "TINYINT", "int64": "BIGINT", "double": "DOUBLE",
                 "date32[day]": "DATE", "timestamp[us]": "TIMESTAMP", "time64[us]": "TIME"}
    for source in SOURCES:
        headers, schema, expected = conversion_fixture(source)
        strings = [tuple("" if cell is None else str(cell) for cell in row) for row in expected]
        if source in ("csv", "xlsx", "table", "view"):
            parquet(root / f"exported.retry.{source}.parquet", headers, expected, schema=schema)
        for ext in FORMATS:
            path = root / f"exported.convert.{source}.{ext}"
            if source == ext:
                assert not path.exists()
            elif ext == "parquet":
                parquet(path, headers, expected, schema=schema)
            elif ext in ("json", "ndjson"):
                json_rows(path, headers, expected)
            elif ext == "xml":
                xml_table(path, "data", "row", headers, strings)
            elif ext == "md":
                markdown(path, headers, strings)
            elif ext == "xlsx":
                excel(path, [headers, *expected])
            elif ext == "sql":
                types = [sql_types[t] for t in schema]
                assert replay(cli, path, types) == [dict(zip(headers, row, strict=True)) for row in expected], path
            else:
                delimited(path, [headers, *strings], "\t" if ext == "tsv" else ",")


def verify(work, cli):
    hashes = {}
    for mode in ("x11", "wayland"):
        root = work / f"{mode}-formats"
        verify_options(root, cli)
        verify_web_rows(root, cli)
        conversions = work / f"{mode}-conversions"
        verify_matrix(conversions, cli)
        hashes[mode] = {p.name: sha256(p.read_bytes()).hexdigest()
                        for folder in (root, conversions) for p in folder.glob("exported.*")}
        READERS.finish(work, mode)
        print(f"Verified {len(hashes[mode])} {mode} outputs with independent readers")
    assert hashes["x11"] == hashes["wayland"], "Different files or bytes on the two displays"
    print("All nine formats, four Parquet codecs, 117 conversion cases, failures and restart verified")


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Assertions are required")
    if sys.argv[1:] in (["--formats"], ["--conversions"]):
        exercise(sys.argv[1] == "--conversions")
    elif len(sys.argv) == 4 and sys.argv[1] == "--prepare":
        prepare(Path(sys.argv[2]), Path(sys.argv[3]))
    elif len(sys.argv) == 4 and sys.argv[1] == "--verify":
        verify(Path(sys.argv[2]), Path(sys.argv[3]))
    else:
        raise SystemExit("Use bash tests/package.sh archive.tar.gz --formats")
