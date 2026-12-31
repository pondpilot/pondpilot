"""Optional case-specific observations for the installed format qualification."""

from hashlib import sha256
import json
from pathlib import Path
import re
import time


def digest(path):
    return sha256(path.read_bytes()).hexdigest()


def append(log, event, **details):
    with log.open("a", encoding="utf-8") as stream:
        print(json.dumps(dict(ns=time.monotonic_ns(), event=event, **details), ensure_ascii=False), file=stream)


def state():
    from workspace import FOLDER, active, workspace

    tab = active(workspace())
    info = tab["info"]
    cache = tab["cache"]
    return dict(tab=info["id"], name=info["name"], kind=info["kind"], source=info["object"],
                sql=tab["sql"], headers=cache["headers"], types=cache["types"],
                rows=cache["total"], offset=cache["offset"], preview=cache["rows"][:2],
                journal=(FOLDER / "workspace.export").exists(),
                stages=[path.name for path in Path.cwd().rglob(".pondpilot-export-*")])


class Trace:
    def __init__(self, process, inputs):
        self.process = process
        self.inputs = inputs
        self.launch = None
        self.logs = set()
        self.log = None
        self.headers = {}
        if Path("../request.json").exists():
            from installed_evidence import MODE, REQUEST

            self.headers = json.loads(REQUEST.read_bytes())[MODE]
            assert self.headers

    def start(self, case):
        if not self.headers:
            return
        from installed_evidence import installed_process, mapped_driver

        self.stop()
        header = self.headers[case]
        assert case == header["id"] and re.fullmatch(r"[a-z0-9][a-z0-9.-]+", case)
        if self.launch is None:
            actual = installed_process(self.process, header, self.inputs)
            self.launch = dict(**actual, driver=mapped_driver(self.process),
                               inputs={p.name: digest(p) for p in self.inputs})
        assert header["installedSha256"] == self.launch["binary"]
        self.log = Path("evidence") / case / "input.log"
        if not self.log.exists():
            self.log.parent.mkdir(parents=True)
            self.log.write_text(json.dumps(header) + "\n", encoding="utf-8")
        if self.log not in self.logs:
            self.logs.add(self.log)
            self.event("launch", **self.launch)
        self.event("before", **state())

    def event(self, event, **data):
        if self.log:
            append(self.log, event, **data)

    def frame(self):
        if not self.log:
            return
        from installed_evidence import screenshot

        number = len(list(self.log.parent.glob("*.png")))
        frame = self.log.parent / (f"step-{number}.png" if number else "frame.png")
        self.event("frame", name=frame.name, sha256=screenshot(frame))

    def output(self, path):
        if self.log:
            saved = self.log.parent / path.name
            assert not saved.exists()
            saved.write_bytes(path.read_bytes())
            self.event("written", name=path.name, bytes=path.stat().st_size, sha256=digest(saved))

    def stop(self):
        if self.log:
            self.event("after", **state())
            self.log = None

    def quitting(self):
        self.stop()
        if self.logs:
            from installed_evidence import mapped_driver

            self.driver = mapped_driver(self.process)

    def closed(self):
        if not self.logs:
            return
        from workspace import FOLDER, STATE, locked

        inputs = {p.name: digest(p) for p in self.inputs}
        assert self.launch["inputs"] == inputs
        for log in self.logs:
            append(log, "quit", pid=self.process.pid, exit=self.process.returncode, lock=locked(), driver=self.driver,
                   inputs=inputs, workspace=digest(STATE), database=digest(FOLDER / "pondpilot.db"))


class Readers:
    """Bind the bytes read by the host to the separate files retained in each case."""

    def __init__(self):
        self.observations = {}

    def record(self, path, reader, rows, **details):
        canonical = json.dumps(rows, ensure_ascii=False, separators=(",", ":")).encode()
        self.observations[path] = dict(name=path.name, sha256=digest(path), reader=reader,
                                       records=len(rows), values=sha256(canonical).hexdigest(), **details)

    def finish(self, work, mode):
        if not (work / "request.json").exists():
            return
        requested = json.loads((work / "request.json").read_bytes())[mode]
        observed = set()
        for scenario in ("formats", "conversions"):
            root = work / f"{mode}-{scenario}"
            for folder in (root / "evidence").iterdir():
                assert folder.is_dir() and not folder.is_symlink()
                assert folder.name in requested and folder.name not in observed
                observed.add(folder.name)
                log = folder / "input.log"
                assert log.is_file() and not log.is_symlink() and log.stat().st_nlink == 1
                assert json.loads(log.read_text().splitlines()[0]) == requested[folder.name]
                for output in sorted(folder.glob("exported.*")):
                    assert output.is_file() and not output.is_symlink()
                    facts = self.observations[root / output.name]
                    assert facts["sha256"] == digest(output)
                    append(log, "reader", **facts)
        assert observed == set(requested), (mode, observed ^ set(requested))
