"""Capture a fresh Blood scene matrix on a real offscreen backend."""

import argparse
import hashlib
import json
import os
import subprocess
from pathlib import Path

from PIL import Image

TILE = (192, 48)
PHASES = ('Rest', 'Hover', 'Pointer down', 'Focus')

ROOT = Path(__file__).resolve().parents[1]


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def source_id():
    # The gallery always builds from the working tree, including untracked
    # sources. Never use just HEAD to decide whether captures are still valid.
    fingerprint = hashlib.sha256()
    for pattern in (
        "app/*",
        "desktop/*",
        "macos/*",
        "windows/*",
        "package.lock",
        "cc.sh",
        "setup*.sh",
        "packaging/fonts.sh",
        "../docs/sample-data/*.csv",
    ):
        for path in sorted(ROOT.glob(pattern)):
            if path.is_file() and path.suffix != '.md':
                fingerprint.update(f"{path.relative_to(ROOT)}\0{digest(path)}\n".encode())
    return fingerprint.hexdigest()


def hashes(folder):
    files = {}
    for path in sorted(folder.iterdir()):
        if path.is_symlink() or not path.is_file() or path.suffix not in (".json", ".png"):
            raise ValueError(f"Unexpected capture entry · {path.name}")
        if path.name != "capture.json":
            files[path.name] = digest(path)
    return files


def web_source_id():
    return subprocess.check_output(["node", "gallery/web-digest.mjs"], cwd=ROOT, text=True).strip()


def verify_capture(folder, *, current=True, web=False):
    metadata = json.loads((folder / "capture.json").read_text())
    if current and metadata["sources"] != (web_source_id() if web else source_id()):
        raise ValueError("Stale capture. Recapture the current application in a new directory.")
    actual = hashes(folder)
    if not actual or actual != metadata["files"]:
        diff = next(
            (
                k
                for k in sorted(actual.keys() | metadata["files"].keys())
                if actual.get(k) != metadata["files"].get(k)
            ),
            "",
        )
        raise ValueError(f"Capture is missing a file, has changed or mixes runs · {diff}")
    return set(actual)


def pack_inputs(path):
    """Encode each real offscreen strip once, after the Blood test has closed its host."""
    meta = json.loads(path.with_suffix(".json").read_text())
    width, height = TILE
    size = (len(PHASES) * width, len(meta["probes"]) * height)
    if not meta.get("tiles") or not size[1] or path.stat().st_size != size[0] * size[1] * 4:
        raise ValueError(f"Incomplete interaction readback · {path.name}")
    atlas = Image.frombytes("RGBA", size, path.read_bytes(), "raw", "BGRA")
    atlas.convert("RGB").save(path.with_suffix(".inputs.png"), compress_level=2)
    path.unlink()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument(
        "--inputs", action="store_true", help="Render and preserve the per-control interaction states"
    )
    args = parser.parse_args()
    out = args.output.resolve()
    out.mkdir(parents=True, exist_ok=True)
    if any(out.iterdir()):
        parser.error(f"{out} must be empty. Choose a fresh path to retain previous captures.")
    before = source_id()
    env = dict(os.environ, BLOOD_NO_VERDICT_CACHE="1", POND_GALLERY_OUT=str(out))
    env.pop("POND_GALLERY_SCENES", None)
    env["POND_GALLERY_MODE"] = "inputs" if args.inputs else ""
    subprocess.run(
        ["blood", "test", "app/", "--timeout", "900" if args.inputs else "120", "-k", "PondPilot state gallery"],
        env=env,
        cwd=ROOT,
        check=True,
    )
    if source_id() != before:
        raise SystemExit("Native source changed during capture. No usable manifest was written.")
    if args.inputs:
        for raw in sorted(out.glob("*.bgra")):
            pack_inputs(raw)
    manifest = {"sources": before, "inputs": args.inputs, "files": hashes(out)}
    (out / "capture.json").write_text(json.dumps(manifest, indent=2) + "\n")


if __name__ == "__main__":
    main()
