"""Synthetic archive-format fixtures. No executable is built or run."""

import hashlib
import io
from pathlib import Path
import tarfile
import tempfile
import unittest
import zipfile

from packages import ARCHIVES, PLATFORM_ABIS, SAMPLE, inspect_package, source_inputs


def tar(members):
    data = io.BytesIO()
    with tarfile.open(fileobj=data, mode="w:gz") as archive:
        for name, content in members.items():
            entry = tarfile.TarInfo(name)
            entry.size = len(content)
            archive.addfile(entry, io.BytesIO(content))
    return data.getvalue()


def digest(data):
    return hashlib.sha256(data).hexdigest()


def fixture(root):
    files = [
        "LICENSE", "docs/sample-data/regional_sales_metrics_2024.csv",
        "public/assets/pwa-icons/512.png", "public/assets/pwa-icons/192.png", "public/favicon.svg",
        *(f"tests/fixtures/readstat/sample.{ext}" for ext in ("dta", "sas7bdat", "sav", "zsav", "por", "xpt")),
        *(f"native/{name}" for name in (
            "app/main.blood", "duck-extensions.sha256", "package.lock", "packaging/build.sh",
            "patches/patch", "setup.sh", "workspace.blood", "windows/build.sh", "tests/duck_abi.c",
            "tests/windows.c", "tests/remote.c", "tests/remote.py", "cc.sh", "desktop/setup.sh",
            "justfile", "setup-duck.sh", "macos/build.sh",
        )),
    ]
    for name in files:
        path = root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"validator fixture")
    (root / "native/VERSION").write_text("0.0.0\n")
    (root / "native/packaging/extensions.lock").write_text("httpfs fixture\n")
    (root / "native/macos/extensions.tsv").write_text(f"httpfs\t9\t{digest(PLATFORM_ABIS['macos'].encode())}\n")
    (root / "native/duck-extensions.sha256").write_text("".join(
        f"{digest(abi.encode())}  {abi}/httpfs.duckdb_extension\n" for abi in PLATFORM_ABIS.values()
    ))


def build(root, platform, fault=None):
    source = {name: (root / name).read_bytes() for name in source_inputs(platform, root)}
    if fault == "missing":
        del source["native/app/main.blood"]
    if fault == "extra":
        source["native/app/unreviewed.blood"] = b"extra"
    if fault == "unsafe":
        source["../outside"] = b"unexpected"
    if fault == "stale":
        source["native/app/main.blood"] = b"older source"
    snapshot = tar(source)
    version = "0.0.0-native." + digest(snapshot)[:12]
    mac = platform == "macos"
    windows = platform == "windows"
    prefix = "PondPilot/PondPilot.app/" if mac else (
        f"pondpilot-{version}-windows-x64/" if windows else "pondpilot-0.0.0-linux-x86_64/")
    docs = "Contents/Resources/docs/" if mac else "share/doc/pondpilot/"
    executable = "Contents/MacOS/pondpilot" if mac else "bin/pondpilot" + (".exe" if windows else "")
    checksums = "Contents/Resources/SHA256SUMS" if mac else "SHA256SUMS"
    data = {
        "linux": b"\x7fELF\x02\x01" + bytes(12) + b"\x3e\x00" + bytes(44),
        "macos": b"\xcf\xfa\xed\xfe\x0c\x00\x00\x01" + bytes(24),
        "windows": b"MZ" + bytes(58) + bytes([64, 0, 0, 0]) + b"PE\x00\x00\x64\x86",
    }[platform]
    files = {
        docs + "native-source.tar.gz": snapshot,
        (docs if mac else "") + "VERSION": b"wrong" if fault == "version" else version.encode(),
        executable: b"invalid" if fault == "architecture" else data,
    }
    resources = "Contents/Resources/" if mac else "share/pondpilot/"
    licenses = resources + "licenses/" if mac else "share/licenses/pondpilot/"
    for name in ("PondPilot-LICENSE", "Blood/LICENSE", "ReadStat-LICENSE", "Excel-LICENSE", "minizip-ng-LICENSE"):
        files[licenses + name] = b"validator fixture"
    files[docs + "COMPONENTS.tsv"] = b"components"
    files[docs + f"{platform.upper()}-ABI.tsv"] = b"abi"
    if fault != "no-sample":
        files[resources + SAMPLE] = b"changed" if fault == "sample" else b"validator fixture"
    if mac:
        assets = [
            "Contents/Info.plist", "Contents/Frameworks/libduckdb.dylib", "Contents/MacOS/resvg",
            resources + "PondPilot.icns", resources + "fonts/NotoEmoji.ttf",
        ]
    elif windows:
        assets = ["README.md", "bin/resvg.exe"]
    else:
        assets = [
            "README.md", "install.sh", "lib/libduckdb.so", "lib/libwgpu_native.so",
            "share/applications/pondpilot.desktop", "share/mime/packages/io.pondpilot.PondPilot.xml",
            "share/icons/hicolor/scalable/apps/io.pondpilot.PondPilot.svg", resources + "fonts/NotoEmoji.ttf",
        ]
    files.update({name: b"fixture" for name in assets})
    abi = PLATFORM_ABIS[platform]
    path = "Contents/Frameworks/httpfs.duckdb_extension" if mac else f"bin/extensions/v2.0.1/{abi}/httpfs.duckdb_extension"
    files[path] = b"changed" if fault == "extension" else abi.encode()
    files[checksums] = "".join(f"{digest(raw)}  {name}\n" for name, raw in files.items()).encode()
    if fault == "payload":
        files[executable] += b"modified"
    if fault == "manifest":
        del files[checksums]
    package = {prefix + name: raw for name, raw in files.items()}
    if mac:
        package.update({"PondPilot/README.md": b"readme", "PondPilot/install.sh": b"installer"})
    path = root / ARCHIVES[platform]
    if platform == "linux":
        path.write_bytes(tar(package))
    else:
        with zipfile.ZipFile(path, "w") as archive:
            for name, raw in package.items():
                archive.writestr(name, raw)
    return path, version, digest(data)


class ArchiveChecks(unittest.TestCase):
    def test_snapshot_exclusions(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            fixture(root)
            for name in ("__pycache__/a.pyc", "a.pyc", ".hidden/data", ".local", "nested/real.py"):
                path = root / "native/tests" / name
                path.parent.mkdir(exist_ok=True)
                path.write_bytes(b"probe")
            linux = source_inputs("linux", root)
            mac = source_inputs("macos", root)
            for files in (linux, mac):
                self.assertIn("native/tests/nested/real.py", files)
                self.assertNotIn("native/tests/.local", files)
                self.assertNotIn("native/tests/.hidden/data", files)
                self.assertNotIn("native/tests/__pycache__/a.pyc", files)
            self.assertNotIn("native/tests/a.pyc", linux)
            windows = source_inputs("windows", root)
            self.assertIn("native/tests/remote.c", windows)
            self.assertIn("native/tests/remote.py", windows)
            self.assertNotIn("native/tests/nested/real.py", windows)

    def test_layouts(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            fixture(root)
            for platform in ARCHIVES:
                path, version, executable = build(root, platform)
                result = inspect_package(path, platform, root)
                self.assertEqual(result["version"], version)
                self.assertEqual(result["binary"], executable)
                self.assertEqual(result["sha256"], digest(path.read_bytes()))
                for fault, message in (
                    ("missing", "Missing package source"), ("extra", "Unexpected package source"),
                    ("unsafe", "unsafe member"), ("stale", "Stale package source"),
                    ("version", "VERSION"), ("architecture", "architecture"),
                    ("payload", "modified"), ("manifest", "Missing executable"),
                    ("extension", "unpinned"), ("sample", "Stale bundled resource"), ("no-sample", "resources"),
                ):
                    with self.subTest(platform=platform, fault=fault):
                        build(root, platform, fault)
                        with self.assertRaisesRegex(ValueError, message):
                            inspect_package(path, platform, root)


if __name__ == "__main__":
    unittest.main()
