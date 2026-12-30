"""Run the shipping installer in private, disposable Linux prefixes."""

import hashlib
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile

EXTENSIONS = ("avro", "httpfs")
# Downloaded on first use, into the user's own data folder.
CONNECTORS = ("ducklake", "iceberg", "quack")
LINKED = ("json", "parquet", "excel", "readstat")
DUCK = "lib/libduckdb.so"
APP = "bin/pondpilot"
ABI = "share/doc/pondpilot/LINUX-ABI.tsv"
COMPONENTS = "share/doc/pondpilot/COMPONENTS.tsv"
DIAGNOSTIC = "Package contents changed. Extract a fresh copy."
ABSENT = "Extension not installed."


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def manifest(path):
    result = {}
    for line in path.read_text().splitlines():
        row = re.fullmatch(r"([0-9a-f]{64})  \./(.+)", line)
        assert row and not Path(row[2]).is_absolute() and ".." not in Path(row[2]).parts
        assert row[2] not in result
        result[row[2]] = row[1]
    return result


def installer(binary, action, success=True):
    result = subprocess.run([binary, action], text=True, capture_output=True, timeout=60)
    if success:
        assert result.returncode == 0, f"Private install {action} failed"
    return result


class CleanInstall:
    """Keep the original installation intact and change only the test launcher.

    Enter from a private installed desktop, with no running app. Move aside
    the previous state/pondpilot before each clean install. Quit all launches
    before hiding/restoring a dependency and before leaving the context.
    """

    def __init__(self, library, number):
        assert __debug__ and library in EXTENSIONS + CONNECTORS + LINKED and number in (1, 2)
        self.work = Path.cwd().parent
        self.archive = self.work / "archive"
        self.launcher = self.work / "bin/pondpilot"
        self.library = library
        file = f"v2.0.1/linux_amd64/{library}.duckdb_extension"
        self.connector = library in CONNECTORS
        self.dependency = (f"downloads/{file}" if self.connector else
                           f"bin/extensions/{file}" if library in EXTENSIONS else DUCK)
        self.record = dict(library=library, number=number, launches=[], missing=None)
        self.hidden = None
        self.processes = []
        self.original = {}
        self.redirected = False

    def __enter__(self):
        assert Path.home() == self.work / "Offline User's 100%"
        assert os.environ["XDG_RUNTIME_DIR"] == "/runtime"
        assert Path(os.environ["XDG_STATE_HOME"]) == Path.cwd() / "state"
        assert not (Path(os.environ["XDG_STATE_HOME"]) / "pondpilot").exists()
        assert len(Path("/proc/net/route").read_text().splitlines()) == 1
        assert self.launcher.is_symlink()
        self.previous = self.launcher.readlink()
        assert self.previous == Path.home() / ".local/bin/pondpilot"
        self.outer = self.previous.resolve(strict=True)
        sums = self.archive / "SHA256SUMS"
        self.files = manifest(sums)
        assert digest(self.outer) == self.files[APP]
        self.home = Path(tempfile.mkdtemp(prefix="clean-install-", dir=self.work))
        self.command = self.home / ".local/bin/pondpilot"
        self.manager = self.home / ".local/bin/pondpilot-manage"
        data = self.home / ".local/share"
        assert not self.command.exists() and not data.exists()
        try:
            for key, path in {"HOME": self.home, "XDG_DATA_HOME": data,
                              "XDG_CONFIG_HOME": self.home / ".config", "XDG_CACHE_HOME": self.home / ".cache"}.items():
                self.original[key] = os.environ.get(key)
                os.environ[key] = str(path)
            result = installer(self.archive / "install.sh", "--install")
            self.binary = self.command.resolve(strict=True)
            self.root = self.binary.parent.parent
            manifest_id = digest(sums)
            assert self.root == data / "pondpilot-desktop" / ("release-" + manifest_id)
            assert not self.binary.samefile(self.outer)
            assert not self.binary.samefile(self.archive / APP)
            assert digest(self.root / "SHA256SUMS") == manifest_id
            assert digest(self.binary) == self.files[APP]
            self.downloads = data / "pondpilot/extensions"
            # Reading Iceberg data exercises the bundled Avro reader too. Linked
            # readers need no download, and their suite doesn't provide any.
            if self.library not in LINKED:
                shutil.copytree(self.work / "connectors", self.downloads)
            if self.connector:
                self.files[self.dependency] = digest(self.path())
            assert digest(self.path()) == self.files[self.dependency]
            assert digest(self.root / ABI) == self.files[ABI]
            assert digest(self.root / COMPONENTS) == self.files[COMPONENTS]
            assert not (self.home / ".duckdb").exists()
            # The outer archive is immutable throughout. Keep its manifest
            # and the actual installed component and ABI tables for replay.
            self.record.update(
                instance=hashlib.sha256(os.fsencode(self.home)).hexdigest(), method="archive/install.sh --install",
                install=result.returncode, manifest=manifest_id, sums=sums.read_text(),
                version=(self.root / "VERSION").read_text(), components=(self.root / COMPONENTS).read_text(),
                abi=(self.root / ABI).read_text(), dependency=self.dependency,
            )
            self.redirect(self.command)
            self.redirected = True
            assert self.launcher.samefile(self.binary)
            return self
        except BaseException:
            self.reset()
            raise

    def path(self):
        if self.connector:
            return self.downloads / self.dependency.removeprefix("downloads/")
        return self.root / self.dependency

    def redirect(self, target):
        link = self.home / "launcher"
        link.symlink_to(target)
        link.replace(self.launcher)

    def observe(self, process):
        """Bind evidence to the mapped private files after DB initialization."""
        assert process.poll() is None and process not in self.processes
        mapped = self.mapped(process)
        assert (self.dependency in mapped) == (self.hidden is None and not self.connector)
        self.processes.append(process)
        self.record["launches"].append(dict(pid=process.pid, mapped=mapped, missing=self.hidden is not None))
        return process.pid

    def finish(self, process):
        """A connector is mapped once it has been used. Look again before quitting."""
        launch = self.record["launches"][-1]
        assert launch["pid"] == process.pid
        launch["mapped"] = self.mapped(process)
        assert self.hidden is None or self.dependency not in launch["mapped"]

    def mapped(self, process):
        proc = Path("/proc") / str(process.pid)
        executable = proc / "exe"
        assert executable.samefile(self.binary)
        mapped = {APP: digest(executable)}
        for line in (proc / "maps").read_text().splitlines():
            fields = line.split(maxsplit=5)
            if len(fields) < 6:
                continue
            path = Path(fields[5])
            if path.name not in ("libduckdb.so", "libwgpu_native.so") and not path.name.endswith(".duckdb_extension"):
                continue
            if path.is_relative_to(self.downloads):
                relative = "downloads/" + str(path.relative_to(self.downloads))
            else:
                relative = str(path.relative_to(self.root))
            assert path.stat().st_ino == int(fields[4])
            if relative not in mapped:
                mapped[relative] = digest(path)
        for file, value in mapped.items():
            if file.startswith("downloads/") and file != self.dependency:
                assert value == digest(self.work / "connectors" / file.removeprefix("downloads/"))
            else:
                assert self.files.get(file) == value
        mapped = {file: value for file, value in mapped.items() if file in self.files}
        assert DUCK in mapped and "lib/libwgpu_native.so" in mapped
        return mapped

    def stopped(self):
        assert all(p.poll() is not None for p in self.processes), "Quit before changing installed libraries"

    def hide(self):
        self.stopped()
        assert self.hidden is None and self.record["missing"] is None
        target = self.path()
        assert not target.is_symlink() and target.resolve().is_relative_to(self.home)
        assert digest(target) == self.files[self.dependency]
        assert self.connector or not target.samefile(self.archive / self.dependency)
        self.hidden = target.rename(self.home / "held-library")
        assert not target.exists()
        if self.connector:
            self.record["missing"] = dict(code=1, diagnostic=ABSENT, file=self.dependency)
            return ABSENT
        result = installer(self.root / "install.sh", "--check", success=False)
        assert result.returncode != 0 and DIAGNOSTIC in result.stderr and self.dependency in result.stderr
        self.record["missing"] = dict(code=result.returncode, diagnostic=DIAGNOSTIC, file=self.dependency)
        return DIAGNOSTIC

    def restore(self):
        self.stopped()
        assert self.hidden is not None
        target = self.path()
        assert not target.exists()
        self.hidden.rename(target)
        self.hidden = None
        value = digest(target)
        assert value == self.files[self.dependency]
        check = installer(self.root / "install.sh", "--check")
        self.record["missing"].update(restored=value, check=check.returncode)

    def reset(self):
        try:
            if self.redirected:
                self.redirect(self.previous)
                self.redirected = False
        finally:
            for key, value in self.original.items():
                if value is None:
                    os.environ.pop(key, None)
                else:
                    os.environ[key] = value

    def __exit__(self, kind, exception, traceback):
        try:
            if kind is not None:
                for process in self.processes:
                    if process.poll() is None:
                        process.kill()
                        process.wait(timeout=10)
            self.stopped()
            if self.hidden is not None:
                self.restore()
            assert digest(self.root / "SHA256SUMS") == self.record["manifest"]
            result = installer(self.manager, "--uninstall")
            assert not self.command.is_symlink() and not self.manager.is_symlink() and not self.root.exists()
            assert not any(p.is_file() for p in (self.home / ".duckdb").rglob("*"))
            self.record.update(uninstall=result.returncode, removed=True)
        finally:
            self.reset()
        assert self.launcher.samefile(self.outer) and digest(self.outer) == self.files[APP]
        assert digest(self.archive / "SHA256SUMS") == self.record["manifest"]
        if not self.connector:
            assert digest(self.archive / self.dependency) == self.files[self.dependency]
            assert digest(self.outer.parent.parent / self.dependency) == self.files[self.dependency]

