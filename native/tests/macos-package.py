"""Test user-local installation. Only the Darwin run launches a packaged app."""

import ctypes
import json
import os
from pathlib import Path
import plistlib
import shutil
import struct
import subprocess
import tarfile
import sys
import time
import tempfile

NATIVE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(NATIVE / "macos"))
sys.dont_write_bytecode = True
import package


def descriptions(contents):
    info = plistlib.loads((contents / "Info.plist").read_bytes())
    assert info["CFBundleIdentifier"] == "io.pondpilot.PondPilot"
    assert info["CFBundleExecutable"] == "pondpilot"
    assert info["LSMinimumSystemVersion"] == "15.0"
    assert info["LSArchitecturePriority"] == ["arm64"]
    types = info["CFBundleDocumentTypes"]
    assert all(t["CFBundleTypeRole"] == "Viewer" and t["LSHandlerRank"] == "Alternate" for t in types)
    assert {ext for t in types for ext in t["CFBundleTypeExtensions"]} == {
        "csv", "tsv", "json", "xlsx", "parquet", "duckdb", "db", "sql", "zip",
        "dta", "xpt", "sas7bdat", "por", "sav", "zsav",
    }
    docs = contents / "Resources/docs"
    source = package.digest(docs / "native-source.tar.gz")
    assert (docs / "VERSION").read_text().strip().endswith(source[:12])


def installer_fixture(work):
    # Only exercise source archiving, metadata and the shell installer on
    # non-Apple hosts. Opaque fixture files are never run as executables.
    directory = work / "fixture"
    contents = directory / "PondPilot.app/Contents"
    docs = contents / "Resources/docs"
    docs.mkdir(parents=True)
    package.snapshot(docs / "native-source.tar.gz")
    package.snapshot(work / "second.tar.gz")
    assert package.digest(docs / "native-source.tar.gz") == package.digest(work / "second.tar.gz")
    package.describe(contents)
    for name in ("MacOS/pondpilot", "MacOS/resvg", "Frameworks/libduckdb.dylib"):
        path = contents / name
        path.parent.mkdir(exist_ok=True)
        path.write_bytes(b"installer fixture\n")
        path.chmod(0o755)
    for name in ("install.sh", "README.md"):
        shutil.copy2(NATIVE / "macos" / name, directory)
    dest = work / "installer-fixture.zip"
    package.archive(directory, dest)
    package.archive(directory, work / "second.zip")
    assert package.digest(dest) == package.digest(work / "second.zip")
    return dest


def metal_available():
    # Probe before launching the app. A failed render on a machine with a
    # Metal device must fail the test, including on a virtualized runner.
    metal = ctypes.CDLL("/System/Library/Frameworks/Metal.framework/Metal")
    metal.MTLCreateSystemDefaultDevice.argtypes = []
    metal.MTLCreateSystemDefaultDevice.restype = ctypes.c_void_p
    return bool(metal.MTLCreateSystemDefaultDevice())


def launch(app, work, env, state, metal):
    contents = app / "Contents"
    resources = contents / "Resources"
    subprocess.run(["plutil", "-lint", contents / "Info.plist"], check=True)
    objects = subprocess.check_output(["bash", NATIVE / "tests/macos-link.sh", contents])
    assert objects == (resources / "docs/MACOS-ABI.tsv").read_bytes()
    assert (resources / "PondPilot.icns").read_bytes().startswith(b"icns")
    assert (resources / "fonts/NotoEmoji.ttf").stat().st_size > 0
    with tarfile.open(resources / "licenses/resvg-notices.tar.gz") as notices:
        assert len(notices.getnames()) >= 100
    extensions = [f"{name}.duckdb_extension" for name in ("avro", "httpfs")]
    assert {path.name for path in (contents / "Frameworks").iterdir()} == {"libduckdb.dylib", *extensions}
    # Apple finds every program file, also in an archive. sign.sh signs these.
    programs = {path for name in ("MacOS", "Frameworks") for path in (contents / name).iterdir()}
    for path in contents.rglob("*"):
        if path.is_file() and not path.is_symlink():
            with path.open("rb") as data:
                magic = data.read(4)
            assert (magic in (b"\xcf\xfa\xed\xfe", b"\xca\xfe\xba\xbe")) == (path in programs), path
            assert magic[:2] != b"\x1f\x8b" or path.name.endswith(".tar.gz"), path
    sample = resources / "sample-data" / package.SAMPLE
    env = {key: env[key] for key in ("HOME", "XDG_STATE_HOME", "TMPDIR")}
    env.update(PATH="/usr/bin:/bin:/usr/sbin:/sbin", LANG="en_US.UTF-8")
    svg = (b'<svg xmlns="http://www.w3.org/2000/svg" width="100" height="80">'
           b'<rect x="20" width="50" height="80" fill="blue"/></svg>')
    png = subprocess.check_output([contents / "MacOS/resvg", "--zoom", "2", "-", "-c"],
                                  input=svg, cwd=work, env=env, timeout=15)
    assert png[:8] == b"\x89PNG\r\n\x1a\n" and struct.unpack(">II", png[16:24]) == (200, 160)
    workspace(contents / "MacOS/pondpilot", work, env, state, sample, metal)
    if metal:
        loads(contents / "MacOS/pondpilot", work, env, sample, extensions)
        if os.environ.get("GITHUB_ACTIONS"):
            # Opens windows and takes the focus, so not on somebody's desktop.
            second_launch(contents / "MacOS/pondpilot", work, env)


def second_launch(binary, work, env):
    """Another launch brings the open window to the front and ends."""
    state = Path(env["XDG_STATE_HOME"]) / "pondpilot"

    def front():
        name = subprocess.check_output(["lsappinfo", "front"], text=True).strip()
        info = subprocess.check_output(["lsappinfo", "info", "-only", "pid", name], text=True)
        return int(info.split("=")[-1]) if "=" in info else 0

    def until(label, test):
        for _ in range(100):
            if test():
                return
            time.sleep(0.2)
        raise AssertionError(f"Timed out waiting for {label}, in front is {front()}")

    app = subprocess.Popen([binary], cwd=work, env=env)
    try:
        until("the first window", lambda: front() == app.pid)
        subprocess.run(["open", "-a", "Calculator"], check=True)
        until("another app", lambda: front() != app.pid)
        owner = (state / "workspace.owner").read_bytes()
        subprocess.run([binary], cwd=work, env=env, timeout=20, check=True)
        until("the window of the first launch", lambda: front() == app.pid)
        assert app.poll() is None and (state / "workspace.owner").read_bytes() == owner
        assert not (state / "workspace.show").exists()
        print("Second launch showed the open window")
    finally:
        subprocess.run(["killall", "Calculator"], check=False)
        app.kill()
        app.wait()


def loads(binary, work, env, sample, extensions):
    app = subprocess.Popen([binary, "--headless-render", work / "loads.png", "--frames", "100000", sample],
                           cwd=work, env=env)
    try:
        for _ in range(150):
            mapped = subprocess.run(["lsof", "-a", "-p", str(app.pid), "-d", "txt", "-Fn"],
                                    capture_output=True, text=True).stdout
            if all(f"/Frameworks/{name}\n" in mapped for name in extensions):
                return
            assert app.poll() is None, "The app ended early"
            time.sleep(0.2)
        raise AssertionError(f"The app did not load {extensions}")
    finally:
        app.kill()
        app.wait()


def workspace(binary, work, env, state, sample, metal):
    script = work / "Sales' review 50%.sql"
    sql = "SELECT count(*) AS installed_rows FROM pondpilot.main.regional_sales_metrics_2024"
    script.write_text(sql)
    before = package.digest(sample)

    def run(label, *paths):
        frame = work / f"{label}.png"
        result = subprocess.run([binary, "--headless-render", frame, "--frames", "48", *paths],
                                cwd=work, env=env, timeout=90)
        if not metal:
            # run_window returns 2 on a window-open error. The app must
            # still save the script and release ownership before exiting.
            assert result.returncode == 2 and not frame.exists(), result
            return
        result.check_returncode()
        assert frame.read_bytes()[:8] == b"\x89PNG\r\n\x1a\n" and frame.stat().st_size > 2000

    # The source queue runs in the event loop. Without a GPU, test the SQL
    # import and recovery paths which complete before opening a window.
    inputs = (sample, script) if metal else (script,)
    run("import", *inputs)
    for phase in ("import", "restart"):
        if phase == "restart":
            run(phase)
        metadata = json.loads((state / "workspace.json").read_text())
        assert metadata["version"] == 1
        assert not (state / "workspace.owner").exists()
        if metal:
            assert any(source["path"] == str(sample.resolve()) for source in metadata["sources"])
        tab = metadata["tabs"][metadata["active"]]
        assert tab["sql"] == sql and tab["cache"]["rows"] == [] and tab["info"]["versions"] == []
    assert package.digest(sample) == before and script.read_text() == sql
    assert (state / "pondpilot.db").stat().st_size > 0

    legacy = work / "legacy" / "pondpilot"
    legacy.mkdir(parents=True, mode=0o700)
    legacy_sql = "SELECT count(*) FROM data" if metal else "SELECT 42 AS answer"
    old = json.dumps({"tabs": [{"path": str(sample) if metal else "", "sql": legacy_sql}],
                      "active": 0, "light": True}).encode()
    (legacy / "workspace.json").write_bytes(old)
    env["XDG_STATE_HOME"] = str(legacy.parent)
    run("migration")
    assert (legacy / "workspace.before-v1.json").read_bytes() == old
    metadata = json.loads((legacy / "workspace.json").read_text())
    assert metadata["version"] == 1 and metadata["tabs"][0]["info"]["versions"] == []
    if metal:
        assert metadata["tabs"][0]["info"]["binding"] == "regional_sales_metrics_2024"
    else:
        assert metadata["tabs"][0]["sql"] == legacy_sql


def check(work, archive, metal):
    portable = archive is None
    dest = installer_fixture(work) if portable else archive
    if portable:
        subprocess.run(["unzip", "-q", dest, "-d", work], check=True)
    else:
        checksum = Path(str(dest) + ".sha256").read_text().split()[0]
        assert package.digest(dest) == checksum
        subprocess.run(["ditto", "-x", "-k", dest, work], check=True)
    extracted = work / "PondPilot"
    source = extracted / "PondPilot.app"
    descriptions(source / "Contents")
    home = work / "Offline user's 100%"
    env = dict(os.environ, HOME=str(home), XDG_STATE_HOME=str(home / ".local/state"))
    state = home / ".local/state/pondpilot"
    state.mkdir(parents=True, mode=0o700)
    marker = state / "unrelated"
    marker.write_text("keep")
    app = home / "Applications/PondPilot.app"
    previous = app.parent / ".PondPilot.previous"
    version = Path("Contents/Resources/docs/VERSION")
    sums = Path("Contents/Resources/SHA256SUMS")

    def manage(*args, reject=False):
        result = subprocess.run(["bash", extracted / "install.sh", *args], env=env, cwd=work,
                                capture_output=True, timeout=60)
        assert (result.returncode != 0) == reject, (args, result.stdout, result.stderr)

    manage("--check")
    app.mkdir(parents=True)
    (app / "pre-existing").write_text("untouched")
    manage(reject=True)
    assert (app / "pre-existing").read_text() == "untouched"
    shutil.rmtree(app)
    rejected = source / "Contents/Frameworks/extra"
    rejected.write_text("extra")
    manage(reject=True)
    rejected.unlink()
    rejected.symlink_to(marker)
    manage(reject=True)
    rejected.unlink()
    assert not app.exists()
    manage()
    manage()
    assert not previous.exists()
    original = (app / version).read_bytes()
    if not portable:
        launch(app, work, env, state, metal)
    saved = {path.name: package.digest(path) for path in state.iterdir() if path.is_file()}
    lock = app.parent / ".PondPilot.installing"
    lock.mkdir()
    manage("--uninstall", reject=True)
    lock.rmdir()
    (source / version).write_bytes(original + b"-update")
    manage(reject=True)
    assert (app / version).read_bytes() == original
    old_hash = package.digest(app / version)
    updated = package.digest(source / version)
    (source / sums).write_text((source / sums).read_text().replace(old_hash, updated))
    manage()
    assert (previous / version).read_bytes() == original and package.digest(app / version) == updated
    manage("--rollback")
    assert (app / version).read_bytes() == original and package.digest(previous / version) == updated
    manage("--uninstall")
    assert not app.exists() and not previous.exists()
    assert marker.read_text() == "keep"
    assert saved == {path.name: package.digest(path) for path in state.iterdir() if path.is_file()}


if __name__ == "__main__":
    archive = None
    metal = False
    if sys.argv[1:] != ["--portable"]:
        if len(sys.argv) < 2 or not sys.argv[1].endswith(".zip") or sys.argv[2:] not in ([], ["--allow-no-metal"]):
            raise SystemExit("Expected --portable or an archive.zip followed by optional --allow-no-metal.")
        if sys.platform != "darwin" or os.uname().machine != "arm64":
            raise SystemExit("The runtime test requires an Apple Silicon Mac.")
        archive = Path(sys.argv[1]).resolve()
        metal = metal_available()
        if not metal and not sys.argv[2:]:
            raise SystemExit("The installed application render test requires a Metal device.")
    with tempfile.TemporaryDirectory(dir=os.environ["TMPDIR"], prefix="pondpilot-mac-test.") as stage:
        check(Path(stage).resolve(), archive, metal)
    if archive is None:
        print("Passed portable installer and archive tests only.")
    elif metal:
        print("Passed Apple Silicon package, Metal startup, restore, migration and installer tests.")
    else:
        print("Passed Apple Silicon installer, chart export, SQL recovery and no-device tests. "
              "No Metal device was available for rendering or CSV import.")
