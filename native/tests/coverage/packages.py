"""Read portable release archives and their embedded sources without extracting or running code."""

import hashlib
import io
import json
from pathlib import Path, PurePosixPath
import re
import stat
import sys
import tarfile
import zipfile

ROOT = Path(__file__).resolve().parents[3]
ARCHIVES = {
    "linux": "linux-x86_64.tar.gz",
    "macos": "macos-arm64.zip",
    "windows": "windows-x64.zip",
}
SAMPLE = "sample-data/regional_sales_metrics_2024.csv"
PLATFORM_ABIS = {"linux": "linux_amd64", "macos": "osx_arm64", "windows": "windows_amd64_mingw"}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def checksum(stream):
    return hashlib.file_digest(stream, "sha256").hexdigest()


def source_inputs(platform, root):
    """These roots mirror packaging/build.sh, macos/package.py and windows/build.sh."""
    names = [
        "LICENSE", "docs/sample-data/regional_sales_metrics_2024.csv",
        "public/assets/pwa-icons/512.png",
        *(f"tests/fixtures/readstat/sample.{ext}" for ext in ("dta", "sas7bdat", "sav", "zsav", "por", "xpt")),
        *(f"native/{part}" for part in (
            "VERSION", "app", "duck-extensions.sha256", "package.lock", "packaging",
            "patches", "setup.sh", "workspace.blood",
        )),
    ]
    if platform == "windows":
        names.extend(["native/windows", "native/tests/duck_abi.c", "native/tests/remote.c", "native/tests/remote.py"])
        names.extend(path.relative_to(root) for path in (root / "native/tests").glob("windows*"))
    else:
        names.extend([
            "public/favicon.svg", "public/assets/pwa-icons/192.png", "native/cc.sh", "native/desktop",
            "native/justfile", "native/setup-duck.sh", "native/tests",
        ])
        if platform == "macos":
            names.append("native/macos")

    def walk(path):
        require(not path.is_symlink(), f"Source link at {path}")
        if path.is_dir():
            for child in path.iterdir():
                if platform in ("linux", "macos") and (child.name.startswith(".") or child.name == "__pycache__"):
                    continue
                if platform == "linux" and child.name.endswith(".pyc"):
                    continue
                yield from walk(child)
        else:
            require(path.is_file(), f"Missing package source {path}")
            yield path.relative_to(root).as_posix()

    return {item for name in names for item in walk(root / name)}


def members(archive):
    """Reject links, aliases and duplicate names before consulting manifests."""
    seen = set()
    for item in archive if isinstance(archive, tarfile.TarFile) else archive.infolist():
        if isinstance(item, tarfile.TarInfo):
            name = item.name
            directory = item.isdir()
            require(item.isreg() or directory, f"Unexpected tar member {name}")
            open_member = archive.extractfile
        else:
            name = item.filename.rstrip("/")
            directory = item.is_dir()
            mode = stat.S_IFMT(item.external_attr >> 16)
            require(mode in (0, stat.S_IFREG, stat.S_IFDIR), f"Unexpected ZIP member {name}")
            open_member = archive.open
        path = PurePosixPath(name)
        require(name and not path.is_absolute() and ".." not in path.parts and "\\" not in name
                and name == path.as_posix() and name not in seen, f"Duplicate or unsafe member {name}")
        seen.add(name)
        if not directory:
            with open_member(item) as stream:
                yield name, stream


def verify_sources(data, expected, root):
    remaining = set(expected)
    with tarfile.open(fileobj=io.BytesIO(data), mode="r|gz") as snapshot:
        for name, stream in members(snapshot):
            require(name in remaining, f"Unexpected package source {name}")
            remaining.remove(name)
            with (root / name).open("rb") as local:
                require(checksum(stream) == checksum(local), f"Stale package source {name}")
    require(not remaining, f"Missing package source {sorted(remaining)[:3]}")


def check_binary(platform, header):
    if platform == "linux":
        valid = len(header) >= 64 and header[:6] == b"\x7fELF\x02\x01" and header[18:20] == b"\x3e\x00"
    elif platform == "macos":
        valid = len(header) >= 32 and header[:8] == b"\xcf\xfa\xed\xfe\x0c\x00\x00\x01"
    else:
        offset = int.from_bytes(header[60:64], "little")
        valid = header[:2] == b"MZ" and header[offset:offset + 6] == b"PE\x00\x00\x64\x86"
    require(valid, f"Wrong executable architecture for {platform}")


def verify_payload(platform, root, files, docs):
    """Check the shipping contract independently of the archive's own checksum list."""
    mac = platform == "macos"
    resources = "Contents/Resources/" if mac else "share/pondpilot/"
    licenses = resources + "licenses/" if mac else "share/licenses/pondpilot/"
    required = {
        docs + "COMPONENTS.tsv", docs + f"{platform.upper()}-ABI.tsv", resources + SAMPLE,
        licenses + "PondPilot-LICENSE", licenses + "Blood/LICENSE", licenses + "ReadStat-LICENSE",
        licenses + "Excel-LICENSE", licenses + "minizip-ng-LICENSE",
    }
    if platform == "linux":
        required.update([
            "README.md", "install.sh", "lib/libduckdb.so", "lib/libwgpu_native.so",
            "share/applications/pondpilot.desktop", "share/mime/packages/io.pondpilot.PondPilot.xml",
            "share/icons/hicolor/scalable/apps/io.pondpilot.PondPilot.svg", resources + "fonts/NotoEmoji.ttf",
        ])
    elif mac:
        required.update([
            "Contents/Info.plist", "Contents/Frameworks/libduckdb.dylib", "Contents/MacOS/resvg",
            resources + "PondPilot.icns", resources + "fonts/NotoEmoji.ttf",
        ])
    else:
        required.update(["README.md", "bin/resvg.exe"])
    require(required <= files.keys(), f"Missing {platform} resources {sorted(required - files.keys())}")
    for name, original in ((resources + SAMPLE, "docs/" + SAMPLE), (licenses + "PondPilot-LICENSE", "LICENSE")):
        with (root / original).open("rb") as local:
            require(files[name] == checksum(local), f"Stale bundled resource {name}")

    # Windows builds avro and iceberg into the executable. The other targets
    # load them from the vetted DuckDB directory. MotherDuck is separate. The
    # Mac app has only the library part of each file, see macos/build.sh.
    abi = PLATFORM_ABIS[platform]
    directory = "bin/extensions/v2.0.1/"
    pins = (root / "native/duck-extensions.sha256").read_text().splitlines()
    lookup = {name: digest for digest, name in (line.split() for line in pins)}
    modules = {line.split()[0] for line in (root / "native/packaging/extensions.lock").read_text().splitlines()}
    if platform == "windows":
        modules -= {"avro", "iceberg"}
    require(modules, "Missing DuckDB extension inventory")
    expected = {}
    for module in modules:
        name = f"{abi}/{module}.duckdb_extension"
        require(name in lookup, f"Missing extension pin {name}")
        expected[directory + name] = lookup[name]
    if mac:
        rows = [line.split() for line in (root / "native/macos/extensions.tsv").read_text().splitlines()]
        require({row[0] for row in rows} == modules, "Different macOS extension inventory")
        expected = {f"Contents/Frameworks/{name}.duckdb_extension": digest for name, _, digest in rows}
    observed = {name: digest for name, digest in files.items() if name.endswith(".duckdb_extension")}
    require(expected == observed, f"Missing, unexpected or unpinned {platform} DuckDB extension")


def read_bounded(stream, limit):
    data = stream.read(limit + 1)
    require(0 < len(data) <= limit, "Empty or oversized package metadata")
    return data


def inspect_package(path, platform, root=ROOT):
    version = (root / "native/VERSION").read_text().strip()
    mac = platform == "macos"
    windows = platform == "windows"
    docs = "Contents/Resources/docs/" if mac else "share/doc/pondpilot/"
    executable = "Contents/MacOS/pondpilot" if mac else "bin/pondpilot" + (".exe" if windows else "")
    source = docs + "native-source.tar.gz"
    version_file = "Contents/Resources/docs/VERSION" if mac else "VERSION"
    manifest = "Contents/Resources/SHA256SUMS" if mac else "SHA256SUMS"
    expected = source_inputs(platform, root)
    files = {}
    special = {}
    outer = set()
    prefix = "PondPilot/PondPilot.app/" if mac else None

    with (tarfile.open(path, "r|gz") if platform == "linux" else zipfile.ZipFile(path)) as archive:
        for name, stream in members(archive):
            if mac and name in ("PondPilot/README.md", "PondPilot/install.sh"):
                require(stream.read(1), f"Empty macOS package file {name}")
                outer.add(name)
                continue  # Both are outside the signed application manifest.
            if prefix is None:
                prefix = name.split("/", 1)[0] + "/"
            require(name.startswith(prefix), f"Unexpected package root {name}")
            member = name[len(prefix):]
            if member in (source, manifest, version_file):
                special[member] = read_bounded(stream, 32 << 20)
                if member != manifest:
                    files[member] = hashlib.sha256(special[member]).hexdigest()
            elif member == executable:
                header = stream.read(8192)
                check_binary(platform, header)
                digest = hashlib.sha256(header)
                while block := stream.read(1 << 20):
                    digest.update(block)
                files[member] = digest.hexdigest()
            else:
                files[member] = checksum(stream)
                require(files[member] != hashlib.sha256().hexdigest(), f"Empty package payload {member}")

    require(not mac or len(outer) == 2, "Missing macOS readme or installer")
    require(set(special) == {source, manifest, version_file} and executable in files,
            f"Missing executable, source, version or checksums in {platform} package")
    identity = f"{version}-native.{files[source][:12]}"
    require(special[version_file].decode().strip() == identity, f"Mismatched {platform} VERSION")
    if not mac:
        expected_prefix = f"pondpilot-{identity}-windows-x64/" if windows else f"pondpilot-{version}-linux-x86_64/"
        require(prefix == expected_prefix, f"Wrong {platform} archive root {prefix}")
    listed = {}
    for line in special[manifest].decode().splitlines():
        match = re.fullmatch(r"([a-f0-9]{64})  (.+)", line)
        require(match, f"Malformed {platform} SHA256SUMS line")
        digest, name = match.groups()
        name = name.removeprefix("./")
        require(name not in listed, f"Duplicate checksum for {name}")
        listed[name] = digest
    require(files == listed, f"Missing, unexpected or modified {platform} payload")
    verify_sources(special[source], expected, root)
    verify_payload(platform, root, files, docs)
    with path.open("rb") as archive:
        return dict(version=identity, sha256=checksum(archive), binary=files[executable], source=files[source])


def inspect_directory(directory):
    require(directory.is_dir() and not directory.is_symlink(), "Missing or linked packages directory")
    result = {}
    for path in sorted(directory.iterdir()):
        require(path.is_file() and not path.is_symlink(), f"Unexpected package path {path}")
        platform = next((key for key, name in ARCHIVES.items() if path.name == name), None)
        require(platform, f"Unexpected package filename {path.name}")
        result[platform] = inspect_package(path, platform)
    require(result, "No candidate package supplied")
    return result


if __name__ == "__main__":
    try:
        print(json.dumps(inspect_directory(Path(sys.argv[1]))))
    except (OSError, ValueError, tarfile.TarError, zipfile.BadZipFile) as error:
        sys.exit(f"Package verification failed. {error}")
