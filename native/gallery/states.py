"""Render every state of the catalog in one or both apps and compare them.

    gallery/states.py OUT [SURFACE ...] [--full] [--web] [--only-web] [--baseline OUT]

The native app draws the states of states.json. With --web the React app draws
the states that it shares. A baseline is the OUT directory of an earlier run,
such as one from before a change. The report shows what changed in each app,
what breaks a layout rule, and both apps side by side.
"""

import argparse
import concurrent.futures
import html
import json
import os
import subprocess
import sys
from pathlib import Path

from PIL import Image, ImageChops

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
# Advice of the layout checker that the gallery ignores as well.
ADVICE = {"pill_pad_asymmetry"}


def generate(out, surfaces, full):
    command = ["node", HERE / "states.mjs", *surfaces, *(["--full"] if full else [])]
    states = json.loads(subprocess.check_output(command, text=True))
    (out / "states.json").write_text(json.dumps(states))
    return states


def native(out):
    folder = out / "native"
    folder.mkdir()
    env = dict(os.environ, POND_STATES=str(out / "states.json"), POND_STATES_OUT=str(folder),
               POND_DUCKDB_EXTENSIONS=str(ROOT / ".blood/extensions"))
    with (out / "native.log").open("w") as log:
        code = subprocess.run(["blood", "test", "app/", "--timeout", "900", "-k", "PondPilot state matrix"],
                              cwd=ROOT, env=env, stdout=log, stderr=subprocess.STDOUT).returncode
    if code:
        sys.exit("The native states failed. See " + str(out / "native.log"))


def web(out):
    command = ["node", HERE / "web-states.mjs", out / "states.json", out / "web"]
    # The report still shows the others when a state cannot be captured.
    return subprocess.run(command, cwd=ROOT.parent).returncode == 0


def sliver(issue, state):
    """The table cuts its last column at the edge of the window."""
    right = state["width"] - 12
    return issue["rule"] in ("clip_slice", "outside_line") and right - 80 < issue["x"] < right < issue["x"] + issue["width"]


def difference(before, after, target):
    """Return the changed share of pixels and write a picture that marks them."""
    with Image.open(before) as a, Image.open(after) as b:
        a, b = a.convert("RGB"), b.convert("RGB")
        if a.size != b.size:
            return 1.0
        delta = ImageChops.difference(a, b).convert("L").point(lambda v: 255 if v > 8 else 0)
        box = delta.getbbox()
        if not box:
            return 0.0
        count = delta.histogram()[255]
        # Smoothed edges can differ by a few pixels between runs of a browser.
        if count < 16:
            return 0.0
        share = count / (a.width * a.height)
        mark = Image.composite(Image.new("RGB", b.size, (230, 0, 90)), Image.blend(b, Image.new("RGB", b.size, (255, 255, 255)), 0.55), delta)
        mark.save(target)
        return share


def inspect(state, out, baseline):
    name = state["name"]
    row = dict(name=name, surface=state["surface"], issues=[], apps={})
    for app in ("native", "web"):
        shot = out / app / (name + ".png")
        old = baseline / app / (name + ".png") if baseline else None
        if not shot.exists():
            if old and old.exists():
                row["apps"][app] = dict(status="missing")
            continue
        entry = dict(status="captured")
        if old:
            entry["status"] = "new"
            if old.exists():
                share = difference(old, shot, out / "diff" / (app + "_" + name + ".png"))
                entry.update(status="changed" if share else "same", share=share)
        row["apps"][app] = entry
        record = out / app / (name + ".json")
        if record.exists():
            for issue in json.loads(record.read_text()).get("findings", []):
                if issue["rule"] not in ADVICE and not sliver(issue, state):
                    row["issues"].append(dict(app=app, **{k: issue[k] for k in ("rule", "detail", "x", "y", "width", "height")}))
    return row


def report(out, rows, baseline):
    before = os.path.relpath(baseline, out) if baseline else None
    cards = []
    order = lambda r: (not r["issues"], not any(a["status"] != "same" for a in r["apps"].values()), r["name"])
    for row in sorted(rows, key=order):
        figures, tags = [], set()
        for app, entry in row["apps"].items():
            tags.add(entry["status"])
            files = []
            if entry["status"] == "changed":
                files.append((app + " before", f"{before}/{app}/{row['name']}.png"))
            if entry["status"] != "missing":
                files.append((app + (" after" if entry["status"] == "changed" else ""), f"{app}/{row['name']}.png"))
            if entry["status"] == "changed" and entry["share"] < 1:
                files.append((f"{app} difference {entry['share']:.2%}", f"diff/{app}_{row['name']}.png"))
            for label, path in files:
                figures.append(f'<figure><a href="{html.escape(path)}"><img loading="lazy" src="{html.escape(path)}"></a><figcaption>{html.escape(label)}</figcaption></figure>')
        if row["issues"]:
            tags.add("issue")
        if len(row["apps"]) == 2:
            tags.add("both")
        issues = "".join(f"<li>{html.escape(i['rule'])} at {i['x']:.0f}, {i['y']:.0f}. {html.escape(i['detail'])}</li>" for i in row["issues"][:8])
        title = html.escape(row["name"].split("_", 1)[1].replace("_", "  "))
        cards.append(f'<section data-tags="{" ".join(sorted(tags))}" data-surface="{row["surface"]}"><h2>{title}</h2><ul>{issues}</ul><div>{"".join(figures)}</div></section>')
    page = (HERE / "states.html").read_text().replace("<!-- cards -->", "\n".join(cards))
    (out / "index.html").write_text(page)


def main():
    args = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    args.add_argument("out", type=Path)
    args.add_argument("surfaces", nargs="*")
    args.add_argument("--full", action="store_true", help="every combination, not only every pair")
    args.add_argument("--web", action="store_true", help="also draw the shared states in the React app")
    args.add_argument("--only-web", action="store_true", help="leave out the native app")
    args.add_argument("--baseline", type=Path)
    a = args.parse_args()
    out = a.out.resolve()
    baseline = a.baseline.resolve() if a.baseline else None
    out.mkdir(parents=True, exist_ok=True)
    if any(out.iterdir()):
        sys.exit("Choose an empty directory.")
    if baseline and not (baseline / "states.json").exists():
        sys.exit("The baseline is not an earlier run.")
    (out / "diff").mkdir()
    states = generate(out, a.surfaces, a.full)
    if not a.only_web:
        native(out)
    complete = web(out) if a.web or a.only_web else True
    with concurrent.futures.ProcessPoolExecutor() as pool:
        rows = list(pool.map(inspect, states, [out] * len(states), [baseline] * len(states)))
    rows = [r for r in rows if r["apps"]]
    (out / "report.json").write_text(json.dumps(rows, indent=1))
    report(out, rows, baseline)
    broken = [r for r in rows if r["issues"]]
    counts = {}
    for r in rows:
        for app, entry in r["apps"].items():
            counts[app + " " + entry["status"]] = counts.get(app + " " + entry["status"], 0) + 1
    print(", ".join(f"{n} {k}" for k, n in sorted(counts.items())))
    print(f"{len(broken)} of {len(rows)} states break a rule")
    for r in broken[:12]:
        print("  " + r["name"] + "  " + ", ".join(sorted({i["rule"] for i in r["issues"]})))
    print(out / "index.html")
    return bool(broken) or not complete


if __name__ == "__main__":
    sys.exit(main())
