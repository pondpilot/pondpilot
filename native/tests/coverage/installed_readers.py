"""Observe each installed local reader twice on a private, offline desktop."""

import base64
from contextlib import contextmanager, suppress
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import time


def prepare(work, cli):
    """Reuse the loopback objects and original statistical samples outside the sandbox."""
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    from installed_formats import READSTAT
    from remote import write_numbers_json, write_orders_parquet

    folder = work / "reader-fixtures"
    folder.mkdir()

    def db(sql):
        subprocess.run([cli, "-no-agent", "-init", os.devnull, "-bail", "-c", sql],
                       cwd=folder, env=dict(HOME=str(work), TMPDIR=str(work / "tmp"), PATH="/usr/bin:/bin"),
                       check=True, timeout=20)

    write_numbers_json(folder / "numbers.json")
    write_orders_parquet(Path("data.parquet"), db)
    fixtures = Path(__file__).resolve().parents[3] / "tests/fixtures/readstat"
    for ext in READSTAT:
        shutil.copyfile(fixtures / ("sample." + ext), folder / f"sample_{ext}.{ext}")


if __name__ == "__main__" and sys.argv[1:2] == ["--prepare"]:
    prepare(Path(sys.argv[2]).resolve(), sys.argv[3])
    sys.exit()


from installed_evidence import MODE, REQUEST, installed_process, mapped_driver, screenshot  # noqa: E402
from installed_grid import GridApp  # noqa: E402
from installed_provenance import CleanInstall  # noqa: E402
from installed_sql import FileWatch, click, digest, labels  # noqa: E402
from workspace import (  # noqa: E402
    Atspi, EDITOR, FOLDER, OWNER, STATE, active, kill_apps, locked, persisted, workspace,
)
from gi.repository import Gio, GLib  # noqa: E402


ROOT = Path.cwd()
FIXTURES = ROOT.parent / "reader-fixtures"


def query(app, sql, first):
    if not first:
        app.edit(sql)
    field = app.find(EDITOR)
    entered = Atspi.Text.get_text(field, 0, -1)
    prior = active(workspace())["info"]["recent"]
    target = click(app, "Run all")

    def finished(saved):
        tab = active(saved)
        # An autosave immediately before Run can already own this document's
        # sole version. Only a new execution advances recent on this open tab.
        versions = tab["info"]["versions"]
        return (tab["sql"] == sql and tab["info"]["recent"] != prior and tab["cache"]["headers"]
                and versions and versions[-1]["content"] == sql)

    tab = active(persisted("new query result", finished))
    app.find("Run all")
    view = app.view()
    return dict(target=target, entered=entered, sql=tab["sql"], id=tab["info"]["id"],
                previous=str(prior), recent=str(tab["info"]["recent"]),
                result={k: tab["cache"][k] for k in ("headers", "types", "rows", "total", "offset")},
                grid=view["grid"], columns=[h["title"] for h in view["headers"]],
                rendered=[[r["index"], [c["text"] for c in r["cells"]]] for r in view["rows"]])


def run(header, plan):
    case = header["id"]
    library = case.removeprefix("library-probe.")
    folder = ROOT / "evidence" / case
    folder.mkdir(parents=True)
    log = folder / "input.log"
    log.write_text(json.dumps(header) + "\n")
    paths = [ROOT / name for name in plan["files"]]
    for path in paths:
        assert path.parent == ROOT and not path.exists()
        if path.suffix == ".xlsx":
            path.write_bytes(base64.b64decode(plan["workbook"], validate=True))
        else:
            shutil.copyfile(FIXTURES / path.name, path)
    script = ROOT / (library + ".sql")
    script.write_text(plan["sql"][0])
    paths.append(script)

    def inputs():
        return {p.name: digest(p) for p in paths}

    def emit(event, **data):
        with log.open("a", encoding="utf8") as stream:
            print(json.dumps(dict(ns=time.monotonic_ns(), event=event, **data), ensure_ascii=False), file=stream)

    @contextmanager
    def capture_failure():
        # CleanInstall reaps a failed process before uninstall. Retain the
        # visible error while its window still exists.
        try:
            yield
        except Exception:
            if app and app.process.poll() is None:
                with suppress(AssertionError, GLib.Error):
                    print("  controls", [s[:120] for s in labels(app)][-75:])
                screenshot(folder / "interrupted.png")
            raise

    for n in (1, 2):
        if FOLDER.exists():
            FOLDER.rename(ROOT / (case + "-previous-" + str(n)))
        watch = FileWatch(readonly=tuple(p.name for p in paths))
        app = None
        try:
            with CleanInstall(library, n) as install, capture_failure():
                # Withhold the actual linked dependency in this private copy, verify
                # the installer diagnostic, then use the repaired copy for the read.
                if n == 2:
                    install.hide()
                    install.restore()
                fresh = not FOLDER.exists()
                before = inputs()
                app = GridApp(case + "-" + str(n), *paths)
                app.focus()
                app.text(plan["sql"][0])
                # Script loading can finish before the asynchronous catalog job.
                saved = persisted("script and catalog", lambda s: s["tabs"] and active(s)["info"]["kind"] == "script"
                                  and {item["path"] for item in s["sources"]} == set(map(str, paths[:-1])))
                install.observe(app.process)
                tab = active(saved)
                emit("launch", **installed_process(app.process, header, paths), n=n, fresh=fresh,
                     lock=locked(), owner=OWNER.exists(), cwd=str(ROOT), inputs=before, id=tab["info"]["id"],
                     recent=str(tab["info"]["recent"]), headers=tab["cache"]["headers"],
                     sources=[[s["path"], s["alias"], s["workbook"], s["sheet"]] for s in saved["sources"]])
                for index, sql in enumerate(plan["sql"]):
                    result = query(app, sql, not index)
                    name = "frame.png" if n == 1 and not index else f"grid-{n}-{index}.png"
                    emit("query", **result, name=name, frame=screenshot(folder / name))
                driver = mapped_driver(app.process)
                app.quit()
                emit("quit", pid=app.process.pid, exit=app.process.returncode, driver=driver, lock=locked(),
                     owner=OWNER.exists(), workspace=digest(STATE), database=digest(FOLDER / "pondpilot.db"))
        except (AssertionError, GLib.Error, OSError, subprocess.SubprocessError, ValueError, RuntimeError) as exc:
            print("  interrupted", case, n, repr(exc))
            name = "interrupted.png" if (folder / "frame.png").exists() else "frame.png"
            if (folder / "interrupted.png").exists():
                (folder / "interrupted.png").rename(folder / name)
            else:
                screenshot(folder / name)
            emit("interrupted", reason=str(exc) or type(exc).__name__, name=name, frame=digest(folder / name))
            kill_apps()
            break
        finally:
            touched = watch.finish()
        emit("uninstall", record=install.record, touched=touched, inputs=inputs())


def main():
    assert __debug__ and Path(os.environ["XDG_STATE_HOME"]) == FOLDER.parent
    assert ROOT.name == MODE + "-readers" and Path.home() == ROOT.parent / "Offline User's 100%"
    assert os.environ["AT_SPI_BUS_ADDRESS"] == "unix:path=/runtime/a11y.sock"
    assert not FOLDER.exists() and "LD_LIBRARY_PATH" not in os.environ
    assert len(Path("/proc/net/route").read_text().splitlines()) == 1
    headers = json.loads(REQUEST.read_bytes())[MODE]
    cases = json.loads(Path("../readers.json").read_bytes())
    assert list(cases) == list(headers) and cases
    Atspi.init()
    Atspi.set_timeout(1000, 1500)
    GridApp.bus = Gio.DBusConnection.new_for_address_sync(
        os.environ["AT_SPI_BUS_ADDRESS"],
        Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT | Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION, None, None,
    )
    try:
        for case, plan in cases.items():
            assert headers[case]["id"] == case and re.fullmatch(r"library-probe\.(json|parquet|excel|readstat)", case)
            print("  observing", case, flush=True)
            run(headers[case], plan)
    finally:
        kill_apps()
        GridApp.bus.close_sync(None)
        Atspi.exit()


if __name__ == "__main__":
    main()
