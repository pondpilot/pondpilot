"""Freeze the editable source, describe the app to Finder and archive only regular files."""

import gzip
import hashlib
import json
from pathlib import Path
import plistlib
import re
import shutil
import sys
import tarfile
import zipfile


ROOT = Path(__file__).resolve().parents[2]
IDENTIFIER = "io.pondpilot.PondPilot"
VERSION = json.loads((ROOT / "package.json").read_text())["version"]
SAMPLE = "regional_sales_metrics_2024.csv"
INPUTS = (
    "LICENSE", "package.json", f"docs/sample-data/{SAMPLE}", "public/favicon.svg",
    "public/assets/pwa-icons/192.png", "public/assets/pwa-icons/512.png",
    *(f"tests/fixtures/readstat/sample.{ext}" for ext in ("dta", "sas7bdat", "sav", "zsav", "por", "xpt")),
    *(f"native/{name}" for name in (
        "app", "cc.sh", "desktop", "duck-extensions.sha256", "justfile", "macos",
        "package.lock", "packaging", "patches", "setup.sh", "setup-duck.sh", "tests", "workspace.blood",
    )),
)

# Imported data and scripts are read-only. Advertise an alternate viewer,
# including custom extensions with no system UTI, without claiming defaults.
DOCUMENTS = (
    ("CSV", "public.comma-separated-values-text", ("csv",)),
    ("TSV", "public.tab-separated-values-text", ("tsv",)),
    ("JSON", "public.json", ("json",)),
    ("Excel workbook", "org.openxmlformats.spreadsheetml.sheet", ("xlsx",)),
    ("Query archive", "public.zip-archive", ("zip",)),
    ("SQL script", "io.pondpilot.sql", ("sql",)),
    ("DuckDB database", "io.pondpilot.duckdb", ("duckdb", "db")),
    ("Apache Parquet", "io.pondpilot.parquet", ("parquet",)),
    ("Stata", "io.pondpilot.dta", ("dta",)),
    ("SAS dataset", "io.pondpilot.sas7bdat", ("sas7bdat",)),
    ("SAS transport", "io.pondpilot.xpt", ("xpt",)),
    ("SPSS", "io.pondpilot.sav", ("sav", "zsav")),
    ("SPSS portable", "io.pondpilot.por", ("por",)),
)


def files(root, paths):
    for name in sorted(paths):
        path = root / name
        if path.is_symlink():
            raise ValueError(f"Unexpected link at {path}")
        if path.is_dir():
            yield from files(root, [child.relative_to(root) for child in path.iterdir()
                                    if not child.name.startswith(".") and child.name != "__pycache__"])
        elif path.is_file():
            yield path
        else:
            raise ValueError(f"Missing or non-regular input at {path}")


def digest(path):
    result = hashlib.sha256()
    with path.open("rb") as source:
        for block in iter(lambda: source.read(1024 * 1024), b""):
            result.update(block)
    return result.hexdigest()


def snapshot(destination):
    with destination.open("wb") as raw, gzip.GzipFile(filename="", fileobj=raw, mode="wb", mtime=0) as packed:
        with tarfile.open(fileobj=packed, mode="w|") as archive:
            for path in files(ROOT, INPUTS):
                entry = tarfile.TarInfo(path.relative_to(ROOT).as_posix())
                entry.mode = 0o755 if path.stat().st_mode & 0o111 else 0o644
                entry.size = path.stat().st_size
                with path.open("rb") as data:
                    archive.addfile(entry, data)


def describe(contents):
    if not re.fullmatch(r"\d+\.\d+\.\d+", VERSION):
        raise ValueError(f"Expected a numeric three-component bundle version, got {VERSION}")
    info = dict(
        CFBundleInfoDictionaryVersion="6.0", CFBundlePackageType="APPL",
        CFBundleIdentifier=IDENTIFIER, CFBundleName="PondPilot", CFBundleDisplayName="PondPilot",
        CFBundleExecutable="pondpilot", CFBundleIconFile="PondPilot.icns",
        CFBundleShortVersionString=VERSION, CFBundleVersion=VERSION,
        NSPrincipalClass="NSApplication", NSHighResolutionCapable=True,
        ATSApplicationFontsPath="fonts/",
        LSMinimumSystemVersion="15.0", LSArchitecturePriority=["arm64"],
        LSApplicationCategoryType="public.app-category.developer-tools",
        NSLocalNetworkUsageDescription="Connect to data sources you select on your local network.",
        CFBundleDocumentTypes=[], UTImportedTypeDeclarations=[],
    )
    for name, uti, extensions in DOCUMENTS:
        info["CFBundleDocumentTypes"].append(dict(
            CFBundleTypeName=name, CFBundleTypeRole="Viewer", LSHandlerRank="Alternate",
            CFBundleTypeExtensions=extensions, LSItemContentTypes=[uti],
        ))
        if uti.startswith("io.pondpilot."):
            info["UTImportedTypeDeclarations"].append(dict(
                UTTypeIdentifier=uti, UTTypeDescription=name,
                UTTypeConformsTo=["public.plain-text" if uti.endswith(".sql") else "public.data"],
                UTTypeTagSpecification={"public.filename-extension": extensions},
            ))
    (contents / "Info.plist").write_bytes(plistlib.dumps(info))
    docs = contents / "Resources" / "docs"
    source = digest(docs / "native-source.tar.gz")
    (docs / "VERSION").write_text(f"{VERSION}-native.{source[:12]}\n")
    print(VERSION)


def archive(directory, destination):
    app = directory / "PondPilot.app"
    manifest = app / "Contents" / "Resources" / "SHA256SUMS"
    with manifest.open("w") as listing:
        for path in files(app, ["Contents"]):
            if path != manifest:
                listing.write(f"{digest(path)}  {path.relative_to(app).as_posix()}\n")
    with zipfile.ZipFile(destination, "w", compression=zipfile.ZIP_DEFLATED) as bundle:
        for path in files(directory, ["PondPilot.app", "README.md", "install.sh"]):
            entry = zipfile.ZipInfo("PondPilot/" + path.relative_to(directory).as_posix())
            entry.compress_type = zipfile.ZIP_DEFLATED
            entry.external_attr = (0o100755 if path.stat().st_mode & 0o111 else 0o100644) << 16
            with path.open("rb") as data, bundle.open(entry, "w") as out:
                shutil.copyfileobj(data, out)


if __name__ == "__main__":
    {"snapshot": snapshot, "describe": describe, "archive": archive}[sys.argv[1]](
        *(Path(arg) for arg in sys.argv[2:])
    )
