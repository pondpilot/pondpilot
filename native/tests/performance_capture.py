"""Record optional, independently reviewed GPU runs of the installed archive."""

import hashlib
import json
import os
from pathlib import Path
import time


class Capture:
    """A baseline and a qualification run must come from separate launches."""

    def __init__(self):
        self.cases = set()
        self.metrics = ""
        request = Path("../request.json")
        if not request.exists():
            return
        assert os.environ["POND_PERF_GPU"] and Path("../bin/pondpilot").is_symlink()
        display = os.environ["XDG_SESSION_TYPE"]
        headers = json.loads(request.read_bytes())[display]
        self.cases = set(headers)
        assert self.cases in (
            {"host.renderer", "host.no-renderer", "host.performance"},
            {"release.performance"},
        )
        self.metrics = "host.performance" if "host.performance" in headers else "release.performance"
        archive = Path("../archive.sha256").read_text().strip()
        with Path("../bin/pondpilot").open("rb") as binary:
            actual = hashlib.file_digest(binary, "sha256").hexdigest()
        cpu = next(
            line.split(":", 1)[1].strip()
            for line in Path("/proc/cpuinfo").read_text().splitlines()
            if line.startswith("model name")
        )
        for key, header in headers.items():
            assert header["platform"] == f"linux-{display}" and header["id"] == key
            assert header["installedSha256"] == actual and header["packageSha256"] == archive
            folder = Path("evidence", key)
            folder.mkdir(parents=True)
            (folder / "input.log").write_text(json.dumps(header) + "\n", encoding="utf-8")
            system = os.uname()
            self.event(
                key,
                "verified",
                binary=actual,
                archive=archive,
                cpu=cpu,
                os=system.sysname,
                kernel=system.release,
                arch=system.machine,
                affinity=sorted(os.sched_getaffinity(0)),
                gpu=os.environ["POND_PERF_GPU"],
                icd=Path(os.environ["VK_DRIVER_FILES"]).name,
                load=os.getloadavg(),
            )

    def event(self, case, event, **data):
        if case in self.cases:
            with Path("evidence", case, "input.log").open("a", encoding="utf-8") as log:
                print(json.dumps(dict(ns=time.monotonic_ns(), event=event, **data)), file=log)

    def measure(self, event, **data):
        self.event(self.metrics, event, **data)

    def frame(self, key, event, **data):
        if key in self.cases:
            from installed_evidence import screenshot

            dest = Path("evidence", key, "frame.png")
            assert not dest.exists()
            self.event(key, event, frame=screenshot(dest), **data)

    def launch_without_driver(self, env, document):
        """Launch through the installed desktop entry and wait for the real child."""
        import gi

        gi.require_version("GioUnix", "2.0")
        from gi.repository import Gio, GioUnix, GLib

        entry = Path("../install/data/applications/pondpilot.desktop").resolve()
        app = GioUnix.DesktopAppInfo.new_from_filename(str(entry))
        assert app
        ok, args = GLib.shell_parse_argv(app.get_commandline())
        assert ok and Path(args[0]).samefile("../bin/pondpilot") and args[1:] == ["%F"]
        context = Gio.AppLaunchContext()
        context.setenv("VK_DRIVER_FILES", env["VK_DRIVER_FILES"])
        pids = []
        with Path("missing-renderer.log").open("wb") as output:
            assert app.launch_uris_as_manager_with_fds(
                [document.as_uri()],
                context,
                GLib.SpawnFlags.DO_NOT_REAP_CHILD,
                None,
                None,
                lambda _app, pid, _data: pids.append(pid),
                None,
                -1,
                output.fileno(),
                output.fileno(),
            )
        (pid,) = pids
        self.event(
            "host.no-renderer", "desktop-launch", pid=pid, desktop=app.get_id(),
            document=document.name, icd="missing.json",
        )
        with os.fdopen(os.pidfd_open(pid), "rb", buffering=0) as handle:
            import select

            ready, _, _ = select.select([handle], [], [], 10)
            if not ready:
                os.kill(pid, 9)
            _, status = os.waitpid(pid, 0)
            assert ready and os.waitstatus_to_exitcode(status) == 2
