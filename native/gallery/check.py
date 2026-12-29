"""Check native scenes against their contracts and, optionally, real React captures."""

import argparse
import itertools
import json
import math
import shutil
import subprocess
import sys
from pathlib import Path

from PIL import Image, ImageChops, ImageStat

from capture import PHASES, TILE, verify_capture
from contracts import HERE, SCENES, SIZES, THEMES, WEB, validate_contracts

BOX = ("x", "y", "width", "height")
# Blood treats any short rounded box as a pill, including our intentionally
# left-aligned menu rows and fixed-width column selectors. Preserve the advice
# for inspection. Any other lint finding fails, including new unknown rules.
ADVICE = {"pill_pad_asymmetry"}


def column_sliver(issue, nodes, width):
    """The grid cuts its last column at the edge when too little of it is visible."""
    # Leave out the scrollbar. Columns narrower than 80 pt have no controls.
    right = width - 12
    if issue["rule"] != "clip_slice" or not right - 80 < issue["x"] < right < issue["x"] + issue["width"]:
        return False
    # A dialog hides the grid behind it from the accessibility tree.
    return any(
        n["role"] == "dialog"
        or n["value"].startswith("Result grid.")
        and n["y"] <= issue["y"]
        and issue["y"] + issue["height"] <= n["y"] + n["height"]
        for n in nodes
    )


def require(test, detail):
    if not test:
        raise ValueError(detail)


def record(path, scene, width, theme):
    item = json.loads(path.read_text(encoding="utf-8"))
    require(
        (item["scene"], item["width"], item["height"], item["theme"]) == (scene, width, SIZES[width], theme),
        f"Wrong capture identity in {path.name}",
    )
    return item


def bounds(n):
    return tuple(n[k] for k in BOX)


def check_box(node, width, height):
    x, y, w, h = bounds(node)
    require(all(math.isfinite(i) for i in (x, y, w, h)), "Non-finite geometry")
    require(w > 0 and h > 0, "Empty bounds")
    require(
        x >= -1 and y >= -1 and x + w <= width + 1 and y + h <= height + 1,
        f"Outside {width} × {height} at {bounds(node)}",
    )


# Overlay controls and grid descendants have their own actions within a larger
# surface. Other required targets should never cover one another.
NESTED = {
    ("autocomplete", "editor", "suggestion"),
    ("grid-sort", "grid", "region"),
    ("grid-selection", "grid", "row"),
}


def check_overlap(scene, controls, errors):
    for (a, left), (b, right) in itertools.combinations(controls.items(), 2):
        if (scene, a, b) in NESTED or (scene, b, a) in NESTED:
            continue
        x, y, w, h = bounds(left)
        x2, y2, w2, h2 = bounds(right)
        if min(x + w, x2 + w2) - max(x, x2) > 1 and min(y + h, y2 + h2) - max(y, y2) > 1:
            errors.append(f"{a} and {b} overlap")


def check_explorer(item, controls, errors, *, native):
    scene = item["scene"]
    if scene == "explorer-rail" and {"expand", "create"} <= controls.keys():
        new, restore = controls["create"], controls["expand"]
        if (
            max(n["x"] + n["width"] for n in (new, restore)) > 60
            or restore["y"] - new["y"] < item["height"] / 2
        ):
            errors.append("Collapsed sidebar controls must remain at opposite ends of the rail")
    if {"data", "queries"} <= controls.keys():
        expected = WEB[scene]["evidence"]
        data, queries = controls["data"], controls["queries"]
        gap = queries["y"] - data["y"]
        if not expected["dataOpen"]:
            if not 32 <= gap <= 42:
                errors.append("Collapsed Data Explorer still reserves space")
        elif not expected["queriesOpen"]:
            if not item["height"] - 110 <= queries["y"] <= item["height"] - 30:
                errors.append("Data Explorer did not expand to the collapsed Queries heading")
        elif expected["resized"]:
            # Require both panels to have room for content. The native fixture
            # drags 40 pt downward from equal heights, independent of width.
            if gap < 164 or item["height"] - queries["y"] < 130:
                errors.append("Resize left an unusable panel")
            # The sidebar lies between the 54 pt header and its 36 pt footer.
            middle = (54 + item["height"] - 36) / 2
            if native and not 36 <= queries["y"] - middle <= 56:
                errors.append("Resize did not move the divider by 40 pt")
        if native:
            visible = {n["value"] for n in item["nodes"] if n["hit"]}
            for label, shown in (
                ("Refresh data explorer", expected["dataOpen"]),
                ("Filter queries", expected["queriesOpen"]),
                ("Resize Data Explorer and Queries with the up and down arrows", expected["resized"]),
            ):
                if (label in visible) != shown:
                    errors.append(f"Unexpected visibility of {label}")


def check_native(item, errors):
    nodes = {n["id"]: n for n in item["nodes"]}
    require(nodes and len(nodes) == len(item["nodes"]), "Missing or duplicate accessibility identities")
    hits = {k for k, n in nodes.items() if n["hit"] and not n["disabled"]}
    probes = {p["id"]: p for p in item["probes"]}
    require(
        hits and hits == set(probes) and len(hits) == len(item["probes"]),
        "Missing, duplicate or extraneous probes",
    )
    states = 1
    for key, probe in probes.items():
        n = nodes[key]
        name = n["label"] or n["value"] or key
        x, y, w, h = bounds(n)
        px, py = probe["x"], probe["y"]
        if not (
            x <= px <= x + w and y <= py <= y + h and 0 <= px < item["width"] and 0 <= py < item["height"]
        ):
            errors.append(f"{name} missed its hit target")
        if n["role"] in ("button", "switch", "textbox") and not (n["label"] or n["value"]):
            errors.append(f"Unnamed {n['role']} {key}")
        for phase in ("hover", "cancel", "focus"):
            if probe[phase] is not True:
                errors.append(f"Failed {phase} on {name}")
        # Raw pointer handlers consume Down themselves, e.g. the editor,
        # keyboard grid and reorderable tabs. Only count observed presses.
        for phase in ("hover", "press", "focus"):
            require(type(probe[phase]) is bool, "Invalid probe result")
            states += int(probe[phase])
    require(item["states"] == states, "Probe count does not match the recorded interaction states")
    for issue in item["findings"]:
        if issue["rule"] not in ADVICE and not column_sliver(issue, nodes.values(), item["width"]):
            errors.append(
                f"{issue['rule']} on {issue['node']} at {issue['x']:.0f}, {issue['y']:.0f} · {issue['detail']}"
            )
    controls = {}
    for name, find in SCENES[item["scene"]].items():
        found = [n for n in nodes.values() if find(n)]
        if len(found) != 1:
            errors.append(f"{name} matched {len(found)} controls")
            continue
        n = found[0]
        controls[name] = n
        try:
            check_box(n, item["width"], item["height"])
            if n["role"] in ("button", "textbox", "switch") or name in ("grid", "plot"):
                require(n["hit"] and not n["disabled"], "Required control cannot receive input")
                require(n["height"] >= 16 and n["width"] >= 16, "Target smaller than 16 pt")
                if n["role"] in ("button", "switch") and not n["selected"]:
                    require(probes[n["id"]]["press"], "No pressed state")
        except ValueError as e:
            errors.append(f"{name} · {e}")
    if len({n["id"] for n in controls.values()}) != len(controls):
        errors.append("A control was reused for distinct actions")
    check_overlap(item["scene"], controls, errors)
    check_explorer(item, controls, errors, native=True)
    if item["scene"] == "database-opening":
        for name in ("Run all", "Run current"):
            buttons = [n for n in nodes.values() if n["role"] == "button" and n["label"] == name]
            if len(buttons) != 1 or not buttons[0]["disabled"] or buttons[0]["hit"] or buttons[0]["id"] in probes:
                errors.append(f"{name} must be visible and disabled during startup")
            else:
                check_box(buttons[0], item["width"], item["height"])
    if item["scene"] == "database-unavailable" and any(n["label"] == "Recover last checkpoint" for n in nodes.values()):
        errors.append("Recovery offered for a permissions error")
    if item["scene"] in ("queries-search", "queries-no-match"):
        matches = item["scene"] == "queries-search"
        query = "sales" if matches else "does not exist"
        if not any(n["label"] == "Filter queries by name" and n["value"] == query for n in nodes.values()):
            errors.append("Unexpected query search value")
        if any(n["label"] == "sales.sql" and n["hit"] for n in nodes.values()) != matches:
            errors.append("Query search returned the wrong scripts")
    if item["scene"] == "results" and "editor" in controls and "grid" in controls:
        editor, grid = controls["editor"], controls["grid"]
        if editor["height"] < 90 or grid["height"] < 96:
            errors.append("Editor or result viewport too short for five SQL lines and two result rows")
        if editor["y"] + editor["height"] >= grid["y"]:
            errors.append("Editor and grid intersect")
    return controls


def check_evidence(item, expected, errors, side):
    for key, value in expected.items():
        actual = item["evidence"].get(key)
        if type(actual) is not type(value) or actual != value:
            errors.append(f"{side} {key} expected {value!r}, found {actual!r}")


def check_web(item, spec):
    require(item["trace"] == spec["trace"], "Incomplete or out-of-order React interaction trace")
    require(sorted(item["controls"]) == sorted(spec["controls"]), "Incomplete or unexpected React controls")
    for key, n in item["controls"].items():
        check_box(n, item["width"], item["height"])
        require(n["label"] and n["role"], f"Unnamed React target {key}")
    require(set(item["evidence"]) == set(spec["evidence"]), "Unexpected React evidence keys")
    return item["controls"]


def image(path, width, theme):
    with Image.open(path) as src:
        require(src.format == "PNG" and src.size == (width, SIZES[width]), "PNG and scene sizes disagree")
        src.load()
        rgb = src.convert("RGB")
    # A stale or blank framebuffer can have the right IHDR and geometry.
    preview = rgb.resize((80, 48), Image.Resampling.BOX).convert("L")
    stats = ImageStat.Stat(preview)
    require(stats.stddev[0] >= 3, "Blank capture")
    require((stats.mean[0] < 128) == (theme == "dark"), f"Image does not match {theme} theme")
    return rgb


def check_schema_dividers(frame, nodes, errors):
    # Both fixtures have two columns. Use the projected card, including its
    # fractional zoom, instead of fixing the check to a screen position or theme.
    cards = [n for n in nodes if n["role"] == "group" and n["value"].startswith('Table "pondpilot".')]
    if len(cards) != 2:
        errors.append("Expected two schema cards")
        return
    for card in cards:
        x, y, w, h = bounds(card)
        left, right = math.ceil(x + w * 0.34), math.floor(x + w * 0.64)
        # The header, two rows and padding measure 48 + 25 + 25 + 5 points.
        # A separator is a solid line distinct from both adjacent fills.
        for offset in (48, 73):
            top = math.floor(y + h * offset / 103)
            for row in range(top - 1, top + 3):
                line = frame.crop((left, row, right, row + 1)).getcolors(1)
                if line and all(
                    frame.getpixel((px, py)) != line[0][1]
                    for px in range(left, right)
                    for py in (row - 1, row + 1)
                ):
                    break
            else:
                errors.append(f"Missing schema divider near y={top} in {card['value']}")


def pixel_bounds(rgb, n):
    x, y, w, h = bounds(n)
    box = (
        max(0, int(x)),
        max(0, int(y)),
        min(rgb.width, math.ceil(x + w)),
        min(rgb.height, math.ceil(y + h)),
    )
    if box[0] >= box[2] or box[1] >= box[3]:
        raise ValueError("Empty control crop")
    return box


def tile(rgb, n):
    return rgb.crop(pixel_bounds(rgb, n))


def signature(patch):
    return patch.resize((64, 32), Image.Resampling.BOX)


def differences(a, b):
    # Compare the same controls even where platform conventions place them
    # in different regions of the frame. Record actual positional differences.
    delta = ImageChops.difference(signature(a), signature(b))
    means = ImageStat.Stat(delta).mean
    return round(sum(means) / 3, 2)


def reference_delta(current, reference, observed, baseline, errors):
    """Same-renderer regression gate. More tolerant of AA than of displacement."""
    for name, n in observed.items():
        if name not in baseline:
            errors.append(f"{name} missing from baseline")
            continue
        ref = baseline[name]
        if max(abs(a - b) for a, b in zip(bounds(n), bounds(ref))) > 2:
            errors.append(f"{name} shifted by more than 2 pt")
        if any(n[k] != ref[k] for k in ("selected", "checked", "disabled", "expanded", "role")):
            errors.append(f"{name} changed semantic state")
        delta = differences(tile(current, n), tile(reference, ref))
        if delta > 6:
            errors.append(f"{name} changed by {delta} mean RGB levels")
    difference = ImageChops.difference(current, reference)
    significant = difference.convert("L").point(lambda p: 255 if p > 24 else 0)
    changed = significant.histogram()[255] / (current.width * current.height)
    if changed > 0.01:
        errors.append(f"{changed:.2%} of the frame changed by more than 24 luminance levels")
    return round(100 * changed, 3)


def state_tile(atlas, row, column):
    w, h = TILE
    return atlas.crop((column * w, row * h, (column + 1) * w, (row + 1) * h))


def sample_origin(width, height, probe):
    w, h = TILE
    return (
        int(max(0, min(width - w, probe["x"] - w / 2))),
        int(max(0, min(height - h, probe["y"] - h / 2))),
    )


def check_focus_pixels(atlas, data, errors):
    """A routed focus event can still leave a selected control visually unchanged."""
    nodes = {n["id"]: n for n in data["nodes"]}
    w, h = TILE
    for i, probe in enumerate(data["probes"]):
        node = nodes[probe["id"]]
        if node["role"] not in ("button", "switch") or node.get("focused"):
            continue
        # The Blood focus ring extends 3.5 pt beyond the control. Ignore
        # unrelated repaints elsewhere in the sample, including the caret.
        left, top = sample_origin(data["width"], data["height"], probe)
        x, y, width, height = bounds(node)
        box = (
            max(0, math.floor(x - left) - 4),
            max(0, math.floor(y - top) - 4),
            min(w, math.ceil(x + width - left) + 4),
            min(h, math.ceil(y + height - top) + 4),
        )
        rest = state_tile(atlas, i, 0).crop(box)
        focus = state_tile(atlas, i, PHASES.index("Focus")).crop(box)
        if not ImageChops.difference(rest, focus).getbbox():
            label = node["label"] or node["value"] or node["id"]
            errors.append(f"Target {i + 1} · {label} has no visible keyboard focus change")


def input_pixels(path, data, frame):
    """Check that the readback for each target was taken in the recorded view."""
    w, h = TILE
    with Image.open(path) as src:
        require(
            src.format == "PNG" and src.size == (w * len(PHASES), h * len(data["probes"])),
            "Wrong interaction strip size",
        )
        atlas = src.convert("RGB")
    for i, probe in enumerate(data["probes"]):
        x, y = sample_origin(frame.width, frame.height, probe)
        initial = frame.crop((x, y, x + w, y + h))
        require(
            not ImageChops.difference(initial, state_tile(atlas, i, 0)).getbbox(),
            f"Wrong interaction strip for target {i + 1}",
        )
    return atlas


def input_delta(current, previous, errors):
    atlas, probes = current
    base, old_probes = previous
    if [p["id"] for p in probes] != [p["id"] for p in old_probes]:
        errors.append("Interaction target identities or order changed from baseline")
        return
    for i, probe in enumerate(probes):
        for field in ("hover", "press", "cancel", "focus"):
            if probe[field] != old_probes[i][field]:
                errors.append(f"Target {i + 1} changed {field} routing")
        for j, phase in enumerate(PHASES):
            a, b = state_tile(atlas, i, j), state_tile(base, i, j)
            if ImageChops.difference(a, b).getbbox():
                delta = differences(a, b)
                if delta > 6:
                    errors.append(f"Target {i + 1} · {phase} changed by {delta} mean RGB levels")


def inspect(root, name, width, theme, *, web=None, baseline=None, output=None):
    stem = f"{name}-{width}-{theme}"
    errors = []
    result = dict(
        name=name,
        stem=stem,
        width=width,
        height=SIZES[width],
        theme=theme,
        errors=errors,
        probes=0,
        states=0,
        advice=0,
        controls=[],
        evidence={},
        trace=[],
    )
    spec = WEB.get(name)
    screens = {}
    inputs = {}
    for side, folder in [("native", root), ("web", web if spec else None), ("baseline", baseline)]:
        if folder is None:
            continue
        try:
            src = folder / (stem + ".png")
            frame = image(src, width, theme)
            if output:
                dest = output / side / src.name
                if src.resolve() != dest.resolve():
                    shutil.copyfile(src, dest)
            result[side] = f"{side}/{src.name}"
            data = record(folder / (stem + ".json"), name, width, theme)
            if spec:
                check_evidence(data, spec["evidence"], errors, side)
            if side == "web":
                result["trace"] = data["trace"]
                controls = check_web(data, spec)
                check_explorer(data, controls, errors, native=False)
            else:
                controls = check_native(data, errors)
                if side == "native" and name in ("schema", "schema-horizontal"):
                    check_schema_dividers(frame, data["nodes"], errors)
                strip = folder / (stem + ".inputs.png")
                require(data.get("tiles", False) == strip.is_file(), "Interaction artwork and flags disagree")
                if strip.is_file():
                    inputs[side] = (input_pixels(strip, data, frame), data["probes"])
                    if side == "native":
                        check_focus_pixels(inputs[side][0], data, errors)
                        result["strip"] = f"{side}/{strip.name}"
                        if output:
                            shutil.copyfile(strip, output / side / strip.name)
                if side == "native":
                    result.update(
                        probes=len(data["probes"]),
                        states=data["states"],
                        advice=sum(i["rule"] in ADVICE for i in data["findings"]),
                        evidence={k: data["evidence"].get(k) for k in (spec or {}).get("evidence", {})},
                    )
                    # Expose every hit-tested control in the inspector. This list
                    # is intentionally independent of the hand-picked contracts.
                    labels = {
                        n["id"]: (n["label"] if n["role"] == "textbox" else n["value"]) or n["label"] or n["role"]
                        for n in data["nodes"]
                    }
                    result["targets"] = {
                        k: i for i, p in enumerate(data["probes"]) for k, n in controls.items()
                        if n["id"] == p["id"]
                    }
                    result["points"] = [
                        [
                            round(p["x"], 1),
                            round(p["y"], 1),
                            labels[p["id"]][:65],
                            int(p["press"]),
                            int(p["focus"]),
                        ]
                        for p in data["probes"]
                    ]
                    if data.get("tiles"):
                        # A centred input sample can miss the label and switch on a wide row.
                        rows = {
                            n["id"]: pixel_bounds(frame, n)
                            for n in data["nodes"]
                            if n["hit"] and n["width"] > TILE[0] and n["height"] <= TILE[1]
                        }
                        result["rows"] = {
                            i: rows[p["id"]] for i, p in enumerate(data["probes"]) if p["id"] in rows
                        }
            for key, n in controls.items():
                lo, hi = tile(frame, n).convert("L").getextrema()
                if hi - lo < 12:
                    errors.append(f"{side} {key} contains no visible detail")
            screens[side] = frame, controls
        except (ValueError, KeyError, IndexError, TypeError, OSError, OverflowError) as exc:
            errors.append(f"{side} · {exc}")
    if "native" not in screens:
        return result
    frame, controls = screens["native"]
    if "baseline" in screens:
        base, targets = screens["baseline"]
        result["changed"] = reference_delta(frame, base, controls, targets, errors)
    if "baseline" in inputs:
        if "native" not in inputs:
            errors.append("Interaction readback is required by this baseline")
        else:
            input_delta(inputs["native"], inputs["baseline"], errors)
    for key, n in controls.items():
        fields = dict(
            key=key,
            label=(n["label"] or n["value"])[:100],
            role=n["role"],
            native=[round(x, 1) for x in bounds(n)],
        )
        if "baseline" in screens and key in screens["baseline"][1]:
            fields["baseline"] = [round(v, 1) for v in bounds(screens["baseline"][1][key])]
        if "web" in screens:
            reference, targets = screens["web"]
            other = targets[key]
            fields["web"] = [round(x, 1) for x in bounds(other)]
            fields["delta"] = differences(tile(frame, n), tile(reference, other))
            fields["webLabel"] = other["label"][:100]
            fields["webRole"] = other["role"]
        result["controls"].append(fields)
    return result


def verify_matrix(folder, *, current=True, web=False):
    files = verify_capture(folder, current=current, web=web)
    expected = {
        f"{scene}-{width}-{theme}.{ext}"
        for scene in (WEB if web else SCENES)
        for width in SIZES
        for theme in THEMES
        for ext in ("json", "png")
    }
    if not web:
        expected.update(f"run-{width}-{theme}.json" for width in SIZES for theme in THEMES)
        if json.loads((folder / "capture.json").read_text()).get("inputs") is True:
            expected.update(
                f"{scene}-{width}-{theme}.inputs.png"
                for scene in SCENES for width in SIZES for theme in THEMES
            )
    if files != expected:
        raise ValueError(f"Incomplete or unexpected capture matrix · {sorted(files ^ expected)[0]}")


def check_runs(folder, rows):
    for width in SIZES:
        for theme in THEMES:
            group = [r for r in rows if r["width"] == width and r["theme"] == theme]
            try:
                recorded = json.loads((folder / f"run-{width}-{theme}.json").read_text())
                require(recorded["cases"] == len(group), "Scene count does not match run")
                require(
                    recorded["states"] == sum(r["states"] for r in group), "Probe count does not match run"
                )
                require(recorded["elapsed"] > 0, "Missing gallery timing")
            except (ValueError, KeyError, TypeError, OSError) as exc:
                for r in group:
                    r["errors"].append(f"Invalid run · {exc}")
    # Theme changes should only affect paint. Inspect every mapped pair.
    for a, b in zip(rows[::2], rows[1::2]):
        other = {n["key"]: n for n in b["controls"]}
        for n in a["controls"]:
            key = n["key"]
            if key in other and max(abs(x - y) for x, y in zip(n["native"], other[key]["native"])) > 1:
                for r in (a, b):
                    r["errors"].append(f"{key} moved between themes")


def write_report(output, rows):
    data = json.dumps(rows, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
    # File URLs cannot depend on a JSON fetch. Never interpolate unescaped
    # labels as HTML or allow fixture values to terminate the script tag.
    template = (HERE / "review.html").read_text(encoding="utf-8")
    token = "/* CAPTURES */ null"
    require(template.count(token) == 1, "Missing or ambiguous HTML data placeholder")
    html = template.replace(token, data.replace("<", r"\u003c"))
    (output / "index.html").write_text(html, encoding="utf-8")
    (output / "results.json").write_text(data + "\n", encoding="utf-8")


def main():
    args = argparse.ArgumentParser(description=__doc__)
    args.add_argument("native", type=Path)
    args.add_argument("--web", type=Path, help="Directory from node gallery/reference.mjs")
    args.add_argument("--baseline", type=Path, help="Previously reviewed native captures")
    args.add_argument("--report", type=Path, help="Write a local, portable HTML inspector and JSON results")
    a = args.parse_args()
    validate_contracts()
    try:
        verify_matrix(a.native)
        if a.web:
            verify_matrix(a.web, web=True)
        if a.baseline:
            verify_matrix(a.baseline, current=False)
            require(a.baseline.resolve() != a.native.resolve(), "Refusing to compare a directory to itself")
    except (OSError, KeyError, TypeError, ValueError, subprocess.CalledProcessError) as exc:
        args.error(str(exc))
    if a.report:
        require(not a.report.exists() or not any(a.report.iterdir()), "Choose a fresh report directory")
        for side in ("native", "web", "baseline"):
            (a.report / side).mkdir(parents=True, exist_ok=True)
    rows = [
        inspect(a.native, name, w, theme, web=a.web, baseline=a.baseline, output=a.report)
        for name in SCENES
        for w in SIZES
        for theme in THEMES
    ]
    check_runs(a.native, rows)
    if a.report:
        write_report(a.report, rows)
        print(a.report / "index.html")
    bad = [r for r in rows if r["errors"]]
    for row in bad:
        print(row["stem"], " · ".join(row["errors"]), file=sys.stderr)
    frames = len(rows)
    print(
        f"{frames} frames, {sum(r['states'] for r in rows):,} states, "
        f"{sum(r['probes'] for r in rows):,} pointer and focus routes, "
        f"{sum('web' in r for r in rows)} React pairs, {len(bad)} failures"
    )
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
