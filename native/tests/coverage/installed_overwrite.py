"""Evidence for interrupted replacement and separate installed crash recovery runs."""

import gzip
from hashlib import sha256
import json
from pathlib import Path
import time

from installed_evidence import MODE, REQUEST, installed_process, mapped_driver, screenshot
from workspace import OWNER, locked


class Overwrite:
    def __init__(self, output, journal, originals, crash):
        self.log = None
        self.owners = set()
        if not REQUEST.exists():
            return
        self.header = json.loads(REQUEST.read_bytes())[MODE]["crash" if crash else "interruption"]
        case = "release.crash" if crash else "export.overwrite"
        assert self.header["id"] == case
        self.log = Path("evidence") / case / "input.log"
        self.log.parent.mkdir(parents=True)
        self.log.write_text(json.dumps(self.header) + "\n", encoding="utf-8")
        self.output = output
        self.journal = journal
        self.originals = list(originals)

    def emit(self, event, **details):
        if self.log:
            with self.log.open("a", encoding="utf-8") as stream:
                print(json.dumps(dict(ns=time.monotonic_ns(), event=event, **details)), file=stream)

    def launch(self, app, *inputs):
        assert locked()
        owner = sha256(OWNER.read_bytes()).hexdigest()
        assert owner not in self.owners
        self.current = owner
        self.owners.add(owner)
        if self.log:
            actual = installed_process(app.process, self.header, inputs)
            self.emit("launch", **actual, driver=mapped_driver(app.process), label=app.label, owner=owner, lock=locked(),
                      originals={p.name: sha256(p.read_bytes()).hexdigest() for p in self.originals})

    def snapshot(self, event, *, frame=None, versions=None, **details):
        if not self.log:
            return
        if frame:
            details["frame"] = dict(name=frame, sha256=screenshot(self.log.parent / frame))
        if versions is not None:
            details["history"] = sha256(json.dumps(versions, sort_keys=True).encode()).hexdigest()
        self.emit(event, bytes=self.output.stat().st_size, sha256=sha256(self.output.read_bytes()).hexdigest(),
                  journal=self.journal.exists(), stages=[p.name for p in self.output.parent.glob(".pondpilot-export-*")],
                  **details)

    def closed(self, app):
        assert not locked()
        marker = sha256(OWNER.read_bytes()).hexdigest() if OWNER.exists() else None
        assert marker == (self.current if app.process.returncode else None)
        if self.log:
            self.emit("exit", pid=app.process.pid, code=app.process.returncode, lock=locked(), marker=marker,
                      originals={p.name: sha256(p.read_bytes()).hexdigest() for p in self.originals})

    def parsed(self, contents, records):
        if self.log:
            # Retain the complete multi-million-row CSV in a bounded attachment.
            compressed = gzip.compress(contents, compresslevel=1, mtime=0)
            (self.log.parent / "previous.csv.gz").write_bytes(compressed)
            self.emit("reader", reader="csv", records=records, bytes=len(contents),
                      sha256=sha256(contents).hexdigest(), compressed=sha256(compressed).hexdigest())
