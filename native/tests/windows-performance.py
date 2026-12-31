"""Measure the Windows test executable in the isolated Wine session."""

import json
import math
import os
from pathlib import Path
from statistics import median
import struct
import subprocess
import time
from typing import NamedTuple


work = Path(os.environ["WORK"])
state = Path(os.environ["WINEPREFIX"]) / "drive_c/users" / os.environ["USER"] / "AppData/Local/pondpilot"
spill = state / "pondpilot.db.tmp"
session = state / "workspace.json"
executable = work / "checks/performance.exe"
record = struct.Struct("<Q6I")


class Frame(NamedTuple):
    ns: int
    line: int
    column: int
    query: int
    bottom: int
    running: int
    cancelled: int


def sample(label, values, budget):
    p95 = sorted(values)[math.ceil(len(values) * 0.95) - 1]
    print(f"  {label} n={len(values)} median_ms={median(values):.2f} p95_ms={p95:.2f} "
          f"max_ms={max(values):.2f} budget_p95_ms={budget}", flush=True)
    assert min(values) > 0 and p95 <= budget, label


def xdo(*args):
    return subprocess.check_output(["xdotool", *args], text=True, timeout=5).strip()


def key(name):
    start = time.time_ns()
    xdo("key", "--clearmodifiers", "--delay", "0", name)
    return start


class App:
    def __init__(self, label, sql=None):
        folder = work / "performance" / label
        folder.mkdir(parents=True)
        self.trace = folder / "frames.bin"
        self.frames = []
        command = ["wine", str(executable)]
        if sql is not None:
            path = folder / f"{label}.sql"
            path.write_text(sql)
            command.append(subprocess.check_output(["winepath", "-w", path], text=True).strip())
        with (work / "performance.log").open("ab") as output:
            start = time.time_ns()
            self.process = subprocess.Popen(command, cwd=folder, stdout=output, stderr=output)
        self.launch = self.latency(start, lambda f: f.line > 0)
        self.window = xdo("search", "--onlyvisible", "--name", "^PondPilot$")
        xdo("windowactivate", "--sync", self.window)

    def read(self):
        assert self.process.poll() is None, f"Exit code {self.process.returncode}"
        if self.trace.exists():
            with self.trace.open("rb") as trace:
                trace.seek(record.size * len(self.frames))
                data = trace.read()
            self.frames.extend(Frame(*row) for row in record.iter_unpack(data[:len(data) // record.size * record.size]))

    def latency(self, start, condition):
        deadline = time.monotonic() + 15
        index = len(self.frames)
        while time.monotonic() < deadline:
            self.read()
            for frame in self.frames[index:]:
                if frame.ns > start and condition(frame):
                    return (frame.ns - start) / 1e6
            index = len(self.frames)
            time.sleep(0.003)
        raise AssertionError(f"No matching Windows frame. Last frames {self.frames[-3:]}")

    def saved(self, sql, total=None, first=None):
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            if session.exists():
                saved = json.loads(session.read_text())
                tab = saved["tabs"][saved["active"]]
                rows = tab["cache"]["rows"]
                if (tab["sql"] == sql and (total is None or tab["cache"]["total"] == total)
                        and (first is None or rows[:1] == [first])):
                    return rows
            time.sleep(0.025)
        raise AssertionError(f"No saved result for {sql[:80]}")

    def focus(self):
        xdo("mousemove", "--window", self.window, "470", "142", "click", "1")

    def run(self, sql):
        self.focus()
        key("ctrl+a")
        # Consecutive queries can have the same length. A frame showing the
        # previous selection at its final column must not start the timer
        # while the new keystrokes are still waiting in the input queue.
        self.latency(key("BackSpace"), lambda f: f.line == 1 and f.column == 1)
        start = time.time_ns()
        xdo("type", "--clearmodifiers", "--delay", "6", sql)
        self.latency(start, lambda f: f.line == 1 and f.column == len(sql) + 1)
        return key("ctrl+Return")

    def quit(self):
        key("ctrl+q")
        assert self.process.wait(timeout=20) == 0 and not (state / "workspace.owner").exists()
        assert not spill.exists() or not list(spill.iterdir())


def scroll(app):
    # Measure changed grid frames, excluding cursor blinks and idle redraws.
    xdo("mousemove", "--window", app.window, "550", "530")
    time.sleep(0.25)
    app.read()
    start = len(app.frames)
    events = 90
    next_event = time.monotonic()
    for n in range(events):
        button = "5" if n // 15 % 2 == 0 else "4"
        xdo("mousedown", button, "mouseup", button)
        next_event += 0.030
        time.sleep(max(0, next_event - time.monotonic()))
    time.sleep(0.4)
    app.read()
    frames = [f for prev, f in zip(app.frames[start - 1:], app.frames[start:])
              if f.query == 1 and f.bottom != prev.bottom]
    print(f"  scroll_events={events} changed_frames={len(frames)}")
    assert len(frames) >= events * 0.5 and max(f.bottom for f in frames) - min(f.bottom for f in frames) >= 30
    sample("scroll_changed_frame", [(b.ns - a.ns) / 1e6 for a, b in zip(frames, frames[1:])], 200)


def typing(app, lines):
    app.focus()
    app.latency(key("ctrl+End"), lambda f: f.line == lines and f.column == 4)
    values = []
    for col in range(5, 45):
        values.append(app.latency(key("a"), lambda f: f.line == lines and f.column == col))
    sample(f"typing_lines={lines}", values, 300)
    app.saved("-- editor fixture\n" * (lines - 1) + "-- " + "a" * len(values))


def measure():
    assert not state.exists()
    # Evict only disposable PE inputs. The host's libraries, graphics driver
    # and Wine prefix stay warm throughout this software-renderer test.
    for path in [executable, *(work / "checks/extensions").rglob("*.duckdb_extension")]:
        with path.open("rb") as source:
            os.fsync(source.fileno())
            os.posix_fadvise(source.fileno(), 0, 0, os.POSIX_FADV_DONTNEED)
    app = App("fresh", "-- ")
    sample("fresh_profile_first_editor_frame", [app.launch], 10000)
    typing(app, 1)
    app.quit()
    launches = []
    for i in range(3):
        app = App(f"restart-{i}")
        launches.append(app.launch)
        app.quit()
    sample("restored_editor_frame", launches, 5000)

    app = App("long", "-- editor fixture\n" * 3000 + "-- ")
    typing(app, 3001)
    config = "SELECT current_setting('threads'), current_setting('memory_limit')"
    app.run(config)
    assert app.saved(config, 1) == [["2", "61.0 MiB"]]
    preview, completed, allocated = [], [], []
    for n in range(1, 11):
        marker = f"pp-{n}-"
        sql = f"SELECT i, '{marker}' || i AS label FROM range(5000000) t(i)"
        start = app.run(sql)
        preview.append(app.latency(start, lambda f: f.query == n and f.bottom >= 1))
        # An autosave can pair the new SQL with the preceding cached grid.
        rows = app.saved(sql, 5_000_000, ["0", marker + "0"])
        completed.append((time.time_ns() - start) / 1e6)
        assert rows[0] == ["0", marker + "0"] and rows[-1] == ["39", marker + "39"]
        allocated.append(sum(path.stat().st_blocks for path in spill.iterdir()) / 2048)
        if n == 1:
            scroll(app)
    sample("first_visible_result", preview, 1500)
    sample("complete_and_saved", completed, 10000)
    status = Path(f"/proc/{app.process.pid}/status").read_text()
    peak = int(status.split("VmHWM:", 1)[1].split()[0]) / 1024
    print(f"  peak_mib={peak:.2f} min_spill_mib={min(allocated):.2f} max_spill_mib={max(allocated):.2f}")
    assert 0 < min(allocated) <= max(allocated) < 300 and peak < 2048

    create = "CREATE TABLE pending(n INTEGER); SELECT count(*) AS n FROM pending"
    app.run(create)
    assert app.saved(create, 1) == [["0"]]
    slow = "INSERT INTO pending VALUES(1); SELECT sum(i+j) FROM range(10000000) t(i), range(500000) s(j)"
    cancelled = []
    for chord in ("alt+q", "Escape", "alt+q", "Escape", "alt+q"):
        app.latency(app.run(slow), lambda f: f.running)
        time.sleep(0.25)
        cancelled.append(app.latency(key(chord), lambda f: f.cancelled and not f.running))
    sample("cancel_to_visible_rollback", cancelled, 1500)
    app.latency(app.run(slow), lambda f: f.running)
    time.sleep(0.25)
    app.quit()
    app = App("recovered")
    verify = "SELECT count(*) AS n FROM pending"
    app.run(verify)
    assert app.saved(verify, 1) == [["0"]]
    app.quit()
    print("  Cancel, quit under load, rollback and spill cleanup passed")


if __name__ == "__main__":
    measure()
