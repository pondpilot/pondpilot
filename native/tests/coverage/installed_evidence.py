"""Optional observations from installed.py's private Ledger workflow, across two launches."""

import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import time

from PIL import ImageGrab


REQUEST = Path("../request.json")
MODE = os.environ.get("XDG_SESSION_TYPE")
TRACE = None


def emit(event, **data):
    if TRACE is None:
        return
    # Never export the app logs, private profile, clipboard text or editor input.
    if event == "chart":
        png = data.pop("png")
        (TRACE.parent / "chart.png").write_bytes(png)
        data["sha256"] = hashlib.sha256(png).hexdigest()
    line = dict(ns=time.monotonic_ns(), event=event, **data)
    with TRACE.open("a", encoding="utf-8") as stream:
        print(json.dumps(line, ensure_ascii=False), file=stream)


def screenshot(frame):
    # The AT-SPI result grid can be present one frame ahead of the compositor.
    time.sleep(0.25)
    if MODE == "x11":
        ImageGrab.grab(xdisplay=os.environ["DISPLAY"]).convert("RGB").save(frame)
    else:
        subprocess.run(["grim", frame], check=True, timeout=5)
    return hashlib.sha256(frame.read_bytes()).hexdigest()


def capture_comparison(stage, **data):
    if TRACE is not None:
        emit(stage, frame=screenshot(TRACE.parent / (stage + ".png")), **data)


def capture(output):
    if TRACE is None:
        return
    digest = screenshot(TRACE.parent / "frame.png")
    exported = output.read_bytes()
    (TRACE.parent / output.name).write_bytes(exported)
    emit("exported", name=output.name, sha256=hashlib.sha256(exported).hexdigest(), frame=digest)


def installed_process(process, header, inputs):
    assert header["platform"] == "linux-" + MODE
    proc = Path("/proc") / str(process.pid)
    binary = proc / "exe"
    assert binary.samefile(Path.home() / ".local/bin/pondpilot")
    with binary.open("rb") as stream:
        actual = hashlib.file_digest(stream, "sha256").hexdigest()
    assert actual == header["installedSha256"], "Launched binary differs from candidate"
    cpu = next(line.split(":", 1)[1].strip() for line in Path("/proc/cpuinfo").read_text().splitlines()
               if line.startswith("model name"))
    system = os.uname()
    return dict(pid=process.pid, binary=actual, files=[p.name for p in inputs],
                os=f"{system.sysname} {system.release}", arch=system.machine, cpu=cpu, display=MODE)


def mapped_driver(process):
    # Verify the actual mapped driver while the process is still live.
    maps = Path(f"/proc/{process.pid}/maps").read_text()
    return next(Path(line.split()[-1]).name for line in maps.splitlines() if "libvulkan_lvp.so" in line)


def begin(process, label, inputs):
    global TRACE
    header = json.loads(REQUEST.read_bytes())[MODE][label]
    assert header["id"] == {"import": "release.workflow", "restart": "release.reopen"}[label]
    launch = installed_process(process, header, inputs)
    TRACE = Path("evidence") / header["id"] / "input.log"
    TRACE.parent.mkdir(parents=True)
    TRACE.write_text(json.dumps(header) + "\n", encoding="utf-8")
    emit("launch", **launch)


def observe(app_class, send_keys):
    if sys.argv[1:] or not REQUEST.exists():
        return app_class, send_keys

    from workspace import until

    class ObservedApp(app_class):
        def __init__(self, label, *inputs):
            super().__init__(label, *inputs)
            # Popen can return while /proc/<pid>/exe still points to Python.
            # Wait for this PID's accessible root before verifying the binary.
            until(f"{label} AT-SPI root", lambda: next(self.nodes(), None))
            begin(self.process, label, inputs)

        def find(self, *args, **kwargs):
            node = super().find(*args, **kwargs)
            self.last_target = node.get_name() or ""
            return node

        def click(self, name):
            super().click(name)
            emit("click", target=self.last_target.strip())

        def edit(self, text, field="SQL editor", save=False):
            super().edit(text, field, save)
            emit("edit", field=field, verb=text.partition(" ")[0], lines=len(text.splitlines()))

        def query(self, sql, headers, rows):
            result = super().query(sql, headers, rows)
            emit("query", tab=result["info"]["id"], headers=result["cache"]["headers"],
                 rows=result["cache"]["rows"])
            return result

        def quit(self):
            driver = mapped_driver(self.process)
            super().quit()
            emit("quit", driver=driver, exit=self.process.returncode)

    def logged_keys(*shortcuts):
        send_keys(*shortcuts)
        emit("keys", shortcuts=shortcuts)

    return ObservedApp, logged_keys
