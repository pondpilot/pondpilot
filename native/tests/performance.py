"""Real Linux window benchmarks. Run with bash tests/workspace.sh performance."""

import errno
import hashlib
import json
import math
import os
from pathlib import Path
from statistics import median
import struct
import subprocess
import time
from typing import NamedTuple

from performance_capture import Capture
from workspace import (
    Atspi, App, EDITOR, FOLDER, GUIDE, STATE, WELCOME, X11, active, diagnostics, keys, kill_apps,
    persisted, run, saved_tab, until,
)


class Frame(NamedTuple):
    ns: int
    line: int
    column: int
    query: int
    row: int
    changes: int


RECORD = struct.Struct("=QIIIII4x")
capture = Capture()


def sample(label, values, budget):
    p95 = sorted(values)[math.ceil(len(values) * 0.95) - 1]
    capture.measure(label, raw_ms=values, median_ms=median(values), p95_ms=p95, budget_p95_ms=budget)
    print(f"  {label} raw_ms={json.dumps([round(value, 3) for value in values])}")
    print(f"  {label} n={len(values)} median_ms={median(values):.2f} p95_ms={p95:.2f} "
          f"max_ms={max(values):.2f} budget_p95_ms={budget}")
    assert 0 < min(values) and p95 <= budget, f"{label} p95 {p95:.2f} exceeded {budget} ms"


class Measured(App):
    def __init__(self, label, limited=False, state=None):
        # The probe records every frame on the UI thread. A file on disk can block
        # that write behind unrelated filesystem work and look like a slow frame.
        self.trace = os.memfd_create(f"{label}.frames")
        self.offset = 0
        self.frames = []
        env = dict(os.environ, LD_PRELOAD=str(Path("../bin/frames.so").resolve()),
                   POND_TRACE_FD=str(self.trace))
        if state is not None:
            env["XDG_STATE_HOME"] = str(state)
        if limited:
            env["POND_LIMIT_DB"] = "1"
        self.started = time.monotonic_ns()
        super().__init__(label, env=env, pass_fds=(self.trace,))
        # The child can still have the parent's executable while Linux
        # completes execve. The presentation timestamp already uses started.
        binary = Path(f"/proc/{self.process.pid}/exe")
        until(f"{label} running the measured binary", lambda: binary.samefile("../bin/pondpilot"), 2)

    def read(self):
        assert self.process.poll() is None, f"{self.label} exited with {self.process.returncode}"
        # Both processes share one file position, so never seek here.
        data = os.pread(self.trace, os.fstat(self.trace).st_size - self.offset, self.offset)
        length = len(data) - len(data) % RECORD.size
        self.offset += length
        self.frames.extend(Frame(*fields) for fields in RECORD.iter_unpack(data[:length]))

    def latency(self, start, condition=lambda f: True):
        deadline = time.monotonic() + 10
        index = len(self.frames)
        while time.monotonic() < deadline:
            self.read()
            for frame in self.frames[index:]:
                if frame.ns > start and condition(frame):
                    return (frame.ns - start) / 1e6
            index = len(self.frames)
            time.sleep(0.002)
        raise AssertionError(f"No matching {self.label} frame. Last frames {self.frames[-4:]}")

    def peak(self):
        status = Path(f"/proc/{self.process.pid}/status").read_text()
        return int(status.split("VmHWM:", 1)[1].split()[0]) / 1024


def await_run(app):
    # The editor is visible before the database worker finishes opening.
    app.find("Run all", lambda node: node.get_state_set().contains(Atspi.StateType.ENABLED))


def launch():
    # Evict only the disposable application bundle from the page cache.
    # System libraries, drivers and the kernel's own caches remain shared.
    for folder in [Path("../bin/pondpilot").resolve().parent, "../lib", "../share"]:
        for path in Path(folder).rglob("*"):
            if path.is_file():
                with path.open("rb") as stream:
                    os.fsync(stream.fileno())
                    os.posix_fadvise(stream.fileno(), 0, 0, os.POSIX_FADV_DONTNEED)
    capture.event("host.renderer", "launch", profile="fresh", cache="bundle eviction requested")
    app = Measured("fresh")
    first = app.latency(app.started)
    app.find(WELCOME)
    renderer = next(line for line in Path("fresh.log").read_text().splitlines() if line.startswith("renderer="))
    print(renderer)
    capture.measure("cold", pid=app.process.pid, renderer=renderer, fresh_profile_ms=first, peak_mib=app.peak())
    print(f"  cold_bundle_fresh_profile_ms={first:.2f} peak_mib={app.peak():.2f}")
    assert first <= 5000
    app.click("Get started")
    app.find(GUIDE)
    app.click("New Query")
    app.text("")
    await_run(app)
    query = "SELECT 42 AS answer, 'compatible' AS status"
    capture.event("host.renderer", "new-query", pid=app.process.pid, renderer=renderer, sql=query, key="ctrl+Return")
    result = app.query(query, ["answer", "status"], [["42", "compatible"]])
    app.find("42")
    app.find("compatible")
    capture.frame("host.renderer", "compatible", ms=first, rows=result["cache"]["rows"])
    print("  renderer check returned answer=42 status=compatible")
    sql = "SELECT 42 AS restart"
    app.edit(sql, save=True)
    saved_tab(sql)
    app.quit()
    launches = []
    for n in range(5):
        app = Measured(f"restart-{n}")
        launches.append(app.latency(app.started))
        app.text(sql)
        app.quit()
    sample("restart", launches, 2000)

    before = STATE.read_bytes()
    unseen = Path("unopened script.sql").resolve()
    unseen.write_text("SELECT 88 AS never_opened", encoding="utf-8")
    env = dict(os.environ, VK_DRIVER_FILES=str(Path.cwd() / "missing.json"))
    if "host.no-renderer" in capture.cases:
        capture.launch_without_driver(env, unseen)
    else:
        missing = App("missing-renderer", unseen, env=env)
        assert missing.process.wait(timeout=10) == 2
    log = Path("missing-renderer.log").read_text()
    assert "no adapter" in log or "No suitable graphics adapter" in log, log
    assert "Check your Wayland or X11 session and Vulkan driver" in log, log
    assert STATE.read_bytes() == before
    capture.event("host.no-renderer", "diagnosed", exit=2, before=hashlib.sha256(before).hexdigest(),
                  after=hashlib.sha256(STATE.read_bytes()).hexdigest(), log=log.strip())
    app = Measured("typing")
    app.text(sql)
    capture.frame("host.no-renderer", "restored", pid=app.process.pid, sql=sql)
    print("  missing renderer reported, clean exit and restart passed")
    return app


def typing(app):
    for lines, budget in [(1, 100), (3001, 150), (100_000, 250)]:
        sql = "-- editor fixture\n" * (lines - 1) + "-- "
        start = time.monotonic_ns()
        app.edit(sql)
        app.latency(start, lambda f: f.line == lines and f.column == 4)
        values = []
        for col in range(5, 45):
            start = time.monotonic_ns()
            keys("a")
            values.append(app.latency(start, lambda f: f.line == lines and f.column == col))
        app.text(sql + "a" * len(values))
        sample(f"typing_lines={lines}", values, budget)
    capture.measure("typing", key="a", count=len(values), peak_mib=app.peak())
    capture.frame("host.performance", "last-caret", line=lines, column=col)
    print(f"  typing_peak_mib={app.peak():.2f}")
    app.quit()


def scroll(app):
    grid = app.find(lambda name: name.startswith("Result grid."))
    box = Atspi.Component.get_extents(grid, Atspi.CoordType.SCREEN)
    x, y = box.x + box.width // 2, box.y + box.height // 2
    if X11:
        run("xdotool", "mousemove", str(x), str(y))
    else:
        pointer = Path("pointer").open("w", buffering=1)
        pointer.write(f"{x} {y}\n")
    time.sleep(0.2)
    app.read()
    start = len(app.frames)
    next_event = time.monotonic()
    # Each 15-step pass moves 45 rows within a 100-row page.
    events = 150
    for n in range(events):
        button = "5" if n // 15 % 2 == 0 else "4"
        if X11:
            run("xdotool", "mousedown", button, "mouseup", button)
        else:
            pointer.write("1\n" if button == "5" else "-1\n")
        next_event += 0.020
        time.sleep(max(0, next_event - time.monotonic()))
    time.sleep(0.2)
    if not X11:
        pointer.write("0\n")
        pointer.close()
    app.read()
    frames = [f for prev, f in zip(app.frames[start - 1:], app.frames[start:]) if f.changes != prev.changes]
    print(f"  scroll_events={events} changed_frames={len(frames)}")
    capture.measure("scroll", events=events, interval_ms=20, changed_frames=len(frames))
    assert len(frames) >= 0.6 * events
    assert max(f.row for f in frames) - min(f.row for f in frames) >= 30
    sample("scroll_changed_frame", [(b.ns - a.ns) / 1e6 for a, b in zip(frames, frames[1:])], 75)


def sustained():
    app = Measured("sustained", limited=True)
    app.find(EDITOR)
    await_run(app)
    app.click("Add data source")
    app.click("Try sample sales data")
    sales = persisted("bundled sample", lambda s: active(s)["cache"]["total"] == 36)
    assert active(sales)["cache"]["rows"][0][:3] == ["2024-01", "North", "54774"]
    capture.measure("sample", rows=active(sales)["cache"]["total"], first=active(sales)["cache"]["rows"][0][:3])
    app.click("Create new query")
    app.text("")
    app.query("SELECT current_setting('threads') AS workers, current_setting('memory_limit') AS pool",
              ["workers", "pool"], [["2", "61.0 MiB"]])
    spill = FOLDER / "pondpilot.db.tmp"
    first_rows = []
    for n in range(21, 31):
        sql = f"SELECT i, 'pp-{n}-' || i AS label FROM range(1000000) t(i)"
        capture.measure("run", sql=sql, key="ctrl+Return")
        app.edit(sql)
        start = time.monotonic_ns()
        keys("ctrl+Return")
        first_rows.append(app.latency(start, lambda frame: frame.query == n))
        saved = persisted(
            f"million rows {n}",
            lambda s: active(s)["sql"] == sql and active(s)["cache"]["total"] == 1_000_000,
        )
        assert active(saved)["cache"]["rows"][-1] == ["39", f"pp-{n}-39"]
    sample("first_visible_million", first_rows, 1000)
    preview, completed, allocated = [], [], []
    for n in range(1, 21):
        marker = f"pp-{n}-"
        sql = f"SELECT i, '{marker}' || i AS label FROM range(5000000) t(i)"
        capture.measure("run", sql=sql, key="ctrl+Return")
        app.edit(sql)
        start = time.monotonic_ns()
        keys("ctrl+Return")
        preview.append(app.latency(start, lambda frame: frame.query == n))
        saved = persisted(
            f"complete result {n}",
            lambda s: active(s)["sql"] == sql and active(s)["cache"]["total"] == 5_000_000
            and active(s)["cache"]["rows"][:1] == [["0", marker + "0"]],
        )
        completed.append((time.monotonic_ns() - start) / 1e6)
        assert active(saved)["cache"]["rows"][-1] == ["39", marker + "39"]
        allocated.append(sum(path.stat().st_blocks for path in spill.iterdir()) / 2048)
        if n == 1:
            scroll(app)
    sample("first_visible_result", preview, 1000)
    sample("complete_and_saved", completed, 5000)
    capture.measure("memory", peak_mib=app.peak(), spill_mib=allocated)
    capture.frame("release.performance", "complete", total=active(saved)["cache"]["total"], label=marker)
    print(f"  spill_mib={json.dumps(allocated)}")
    print(f"  peak_mib={app.peak():.2f} min_spill_mib={min(allocated):.2f} max_spill_mib={max(allocated):.2f}")
    assert 0 < min(allocated) <= max(allocated) < 300
    assert app.peak() < 1024
    app.query("CREATE TABLE pending (n INTEGER); SELECT count(*) AS n FROM pending", ["n"], [["0"]])
    slow = ("INSERT INTO pending VALUES(1); "
            "SELECT sum(i + j) FROM range(10000000) t(i), range(500000) s(j)")
    cancelled = []
    for action in ["cancel"] * 10 + ["quit"]:
        capture.measure("interrupt", sql=slow, action=action)
        app.edit(slow)
        keys("ctrl+Return")
        app.find("Query running")
        if action == "cancel":
            start = time.monotonic_ns()
            app.click("Cancel")
            app.find("Query cancelled.")
            cancelled.append((time.monotonic_ns() - start) / 1e6)
        else:
            app.quit()
            assert not spill.exists() or not list(spill.iterdir())
            app = Measured("reopened")
            app.text(slow)
            # A restored script with an interrupted result first previews
            # its bound sample. Run is unavailable during that read.
            app.find("36 rows")
            await_run(app)
        app.query("SELECT count(*) AS n FROM pending", ["n"], [["0"]])
    sample("cancel_to_confirmation", cancelled, 1000)
    app.quit()
    assert not spill.exists() or not list(spill.iterdir())
    capture.measure("clean", committed_rows=0, residual_spill_files=0)
    print("  cancel, quit under load, rollback and spill cleanup passed")


def full_volume(volume):
    env = dict(os.environ, XDG_STATE_HOME=str(volume))
    state = volume / "pondpilot" / "workspace.json"
    app = App("constrained", env=env)
    app.click("Get started")
    app.click("New Query")
    app.text("")
    await_run(app)
    app.edit("CREATE TABLE kept AS SELECT 1729 AS n; SELECT n FROM kept")
    keys("ctrl+Return")
    app.find("1,729")
    until("saved disk fixture", lambda: state.exists() and
          active(json.loads(state.read_bytes()))["cache"]["rows"] == [["1729"]])
    app.find("Saved locally")
    before = state.read_bytes()
    # Even if a mount unexpectedly vanishes, cap the fill at the image size.
    assert volume.is_mount()
    filler = volume / "filler"
    try:
        with filler.open("xb", buffering=0) as stream:
            block = bytes(8192)
            for _ in range(4096):
                stream.write(block)
            os.fsync(stream.fileno())
    except OSError as exc:
        if exc.errno != errno.ENOSPC:
            raise
    else:
        raise AssertionError("The bounded filesystem never returned ENOSPC")
    # fuse2fs may still advertise up to one write's worth of available
    # blocks after rejecting the allocation. Require a larger real save.
    changed = "-- filler\n" * 3000 + "SELECT n + 1 AS after_retry FROM kept"
    space = os.statvfs(volume)
    assert volume.is_mount() and space.f_bavail * space.f_frsize < len(changed)
    app.edit(changed, save=True)
    app.find("Save failed")
    keys("ctrl+q")
    app.find("Your changes could not be saved")
    assert state.read_bytes() == before
    app.click("Cancel")
    app.text(changed)
    filler.unlink()
    app.focus()
    keys("ctrl+s")
    app.find("Saved locally")
    until("retried save", lambda: active(json.loads(state.read_bytes()))["sql"] == changed)
    app.quit()
    app = App("after-space", env=env)
    app.text(changed)
    await_run(app)
    app.edit(changed)
    keys("ctrl+Return")
    app.find("1,730")
    app.quit()
    assert active(json.loads(state.read_bytes()))["cache"]["rows"] == [["1730"]]

    # A second independent exhaustion path. The committed table fits, but a
    # larger result exceeds both the 64 MB pool and the 32 MiB volume.
    app = Measured("recover-spill", limited=True, state=volume)
    app.text(changed)
    await_run(app)
    app.edit("INSERT INTO kept VALUES(-1); SELECT i, md5(i::VARCHAR) AS text FROM range(5000000) t(i)")
    keys("ctrl+Return")
    app.find(lambda label: label.startswith("Line 1, statement 2\n") and
             "pondpilot.db.tmp/" in label and "No space left on device" in label)
    app.edit("SELECT sum(n) AS kept FROM kept")
    keys("ctrl+Return")
    app.find("1,729")
    app.quit()
    assert active(json.loads(state.read_bytes()))["cache"]["rows"] == [["1729"]]
    spill = state.parent / "pondpilot.db.tmp"
    assert not spill.exists() or not list(spill.iterdir())


def disk_full():
    volume = Path.cwd() / "full"
    volume.mkdir(mode=0o700)
    image = Path("state.img")
    with image.open("xb") as stream:
        stream.truncate(32 * 1024 * 1024)
    run("mkfs.ext4", "-q", "-m", "0", "-O", "^has_journal", "-E",
        f"root_owner={os.getuid()}:{os.getgid()}", image)
    with Path("fuse.log").open("wb") as log:
        fs = subprocess.Popen(["fuse2fs", "-f", "-s", image, volume], stdout=log, stderr=log)
    try:
        until("private ext4 image mounted", volume.is_mount, 5)
        full_volume(volume)
    finally:
        kill_apps()
        if volume.is_mount():
            run("fusermount3", "-u", volume)
        if fs.poll() is None and not volume.is_mount():
            fs.terminate()
        fs.wait(timeout=5)
        assert not volume.is_mount()
    print("  real ENOSPC during save and spill, preservation, close guard, retry and rollback passed")


def main():
    assert __debug__ and Path(os.environ["XDG_STATE_HOME"]) == FOLDER.parent
    assert os.environ["AT_SPI_BUS_ADDRESS"] == f"unix:path={Path.cwd()}/a11y.sock"
    assert not FOLDER.exists()
    Atspi.init()
    Atspi.set_timeout(1000, 1500)
    try:
        typing(launch())
        sustained()
        disk_full()
        capture.measure("enospc", volume_mib=32, retried=True, rolled_back=True)
    except Exception:
        print("Load at failure", os.getloadavg())
        diagnostics()
        raise
    finally:
        kill_apps()
        Atspi.exit()


if __name__ == "__main__":
    main()
