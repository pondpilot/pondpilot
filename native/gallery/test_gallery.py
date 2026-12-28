"""Fault injection for the capture and comparison gates, independent of any GPU."""

import copy
import json
import tempfile
import unittest
from pathlib import Path

from PIL import Image, ImageDraw

import capture
import check
from contracts import WEB


def target(name, role, label, box):
    x, y, width, height = box
    return dict(
        id=name,
        role=role,
        label=label,
        value="",
        hit=True,
        selected=False,
        checked=False,
        disabled=False,
        expanded=False,
        x=x,
        y=y,
        width=width,
        height=height,
    )


def results():
    nodes = [
        target("editor", "textbox", "SQL editor", (20, 50, 800, 180)),
        target("run", "button", "Run all", (20, 10, 100, 30)),
        target("grid", "group", "Result grid. 36 rows. 8 columns.", (20, 290, 800, 200)),
        target("chart", "button", "Chart", (20, 240, 80, 30)),
        target("export", "button", "Export…", (140, 240, 80, 30)),
    ]
    probes = [
        dict(id=n["id"], x=n["x"] + 10, y=n["y"] + 10, hover=True, press=True, focus=True, cancel=True)
        for n in nodes
    ]
    return dict(
        scene="results",
        width=850,
        height=550,
        theme="dark",
        states=1 + 3 * len(probes),
        nodes=nodes,
        probes=probes,
        findings=[],
        evidence=dict(WEB["results"]["evidence"]),
    )


def frame():
    rgb = Image.new("RGB", (850, 550), "#111725")
    draw = ImageDraw.Draw(rgb)
    for node in results()["nodes"]:
        x, y, w, h = check.bounds(node)
        draw.rectangle((x + 3, y + 3, x + w - 3, y + h - 3), outline="white", width=3)
    return rgb


class GalleryTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name)
        self.item = results()

    def problems(self):
        issues = []
        try:
            check.check_native(self.item, issues)
        except ValueError as error:
            issues.append(str(error))
        return "\n".join(issues)

    def test_complete_fixture(self):
        self.assertEqual(self.problems(), "")
        check.validate_contracts()

    def test_missing_or_duplicate_control(self):
        self.item["nodes"][1]["label"] = "Run selection"
        self.assertIn("run matched 0", self.problems())
        self.item["nodes"][1]["id"] = "grid"
        self.assertIn("duplicate accessibility", self.problems())

    def test_unreachable_disabled_and_clipped_controls(self):
        run = self.item["nodes"][1]
        run["disabled"] = True
        self.item["probes"].pop(1)
        self.item["states"] -= 3
        self.assertIn("cannot receive input", self.problems())
        run["disabled"] = False
        run["hit"] = False
        self.assertIn("cannot receive input", self.problems())
        run["x"] = 841
        self.assertIn("Outside", self.problems())

    def test_missing_or_extraneous_route(self):
        self.item["probes"].pop()
        self.assertIn("extraneous probes", self.problems())
        self.item["probes"].append(dict(self.item["probes"][0]))
        self.assertIn("duplicate", self.problems())

    def test_route_missed(self):
        self.item["probes"][1]["y"] = 251
        self.assertIn("missed its hit target", self.problems())

    def test_synthetic_counts_and_missing_phases(self):
        self.item["states"] += 1
        self.assertIn("Probe count", self.problems())
        for phase in ("hover", "focus", "press", "cancel"):
            with self.subTest(phase=phase):
                self.item = results()
                self.item["probes"][1][phase] = False
                if phase != "cancel":
                    self.item["states"] -= 1
                self.assertIn(phase, self.problems())

    def test_expanded_flags_cannot_hide_a_stale_sidebar_layout(self):
        item = dict(scene="explorer-both-collapsed", height=550, nodes=[])
        controls = {"data": {"y": 57}, "queries": {"y": 94}}
        errors = []
        check.check_explorer(item, controls, errors, native=True)
        self.assertFalse(errors)
        controls["queries"]["y"] = 275
        item["nodes"].append(dict(hit=True, value="Filter queries"))
        check.check_explorer(item, controls, errors, native=True)
        self.assertIn("Collapsed Data Explorer still reserves space", errors)
        self.assertIn("Unexpected visibility of Filter queries", errors)
        item["scene"] = "explorer-resized"
        check.check_explorer(item, controls, errors, native=True)
        self.assertIn("Resize did not move the divider by 40 pt", errors)

    def test_intersection_and_short_grid(self):
        self.item["nodes"][4]["x"] = 80
        self.assertIn("overlap", self.problems())
        self.item["nodes"][2]["height"] = 80
        self.assertIn("too short", self.problems())

    def test_new_lint_rule_cannot_silently_pass(self):
        self.item["findings"] = [dict(rule="unknown_lint", detail="check", node="42", x=0, y=0)]
        self.assertIn("unknown_lint", self.problems())

    def test_mismatched_results_and_bool_instead_of_number(self):
        errors = []
        self.item["evidence"].update(rows=35, columns=True)
        check.check_evidence(self.item, {"rows": 36, "columns": 1}, errors, "native")
        self.assertEqual(len(errors), 2)

    def test_incomplete_web_trace(self):
        contract = WEB["results"]
        item = dict(
            self.item, trace=contract["trace"][:-1], controls={n["id"]: n for n in self.item["nodes"]}
        )
        with self.assertRaisesRegex(ValueError, "trace"):
            check.check_web(item, contract)
        item["trace"] = contract["trace"]
        check.check_web(item, contract)
        del item["controls"]["editor"]
        with self.assertRaisesRegex(ValueError, "controls"):
            check.check_web(item, contract)

    def test_empty_capture_and_wrong_theme(self):
        file = self.path / "frame.png"
        Image.new("RGB", (850, 550), "black").save(file)
        with self.assertRaisesRegex(ValueError, "Blank"):
            check.image(file, 850, "dark")
        frame().save(file)
        with self.assertRaisesRegex(ValueError, "theme"):
            check.image(file, 850, "light")
        with self.assertRaisesRegex(ValueError, "sizes"):
            check.image(file, 1440, "dark")

    def test_comparison_detects_changed_target_and_frame(self):
        issues = []
        controls = check.check_native(self.item, issues)
        baseline = copy.deepcopy(controls)
        current = frame()
        self.assertEqual(check.reference_delta(current, frame(), controls, baseline, issues), 0)
        self.assertEqual(issues, [])
        baseline["run"].update(disabled=True, x=24)
        ImageDraw.Draw(current).rectangle((14, 0, 780, 99), fill="#ffffff")
        self.assertGreater(check.reference_delta(current, frame(), controls, baseline, issues), 1)
        for term in ["shifted", "semantic", "RGB", "frame changed"]:
            self.assertIn(term, "\n".join(issues))

    def strip(self):
        self.item["tiles"] = True
        dest = self.path / "results-850-dark"
        dest.with_suffix(".json").write_text(json.dumps(self.item))
        base = frame()
        base.save(dest.with_suffix(".png"))
        w, h = capture.TILE
        strip = Image.new("RGBA", (w * 4, h * len(self.item["probes"])))
        for i, probe in enumerate(self.item["probes"]):
            x = max(0, probe["x"] - w // 2)
            y = max(0, probe["y"] - h // 2)
            for column in range(4):
                strip.paste(base.crop((x, y, x + w, y + h)), (column * w, i * h))
            px = capture.PHASES.index("Focus") * w + probe["x"] - x
            py = i * h + probe["y"] - y
            ImageDraw.Draw(strip).rectangle((px - 3, py - 3, px + 3, py + 3), fill="yellow")
        raw = dest.with_suffix(".bgra")
        raw.write_bytes(strip.tobytes("raw", "BGRA"))
        capture.pack_inputs(raw)
        self.assertFalse(raw.exists())
        return dest.with_suffix(".inputs.png")

    def test_keyboard_focus_must_change_the_control(self):
        run = self.item["nodes"][1]
        run["selected"] = True
        self.item["nodes"] = [run]
        self.item["probes"] = [self.item["probes"][1]]
        w, h = capture.TILE
        atlas = Image.new("RGB", (len(capture.PHASES) * w, h), "#35416b")
        focus = capture.PHASES.index("Focus") * w
        draw = ImageDraw.Draw(atlas)
        # Hover and an unrelated repaint in the focus sample do not count.
        draw.rectangle((w + 25, 15, w + 90, 32), fill="red")
        draw.rectangle((focus + 152, 13, focus + 158, 20), fill="red")
        for role in ("button", "switch"):
            run["role"] = role
            errors = []
            check.check_focus_pixels(atlas, self.item, errors)
            self.assertIn("Run all has no visible keyboard focus change", "".join(errors))
        draw.rectangle((focus + 17, 7, focus + 123, 43), outline="white")
        errors = []
        check.check_focus_pixels(atlas, self.item, errors)
        self.assertEqual(errors, [])

    def test_existing_focus_at_rest_needs_no_second_highlight(self):
        self.item["nodes"][1]["focused"] = True
        self.item["probes"] = self.item["probes"][:2]
        w, h = capture.TILE
        atlas = Image.new("RGB", (len(capture.PHASES) * w, 2 * h))
        errors = []
        check.check_focus_pixels(atlas, self.item, errors)
        self.assertEqual(errors, [])

    def test_input_matrix_is_bound_to_targets(self):
        path = self.strip()
        report = check.inspect(self.path, "results", 850, "dark")
        self.assertEqual(report["errors"], [])
        self.assertEqual(report["targets"]["run"], 1)
        self.assertEqual(report["strip"], "native/" + path.name)
        with Image.open(path) as src:
            strip = src.convert("RGB")
        strip.paste(check.state_tile(strip, 2, 0), (0, 0))
        strip.save(path)
        with self.assertRaisesRegex(ValueError, "Wrong interaction strip for target 1"):
            check.input_pixels(path, self.item, frame())
        strip.crop((0, 0, strip.width - 1, strip.height)).save(path)
        with self.assertRaisesRegex(ValueError, "Wrong interaction strip size"):
            check.input_pixels(path, self.item, frame())
        path.unlink()
        self.assertIn("flags disagree", check.inspect(self.path, "results", 850, "dark")["errors"][0])

    def test_missing_schema_divider_at_fractional_zoom(self):
        frame = Image.new("RGB", (900, 200), "white")
        draw = ImageDraw.Draw(frame)
        cards = []
        for index, x in enumerate((10, 410)):
            card = target(str(index), "group", "", (x, 10.25, 365, 128.75))
            card["value"] = f'Table "pondpilot"."main"."t{index}", 2 columns'
            cards.append(card)
            draw.rectangle((x, 10, x + 364, 69), fill="gray")
            for row in (70, 101):
                draw.line((x, row, x + 364, row), fill="black")
        errors = []
        check.check_schema_dividers(frame, cards, errors)
        self.assertEqual(errors, [])
        draw.line((410, 101, 774, 101), fill="white")
        check.check_schema_dividers(frame, cards, errors)
        self.assertEqual(len(errors), 1)
        self.assertIn('Missing schema divider near y=101 in Table "pondpilot"."main"."t1"', errors[0])

    def test_wide_row_uses_its_visible_bounds_beyond_the_input_sample(self):
        self.item["nodes"].append(target("header", "switch", "Include header row", (115, 259.5, 620, 30)))
        self.item["probes"].insert(
            0, dict(id="header", x=425, y=275, hover=True, press=True, focus=True, cancel=True)
        )
        self.item["states"] += 3
        self.strip()
        report = check.inspect(self.path, "results", 850, "dark")
        self.assertEqual(report["errors"], [])
        self.assertEqual(report["points"][0][2], "Include header row")
        self.assertEqual(report["rows"], {0: (115, 259, 735, 290)})

    def test_truncated_gpu_readback(self):
        dest = self.path / "results-850-dark"
        dest.with_suffix(".json").write_text(json.dumps(dict(self.item, tiles=True)))
        path = dest.with_suffix(".bgra")
        path.write_bytes(b"truncated")
        with self.assertRaisesRegex(ValueError, "Incomplete interaction"):
            capture.pack_inputs(path)
        self.assertTrue(path.exists())

    def test_focused_state_regression_without_layout_change(self):
        original = check.input_pixels(self.strip(), self.item, frame())
        updated = original.copy()
        probes = self.item["probes"]
        errors = []
        check.input_delta((updated, probes), (original, probes), errors)
        self.assertEqual(errors, [])
        w, h = capture.TILE
        updated.paste("red", (w * 3, h, w * 4, h * 2))
        changed = copy.deepcopy(probes)
        changed[0]["press"] = False
        check.input_delta((updated, changed), (original, probes), errors)
        self.assertIn("Target 2 · Focus", "\n".join(errors))
        self.assertIn("Target 1 changed press routing", errors)
        check.input_delta((updated, changed[::-1]), (original, probes), errors)
        self.assertIn("identities or order", errors[-1])

    def test_missing_theme_and_stale_source(self):
        (self.path / "results-850-dark.json").write_text(json.dumps(self.item))
        (self.path / "capture.json").write_text(
            json.dumps(dict(sources="outdated", files=capture.hashes(self.path)))
        )
        with self.assertRaisesRegex(ValueError, "Stale"):
            capture.verify_capture(self.path)
        with self.assertRaisesRegex(ValueError, "capture matrix"):
            check.verify_matrix(self.path, current=False)

    def test_changed_or_missing_files(self):
        for suffix in ["png", "json"]:
            with self.subTest(suffix=suffix):
                item = self.path / f"results-850-dark.{suffix}"
                item.write_bytes(b"original")
                manifest = dict(sources=capture.source_id(), files=capture.hashes(self.path))
                (self.path / "capture.json").write_text(json.dumps(manifest))
                capture.verify_capture(self.path)
                item.write_bytes(b"changed")
                with self.assertRaisesRegex(ValueError, item.name):
                    capture.verify_capture(self.path)
                item.unlink()
                with self.assertRaisesRegex(ValueError, "missing"):
                    capture.verify_capture(self.path)

    def test_untrusted_labels_are_only_json_data(self):
        check.write_report(self.path, [{"label": "</script><script>untrusted()</script>"}])
        report = (self.path / "index.html").read_text()
        self.assertNotIn("<script>untrusted()", report)
        self.assertIn(r"\u003c/script>", report)
        self.assertNotIn("/* CAPTURES */", report)


class ColumnSliver(unittest.TestCase):
    def test_only_the_last_grid_column_may_be_cut(self):
        grid = dict(role="group", value="Result grid. 36 rows.", x=284.0, y=424.0, width=896.0, height=250.0)
        text = dict(rule="clip_slice", x=1146.0, y=429.0, width=200.0, height=17.0)
        self.assertTrue(check.column_sliver(text, [grid], 1180))
        for change in (
            dict(rule="text_overflow"),
            dict(x=700.0),
            dict(x=1050.0),
            dict(y=100.0),
            dict(width=10.0),
        ):
            self.assertFalse(check.column_sliver(text | change, [grid], 1180), change)
        self.assertFalse(check.column_sliver(text, [], 1180))
        self.assertTrue(check.column_sliver(text, [dict(role="dialog", value="")], 1180))


if __name__ == "__main__":
    unittest.main()
