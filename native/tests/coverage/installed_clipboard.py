"""Drive clipboard, file drags and packaged ReadStat through the private installed desktop."""

from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import time
import traceback
import unicodedata


# The reader is linked into the program. In one child only, withhold its scan
# callback. DuckDB itself must reject registration. All other functions and
# the subsequent fresh installation use the original library unchanged.
UNAVAILABLE = r"""
#define _GNU_SOURCE
#include <duckdb.h>
#include <dlfcn.h>
#include <stdio.h>
#include <string.h>
static duckdb_table_function reader;
void duckdb_table_function_set_name(duckdb_table_function fn, const char *name) {
    if (name && strcmp(name, "read_stat") == 0) reader = fn;
    __typeof__(&duckdb_table_function_set_name) next = dlsym(RTLD_NEXT, "duckdb_table_function_set_name");
    next(fn, name);
}
void duckdb_table_function_set_function(duckdb_table_function fn, duckdb_table_function_t callback) {
    if (reader && reader == fn) {
        reader = NULL;
        fputs("read_stat scan callback withheld\n", stderr);
        return;
    }
    __typeof__(&duckdb_table_function_set_function) next = dlsym(RTLD_NEXT, "duckdb_table_function_set_function");
    next(fn, callback);
}
"""

# Separate, unprivileged owner of a lazy GTK clipboard. No polling or discovery
# request reads the backing file. The read is attempted on conversion only.
CLIP_OWNER = r"""
#include <gtk/gtk.h>
#include <errno.h>
#include <stdio.h>
static void transfer(GtkClipboard *clip, GtkSelectionData *data, guint info, gpointer path) {
    FILE *stream = fopen(path, "rb");
    if (!stream) {
        printf("refused %d\n", errno);
        return;
    }
    char buf[4096];
    size_t n = fread(buf, 1, sizeof buf, stream);
    g_assert_true(feof(stream) && n > 0);
    fclose(stream);
    g_assert_true(gtk_selection_data_set_text(data, buf, n));
    gchar *digest = g_compute_checksum_for_data(G_CHECKSUM_SHA256, (guchar *)buf, n);
    printf("sent %s\n", digest);
    g_free(digest);
}
static gboolean own(GtkWidget *window, GdkEventKey *event, gpointer path) {
    if (event->keyval != GDK_KEY_c) return FALSE;
    GtkTargetEntry targets[] = {{"UTF8_STRING", 0, 0}, {"text/plain;charset=utf-8", 0, 1},
                                 {"text/plain", 0, 2}, {"STRING", 0, 3}};
    GtkClipboard *clip = gtk_widget_get_clipboard(window, GDK_SELECTION_CLIPBOARD);
    g_assert_true(gtk_clipboard_set_with_data(clip, targets, G_N_ELEMENTS(targets), transfer, NULL, path));
    gdk_display_flush(gtk_widget_get_display(window));
    puts("owned");
    return TRUE;
}
int main(int argc, char **argv) {
    setvbuf(stdout, NULL, _IOLBF, 0);
    gtk_init(&argc, &argv);
    GtkWidget *window = gtk_window_new(GTK_WINDOW_TOPLEVEL);
    gtk_window_set_title(GTK_WINDOW(window), "Clipboard provider");
    gtk_container_add(GTK_CONTAINER(window), gtk_label_new("Press C to offer text"));
    g_signal_connect(window, "key-press-event", G_CALLBACK(own), argv[1]);
    gtk_widget_show_all(window);
    gtk_main();
}
"""


def prepare_fonts(work, env):
    # Resolve only system faces. The actual raster comparisons use Pillow's
    # independent text layout, outside PondPilot's atlas and fallback path.
    def match(*names):
        for family in names:
            data = subprocess.check_output(["fc-match", "--format", "%{family}\\n%{file}\\n%{index}", family],
                                           env=env, text=True, timeout=5)
            families, path, index = data.splitlines()
            if family in families.split(","):
                return [path, int(index)]
        raise RuntimeError("Missing test font, expected one of " + ", ".join(names))

    faces = dict(mono=match("JetBrains Mono", "JetBrainsMono Nerd Font", "Noto Sans Mono", "DejaVu Sans Mono"),
                 cjk=match("Noto Sans Mono CJK JP", "Noto Sans CJK JP", "Noto Sans CJK SC"),
                 rtl=match("Noto Sans Hebrew"))
    (work / "reference-faces.json").write_text(json.dumps(faces))


def prepare(work, cli):
    cases = json.loads((work / "request.json").read_bytes())["x11"]
    fixtures = Path(__file__).resolve().parents[3] / "tests/fixtures/readstat"
    env = dict(HOME=str(work), TMPDIR=str(work / "tmp"), PATH="/usr/bin:/bin")
    if "host.shaping" in cases:
        prepare_fonts(work, env)
    if "duck.readstat" in cases:
        for name in ("sample.sav", "sample.zsav"):
            shutil.copyfile(fixtures / name, work / name)
    if any(key in cases for key in ("310b122331769a1b", "67adf37c5ab3d80d", "editor.clipboard", "editor.multiple")):
        gtk = subprocess.check_output(["pkg-config", "--cflags", "--libs", "gtk+-3.0"], text=True).split()
        subprocess.run(["cc", "-Wall", "-Werror", "-o", work / "clip-owner", "-x", "c", "-", *gtk],
                       input=CLIP_OWNER, text=True, check=True, timeout=30)
    if "duck.readstat-unavailable" not in cases:
        return
    shutil.copyfile(fixtures / "sample.dta", work / "sample.dta")
    sql = ("SET autoinstall_known_extensions=false; SET autoload_known_extensions=false; "
           "LOAD './missing/read_stat.duckdb_extension'")
    cmd = [cli, "-no-agent", "-init", "/dev/null", "-bail"]
    version = subprocess.check_output([*cmd, "--version"], env=env, text=True, timeout=5).strip()
    result = subprocess.run([*cmd, "-c", sql], cwd=work, env=env, capture_output=True, text=True, timeout=10)
    assert result.returncode != 0 and "read_stat.duckdb_extension" in result.stderr, result
    (work / "reference-error.json").write_text(json.dumps(dict(
        version=version, command=sql, exit=result.returncode, error=result.stderr.strip())))
    subprocess.run(["cc", "-Wall", "-Werror", "-shared", "-fPIC", "-o", work / "no-reader.so",
                    "-x", "c", "-", "-ldl"], input=UNAVAILABLE, text=True, check=True, timeout=30)


if __name__ == "__main__" and sys.argv[1:2] == ["--prepare"]:
    prepare(Path(sys.argv[2]), sys.argv[3])
    sys.exit(0)


# The host preparation step above must not initialize desktop libraries.
from installed_evidence import MODE, REQUEST, installed_process, mapped_driver, screenshot  # noqa: E402
from installed_grid import (  # noqa: E402
    GridApp, WaylandPointer, bounds, file_state, focused, paste_into_editor, point, press, read_clipboard,
)
from installed_sql import SqlApp, click, digest, editor_observation, labels  # noqa: E402
from workspace import (  # noqa: E402
    Atspi, EDITOR, FOLDER, OWNER, STATE, X11, active, clipboard_text, keys, kill_apps, locked,
    persisted, run, until, workspace,
)
from gi.repository import Gio  # noqa: E402
from PIL import Image, ImageChops, ImageFont  # noqa: E402

ROOT = Path.cwd()
SEED = ROOT / "Start.sql"
OVERLAY = "Drop your files here!"
CATALOG = ("SELECT count(*) AS objects, coalesce(string_agg(table_name, ',' ORDER BY table_name), '(none)') AS names "
           "FROM information_schema.tables WHERE table_schema = 'main'")
FAILURE = "Could not load the ReadStat reader."


def sha(data):
    return hashlib.sha256(data).hexdigest()


def observe_state():
    saved = workspace()
    return dict(sources=[{k: v for k, v in source.items() if k != "recent"} for source in saved["sources"]],
                folders=saved["folders"], stage=sorted(p.name for p in (FOLDER / "clipboard").glob("*")),
                tabs=[dict(name=t["info"]["name"], kind=t["info"]["kind"]) for t in saved["tabs"]])


def contains_text(value, text):
    if isinstance(value, dict):
        return any(contains_text(v, text) for v in value.values())
    if isinstance(value, list):
        return any(contains_text(v, text) for v in value)
    return isinstance(value, str) and text in value


def database():
    path = FOLDER / "pondpilot.db"
    return digest(path) if path.exists() else None


def visible(app, *required):
    # The cache and live hierarchy are separate AT-SPI calls. During a
    # dialog change their intersection can be just the title and close
    # button. Wait for both ends of the dialog in the same observation.
    def snapshot():
        names = labels(app)
        return names if all(label in names for label in required) else None

    return until("visible controls " + ", ".join(required), snapshot)


@contextmanager
def japanese():
    # Use a short profile path for Mozc's Unix-domain socket. The directory
    # belongs to the private, disk-backed mount created by the package test.
    home = Path("/runtime") / ("ime-" + MODE)
    config = home / ".config/fcitx5"
    (config / "conf").mkdir(parents=True, mode=0o700)
    (config / "conf/xim.conf").write_text("UseOnTheSpot=True\n")
    (config / "profile").write_text(
        "[Groups/0]\nName=Default\nDefault Layout=us\nDefaultIM=mozc\n"
        "[Groups/0/Items/0]\nName=keyboard-us\n[Groups/0/Items/1]\nName=mozc\n"
        "[GroupOrder]\n0=Default\n")
    saved = os.environ.get("XMODIFIERS")
    if X11:
        os.environ["XMODIFIERS"] = "@im=fcitx"
    addons = "xcb,xim" if X11 else "wayland,waylandim"
    env = dict(os.environ, HOME=str(home), XDG_DATA_HOME=str(home / ".local/share"),
               XDG_CONFIG_HOME=str(home / ".config"), XDG_CACHE_HOME=str(home / ".cache"))
    args = ["fcitx5", "-D", "--disable=all", "--enable=keyboard,dbus,mozc,classicui," + addons]
    with Path("input-method.log").open("wb") as log, subprocess.Popen(
            args, stdout=log, stderr=log, env=env) as daemon:
        try:
            run("gdbus", "wait", "--session", "--timeout", "4", "org.fcitx.Fcitx5")
            yield daemon
        finally:
            if saved is None:
                os.environ.pop("XMODIFIERS", None)
            else:
                os.environ["XMODIFIERS"] = saved
            if daemon.poll() is None:
                run("fcitx5-remote", "-e", check=False)
                try:
                    daemon.wait(timeout=4)
                except subprocess.TimeoutExpired:
                    daemon.kill()
            if daemon.returncode:
                print("input method:", Path(log.name).read_text()[-600:])


def display_scale(percent):
    if X11:
        dpi = 96 * percent // 100
        run("xprop", "-root", "-f", "RESOURCE_MANAGER", "8s", "-set", "RESOURCE_MANAGER", f"Xft.dpi: {dpi}\n")
        return run("xprop", "-root", "RESOURCE_MANAGER").decode().strip()
    run("swaymsg", "-q", f"output * scale {percent/100}")
    outputs = json.loads(run("swaymsg", "-r", "-t", "get_outputs"))
    return next(o["scale"] for o in outputs if o["active"])


def measured_stops(a, b, scale, reverse):
    # Compare the two real caret frames. The pointer driver gets its coordinates
    # from the visible pixels, never from PondPilot's text measurement API.
    with Image.open(a) as before, Image.open(b) as after:
        delta = ImageChops.difference(before.convert("RGB"), after.convert("RGB")).convert("L")
    w, h = delta.size
    changed = delta.crop((0, 0, w, h * 2 // 3)).point(lambda v: 255 if v > 22 else 0)
    x0, y0, x1, y1 = changed.getbbox()
    pixels = changed.load()
    vertical = {}
    for x in range(x0, x1):
        ys = [y for y in range(y0, y1) if pixels[x, y]]
        if len(ys) >= 11*scale/100:
            vertical[x] = ys
    assert vertical, "No moving caret in frame"
    ends = [min(vertical), max(vertical)]
    if reverse:
        ends.reverse()
    return [[x, vertical[x][len(vertical[x]) // 2]] for x in ends]


def reference_glyph(faces, cluster, scale):
    script = ("emoji" if "\u200d" in cluster else "rtl" if unicodedata.bidirectional(cluster[0]) == "R"
              else "cjk" if unicodedata.east_asian_width(cluster[0]) == "W" else "mono")
    path, index = faces[script]
    font = ImageFont.truetype(path, size=14 * scale // 100, index=index)

    def mask(text):
        bitmap = font.getmask(text, "L")
        image = Image.frombytes("L", bitmap.size, bytes(bitmap))
        assert image.getbbox(), "Empty reference mask for " + repr(text)
        ink = image.crop(image.getbbox())
        return dict(width=ink.width, height=ink.height, pixels=ink.tobytes().hex())

    return dict(family=font.getname()[0], glyph=mask(cluster), missing=mask("\U0010ffff"))


def peer_window(peer, title, width, height, x, y):
    if X11:
        window = until(title, lambda: run("xdotool", "search", "--all", "--onlyvisible", "--pid", str(peer.pid),
                                         "--name", "^" + title + "$", check=False).splitlines())[0]
        run("xdotool", "windowmove", window, str(x), str(y), "windowraise", window, "windowfocus", window)
    else:
        until(title, lambda: subprocess.run(
            ["swaymsg", "-q", f"[pid={peer.pid}] floating enable, resize set width {width} px height {height} px, "
             f"move position {x} px {y} px, focus"], capture_output=True, timeout=5).returncode == 0)
    assert peer.poll() is None
    time.sleep(0.18)


@contextmanager
def desktop_peer(label, *command):
    audit = ROOT / (label + ".audit")
    with audit.open("wb") as output, Path(label + ".log").open("wb") as log:
        with subprocess.Popen(command, stdout=output, stderr=log, env=dict(os.environ, NO_AT_BRIDGE="1")) as peer:
            try:
                yield peer, lambda: audit.read_text().splitlines()
            finally:
                peer.terminate()
                try:
                    peer.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    peer.kill()
                    raise
                if peer.returncode not in (0, -15):
                    print("desktop peer", label, log.name, Path(log.name).read_text()[-500:])


class Trial:
    def __init__(self, header, plan, device):
        self.header, self.plan, self.device = header, plan, device
        self.case = header["id"]
        self.folder = ROOT / "evidence" / self.case
        self.folder.mkdir(parents=True)
        self.log = self.folder / "input.log"
        self.log.write_text(json.dumps(header) + "\n")
        self.inputs = ROOT / self.case
        self.inputs.mkdir()
        for name, text in plan.get("files", {}).items():
            assert not Path(name).is_absolute() and ".." not in Path(name).parts
            target = self.inputs / name
            target.parent.mkdir(exist_ok=True)
            target.write_text(text)
        for name in plan.get("readers", []):
            assert name in ("sample.dta", "sample.sav", "sample.zsav")
            shutil.copyfile(ROOT.parent / name, self.inputs / name)
        self.app = None

    def emit(self, event, **data):
        with self.log.open("a", encoding="utf8") as stream:
            print(json.dumps(dict(ns=time.monotonic_ns(), event=event, **data), ensure_ascii=False), file=stream)

    def manifest(self):
        return {str(p.relative_to(self.inputs)): file_state(p)
                for p in sorted(self.inputs.rglob("*")) if p.is_file()}

    def frame(self, name="frame.png"):
        self.emit("frame", name=name, sha256=screenshot(self.folder / name))

    def launch(self, fault=False):
        label = self.case + ("-disabled" if fault else "")
        source = self.inputs / "sample.dta" if fault else SEED
        shim = ROOT.parent / "no-reader.so"
        assert "LD_PRELOAD" not in os.environ
        env = dict(os.environ, LD_PRELOAD=str(shim)) if fault else None
        self.app = GridApp(label, source, env=env)
        self.app.focus()
        self.app.find("●   Unavailable" if fault else "●   DuckDB")
        if not fault:
            self.app.text(SEED.read_text())
        persisted("workspace saved", lambda s: s["tabs"] and (fault or active(s)["sql"] == SEED.read_text()))
        process = self.app.process
        maps = Path(f"/proc/{process.pid}/maps").read_text()
        marker = Path(label + ".log").read_text().count("read_stat scan callback withheld")
        self.emit("launch", **installed_process(process, self.header, [source]), root=str(self.inputs),
                  driver=mapped_driver(process), owner=digest(OWNER), lock=locked(), seed=digest(SEED),
                  inputs=self.manifest(), state=observe_state(), fault=str(shim) in maps, withheld=marker,
                  routes=Path("/proc/net/route").read_text().splitlines()[1:])

    def quit(self):
        proc = self.app.process
        driver = mapped_driver(proc)
        self.app.quit()
        self.emit("quit", pid=proc.pid, driver=driver, exit=proc.returncode, lock=locked(), owner=OWNER.exists(),
                  inputs=self.manifest(), seed=digest(SEED), database=database(),
                  workspace=digest(STATE), state=observe_state())
        self.app = None

    def click(self, target):
        self.emit("click", target=click(self.app, target))

    def edit(self, text, field):
        self.app.edit(text, field)
        current = until("edited " + field, lambda: Atspi.Text.get_text(self.app.find(field), 0, -1))
        self.emit("edit", field=field, text=current)

    def record_grid(self, label, predicate):
        self.app.find("Copy table")
        tab = active(persisted(label, lambda s: active(s)["cache"]["headers"] and predicate(active(s))))
        view = until("live grid for " + label, self.app.view)
        self.emit("grid", label=label, name=tab["info"]["name"], kind=tab["info"]["kind"],
                  tab=tab["info"]["id"], view=view, state=observe_state(),
                  **{key: tab["cache"][key] for key in ("headers", "types", "rows", "total")})

    def query(self, sql):
        self.click("Create new query")
        self.edit(sql, EDITOR)
        self.click("Run all")
        self.record_grid("query", lambda tab: tab["sql"] == sql)

    def wizard(self):
        self.click("Add data source")
        self.emit("wizard", labels=visible(self.app, "Check clipboard", "Paste JSON"), state=observe_state())

    def paste(self):
        plan = self.plan
        with clipboard_text(plan["text"]):
            self.emit("offered", sha256=sha(read_clipboard()))
            self.wizard()
            self.click("Check clipboard")
            self.emit("detected", labels=visible(self.app, "Data detected on your clipboard", "Paste JSON"),
                      state=observe_state())
        # Replace the selection after approval. Even a later paste must use
        # exactly the snapshot just offered in the wizard.
        with clipboard_text("replaced,clipboard\n0,different"):
            self.click("Paste " + plan["format"])
            title = "Import " + plan["format"] + " from clipboard"
            self.emit("preview", labels=visible(self.app, title, "Table name", "Import"), clipboard=sha(read_clipboard()))
            self.edit(plan["name"], "Table name")
            if plan["headers"] is False:
                self.click("☑  First row contains headers")
                self.app.find("☐  First row contains headers")
            self.emit("ready", labels=visible(self.app, title, "Table name", "Import"), state=observe_state())
            self.frame("preview.png")
        self.click("Import")
        message = self.app.find("Table '" + plan["name"] + "' has been created successfully").get_name()
        self.emit("created", message=message, labels=visible(self.app, message))
        self.record_grid("created", lambda tab: tab["info"]["name"] == plan["name"])
        self.frame()
        self.query("SELECT * FROM pondpilot.main." + plan["name"] + " ORDER BY 1")
        self.query(CATALOG)

    def permission(self):
        text = self.plan["text"]
        path = ROOT / (self.case + ".txt")
        path.write_text(text)
        if self.plan["denied"]:
            path.chmod(0)
        with desktop_peer(self.case + "-provider", "../clip-owner", path) as (peer, audit):
            peer_window(peer, "Clipboard provider", 240, 80, 1030, 45)
            keys("c")
            until("external clipboard owner", lambda: "owned" in audit())
            self.app.focus()
            self.wizard()
            self.frame("before.png")
            self.emit("before", audit=audit(), pid=peer.pid, mode=path.stat().st_mode & 0o777)
            self.click("Check clipboard")
            until("provider read", lambda: len(audit()) > 1)
            notice = self.app.find(lambda n: "Clipboard access blocked" in n or "Data detected on your clipboard" in n)
            self.emit("checked", labels=visible(self.app, notice.get_name(), "Paste JSON"),
                      state=observe_state(), audit=audit())
            self.frame()
            if self.plan["denied"]:
                path.chmod(0o600)
                self.click("Try again")
                self.emit("retry", labels=visible(self.app, "Data detected on your clipboard", "Paste JSON"),
                          audit=audit(), mode=path.stat().st_mode & 0o777)
            keys("Escape")
            self.app.find(EDITOR)
        self.emit("closed", labels=visible(self.app, EDITOR), state=observe_state(), retained=contains_text(workspace(), text))
        self.query(CATALOG)

    def open_by_path(self, name):
        self.click("Add data source")
        self.click("Open by path")
        self.edit(str(self.inputs / name), "File or folder path")
        self.click("Open")

    def read(self, name):
        self.open_by_path(name)
        self.record_grid(name, lambda tab: tab["info"]["kind"] == "file" and tab["info"]["name"] ==
                         next((s["alias"] for s in workspace()["sources"] if s["path"] == str(self.inputs / name)), None))

    def readstat(self):
        self.read("sample.zsav")
        self.frame("compressed.png")
        self.read("sample.sav")
        self.frame()

    def unavailable(self):
        self.emit("reference", **json.loads(Path("../reference-error.json").read_bytes()))
        self.emit("startup", error=self.app.find(FAILURE).get_name())
        self.open_by_path("sample.dta")
        self.app.find(FAILURE)
        self.frame("failure.png")
        self.emit("rejected", labels=visible(self.app, FAILURE), state=observe_state())
        self.quit()
        # Keep the same workspace. A clean installation must not discover
        # any alias, partial table or staging view from the failed import.
        binary = Path.home() / ".local/bin/pondpilot"
        run(binary.with_name("pondpilot-manage"), "--uninstall")
        removed = not binary.exists() and not binary.is_symlink()
        run(ROOT.parent / "archive/install.sh")
        self.emit("reinstall", removed=removed, binary=digest(binary), database=database())
        self.launch()
        self.query(CATALOG)
        self.read("sample.dta")
        self.frame()
        self.read("valid.csv")
        self.frame("csv.png")

    def roundtrip(self):
        text = self.plan["text"]
        with desktop_peer(self.case + "-editor", sys.executable, "-B", __file__, "--editor", text) as (peer, audit):
            peer_window(peer, "Desktop editor", 540, 220, 450, 505)
            keys("ctrl+c")
            action = json.loads(until("desktop copy command", lambda: audit() and audit()[0]))
            copied = until("external editor copy", lambda: clipboard("UTF8_STRING" if X11 else "text/plain;charset=utf-8"))
            self.app.focus()
            assert self.app.find(EDITOR).grab_focus()
            keys("ctrl+a", "ctrl+v")
            self.app.text(text)
            self.emit("receive", peer=peer.pid, paste="ctrl+v", **action,
                      clipboard=copied.decode(), editorText=Atspi.Text.get_text(self.app.find(EDITOR), 0, -1),
                      after=read_clipboard().decode())
        self.frame("editor.png")
        with clipboard_text("Waiting for explicit copy"):
            before = read_clipboard().decode()
            keys("Home", "ctrl+a")
            selected = read_clipboard().decode()
            keys("ctrl+c")
            until("PondPilot text clipboard", lambda: read_clipboard().decode() != before)
            copied = read_clipboard().decode()
            pasted = paste_into_editor().decode()
            self.emit("send", before=before, selected=selected, clipboard=copied, editor="GtkTextView",
                      keys=["Home", "ctrl+a", "ctrl+c"], pasted=pasted, after=read_clipboard().decode())
        self.app.focus()
        self.query(self.plan["sql"])
        with clipboard_text("Waiting for explicit image copy"):
            before = read_clipboard().decode()
            self.click("Chart")
            surface = self.app.find(lambda n: n.startswith("Bar chart, ") and " points." in n)
            self.emit("chart", label=surface.get_name(), rect=bounds(surface), before=before, after=read_clipboard().decode())
            self.frame("chart.png")
            self.click("Copy PNG")
            notice = self.app.find(lambda n: n in ("PNG copied", "Image clipboard unavailable")
                                   or n.startswith(("PNG export failed", "Clipboard unavailable"))).get_name()
            assert notice == "PNG copied", notice
            types = ["xclip", "-selection", "clipboard", "-out", "-target", "TARGETS"] if X11 else ["wl-paste", "--list-types"]
            targets = run(*types).decode().splitlines()
            data = clipboard("image/png")
            assert data and len(data) <= 16 << 20
            viewer, details = image_paste()
            try:
                (self.folder / "copied.png").write_bytes(data)
                self.emit("image", targets=targets, notice=notice, name="copied.png", sha256=sha(data), **details)
                self.frame()
            finally:
                viewer.destroy()

    def editor(self, offset=None, copy=False, composing=False):
        # A Wayland input method may hold the seat's keyboard while its
        # candidate popup is active. Keep inspecting the original editor.
        def snapshot():
            node = self.app.find(EDITOR) if composing else self.app.find(EDITOR, focused)
            if offset is not None and Atspi.Text.get_caret_offset(node) != offset:
                return None
            # Read text, selection and caret together. A transient AT-SPI
            # error during any of the reads needs a fresh live node.
            return editor_observation(node, copy)

        return until("editor snapshot" if offset is None else "editor caret at " + str(offset), snapshot)

    def ime(self, peer):
        text = self.plan["text"]
        self.edit(text, EDITOR)
        run("fcitx5-remote", "-s", "mozc")
        # The first activation also starts Mozc. A name query can time out
        # while Fcitx is still waiting for that child to become ready.
        def engine():
            assert peer.poll() is None, "Input method exited during activation"
            try:
                name = run("fcitx5-remote", "-n").strip()
            except subprocess.CalledProcessError:
                return None
            return name.decode() if name == b"mozc" else None

        active_engine = until("Japanese input engine", engine)
        time.sleep(0.35)
        modules = {Path(line.split()[-1]).name for line in Path(f"/proc/{peer.pid}/maps").read_text().splitlines()
                   if "/fcitx5/" in line}
        self.emit("engine", pid=peer.pid, name=active_engine, modules=sorted(modules))
        for i, (shortcuts, pos) in enumerate([(["ctrl+Home", "End"], text.index("\n")), (["ctrl+End"], len(text))]):
            keys(*shortcuts)
            self.emit("position", keys=shortcuts, editor=self.editor(pos), rect=bounds(self.app.find(EDITOR)))
            self.frame(f"before-{i}.png")
            stroke = list("nihonn")
            for key in stroke:
                press(key)
                time.sleep(0.065)
            self.emit("preedit", keys=stroke, editor=self.editor(composing=True), labels=visible(self.app))
            self.frame(f"preedit-{i}.png")
            press("space", 2)
            self.frame(f"candidates-{i}.png")
            self.emit("candidate", keys=["space", "space"], editor=self.editor(composing=True), labels=visible(self.app))
            press("Escape", 3)
            time.sleep(0.18)
            self.emit("cancel", keys=["Escape"]*3, editor=self.editor())
            self.frame(f"cancel-{i}.png")
        for key in ["k", "a", "n", "a", "Return"]:
            press(key)
            time.sleep(0.08)
        run("fcitx5-remote", "-s", "keyboard-us")
        self.emit("commit", keys=["k", "a", "n", "a", "Return"], editor=self.editor())
        self.frame()
        press("ctrl+z")
        self.app.text(text)
        self.emit("undo", keys=["ctrl+z"], editor=self.editor())
        self.click("Create new query")
        self.app.text("")
        self.emit("other", editor=self.editor())
        self.click("Start")
        self.app.text(text)
        self.emit("return", editor=self.editor())

    def shaping(self):
        text = self.plan["text"]
        faces = json.loads(Path("../reference-faces.json").read_bytes())
        root = (Path.home() / ".local/bin/pondpilot").resolve().parent.parent
        faces["emoji"] = (root / "share/pondpilot/fonts/NotoEmoji.ttf", 0)
        try:
            for scale in self.plan["scales"]:
                if FOLDER.exists():
                    FOLDER.rename(ROOT / ("previous-" + str(scale)))
                self.emit("scale", percent=scale, measured=display_scale(scale))
                self.launch()
                self.edit(text, EDITOR)
                for i, cluster in enumerate(self.plan["clusters"]):
                    offset = text.index(cluster)
                    # The sole ZWJ sequence is last in the fixture, and every
                    # preceding stop is a base character plus optional marks.
                    steps = sum(not unicodedata.combining(c) for c in text[:offset])
                    press("ctrl+Home")
                    press("Right", steps)
                    left = self.editor(offset)
                    a, b = f"start-{scale}-{i}.png", f"end-{scale}-{i}.png"
                    self.frame(a)
                    press("Right")
                    right = self.editor(offset + len(cluster))
                    self.frame(b)
                    start, end = measured_stops(self.folder / a, self.folder / b, scale,
                                                unicodedata.bidirectional(cluster[0]) == "R")
                    point(self.device, start)
                    time.sleep(0.09)
                    clicked = self.editor()
                    # The next press begins a drag, never a double-click word selection.
                    time.sleep(0.45)
                    point(self.device, start, end)
                    time.sleep(0.15)
                    dragged = self.editor(copy=True)
                    press("Left")
                    time.sleep(0.09)
                    back = self.editor()
                    press("Right")
                    time.sleep(0.09)
                    self.emit("cluster", cluster=cluster, steps=steps, before=left, after=right,
                              start=start, end=end, clicked=clicked, dragged=dragged, back=back, forward=self.editor(),
                              reference=reference_glyph(faces, cluster, scale))
                keys("ctrl+a")
                until("all shaped SQL selected", lambda: Atspi.Text.get_n_selections(self.app.find(EDITOR)))
                self.emit("roundtrip", editor=self.editor(copy=True), pasted=paste_into_editor().decode())
                self.app.focus()
                self.frame("frame.png" if scale == 200 else f"scale-{scale}.png")
                self.quit()
        finally:
            display_scale(100)

    def drag(self, item, cancel):
        source = self.inputs / item if item else None
        title = "Desktop files"
        name = "file" if source else "text"
        args = [sys.executable, "-B", __file__, "--drag", str(source or "")]
        with desktop_peer(self.case + "-" + name, *args) as (peer, lines):
            peer_window(peer, title, 760, 520, 450, 505 if X11 else 850)

            def audit():
                return [json.loads(line) for line in lines()]

            def entry(event):
                return next((e for e in reversed(audit()) if e["event"] == event), None)

            def move(position):
                point(self.device, position, hover=True)

            def button(down):
                if X11:
                    run("xdotool", "mousedown" if down else "mouseup", "1")
                else:
                    self.device.button(down)

            row = until("GTK drag source", lambda: entry("row"))
            origin = window_origin(peer, title)
            start = [origin[0] + row["x"], origin[1] + row["y"]]
            target = [270, 320]
            self.emit("source", pid=peer.pid, origin=origin, start=start, target=target, row=row,
                      overlay=OVERLAY in visible(self.app), state=observe_state())
            move(start)
            button(True)
            try:
                # The source must have acquired its implicit button grab
                # before receiving a motion beyond GTK's drag threshold.
                pressed = until("GTK drag press", lambda: entry("pressed"))
                move([start[0] + 40, start[1]])
                begin = until("GTK drag grab", lambda: entry("begin"))
                move([target[0] + 70, target[1]])
                move(target)
                if not source:
                    time.sleep(0.4)
                self.emit("enter", pressed=pressed, begin=begin, labels=visible(self.app, OVERLAY if source else EDITOR),
                          state=observe_state())
                self.frame(name + "-enter.png")
                if cancel:
                    move([origin[0] + 40, origin[1] + 12])
                    until("hover overlay dismissed", lambda: OVERLAY not in visible(self.app))
                    self.emit("leave", labels=visible(self.app), state=observe_state())
                    self.frame(name + "-leave.png")
            finally:
                button(False)
            end = until("end of GTK drag", lambda: entry("end"))
            until("completed drag hides overlay", lambda: OVERLAY not in visible(self.app))
            self.emit("release", end=end, transfers=[e for e in audit() if e["event"] == "send"],
                      overlay=OVERLAY in visible(self.app), failed=entry("failed"))
        self.app.focus()

    def drops(self):
        kind = self.plan["kind"]
        if kind == "cancel":
            self.drag("", True)
            self.drag("test-data.csv", True)
            self.query(CATALOG)
        elif kind == "drop":
            self.drag("test-data.csv", False)
            saved = persisted("dropped source", lambda s: s["sources"])
            source = saved["sources"][0]
            self.emit("tree", labels=visible(self.app, "Toggle columns for " + source["alias"]), state=observe_state())
            self.click("Actions for " + source["alias"])
            self.click("Open in tab")
            self.record_grid("test-data.csv", lambda tab: tab["info"]["kind"] == "file")
        else:
            self.drag("test-folder", False)
            persisted("folder and children", lambda s: s["folders"] and len(s["sources"]) >= 2)
            def directory(event):
                # The painted folder label is the AT-SPI name. The full path
                # is its accessible description, to distinguish same-name rows.
                node = self.app.find(lambda n: n.endswith("   test-folder"))
                self.emit(event, label=node.get_name(), description=node.get_description(), state=observe_state(),
                          expanded=node.get_state_set().contains(Atspi.StateType.EXPANDED), labels=visible(self.app))

            node = self.app.find(lambda n: n.endswith("   test-folder"))
            if node.get_state_set().contains(Atspi.StateType.EXPANDED):
                self.click(node.get_name())
                until("folder collapsed", lambda: "Toggle columns for products" not in visible(self.app))
            directory("collapsed")
            self.click("›   test-folder")
            self.app.find("Toggle columns for products")
            self.app.find("Toggle columns for users")
            directory("tree")
        self.frame()

    def record(self):
        try:
            if FOLDER.exists():
                FOLDER.rename(ROOT / ("prior-" + self.case))
            kind = self.plan["kind"]
            if kind == "shaping":
                self.shaping()
                return
            if kind == "ime":
                with japanese() as peer:
                    self.launch()
                    self.ime(peer)
                    self.quit()
                return
            self.launch(kind == "unavailable")
            if kind in ("cancel", "drop", "folder"):
                self.drops()
            elif kind == "paste":
                self.paste()
            elif kind == "permission":
                self.permission()
            elif kind == "readstat":
                self.readstat()
            elif kind == "unavailable":
                self.unavailable()
            elif kind == "roundtrip":
                self.roundtrip()
            else:
                raise ValueError(kind)
            self.quit()
        except Exception as exc:
            traceback.print_exc()
            if self.app and self.app.process.poll() is None:
                try:
                    print("  active labels", labels(self.app)[-28:])
                except Exception as detail:
                    print("  labels unavailable", detail)
            frame = "interrupted.png" if (self.folder / "frame.png").exists() else "frame.png"
            self.emit("interrupted", reason=str(exc) or type(exc).__name__, name=frame,
                      sha256=screenshot(self.folder / frame))
            kill_apps()


def clipboard(mime):
    args = ["xclip", "-selection", "clipboard", "-out", "-target", mime] if X11 else [
        "wl-paste", "--no-newline", "--type", mime]
    return run(*args, check=False)


def editor_peer(text):
    import gi

    gi.require_version("Gtk", "3.0")
    gi.require_version("Gdk", "3.0")
    from gi.repository import Gdk, Gtk

    window = Gtk.Window(title="Desktop editor")
    window.set_default_size(540, 220)
    editor = Gtk.TextView()
    window.add(editor)
    buf = editor.get_buffer()
    buf.set_text(text)

    # wtype's virtual keyboard supplies keyvals without a hardware keymap
    # matching GTK's accelerators. Bind Ctrl+C to the editor's copy action.
    def shortcut(view, event):
        if event.keyval != Gdk.KEY_c or not event.state & Gdk.ModifierType.CONTROL_MASK:
            return False
        source = buf.get_text(*buf.get_selection_bounds(), True)
        view.emit("copy-clipboard")
        print(json.dumps(dict(editor=view.__gtype__.name, copy="ctrl+c", source=source)), flush=True)
        return True

    editor.connect("key-press-event", shortcut)
    window.show_all()
    editor.grab_focus()
    buf.select_range(*buf.get_bounds())
    Gtk.main()


def image_paste():
    import gi

    gi.require_version("Gtk", "3.0")
    gi.require_version("Gdk", "3.0")
    from gi.repository import Gdk, Gtk, GdkPixbuf

    window = Gtk.Window(title="Image viewer")
    window.set_default_size(960, 640)
    view = Gtk.Image()
    window.add(view)
    window.show_all()
    window.present()
    until("image viewer mapped", lambda: window.get_mapped() and view.get_allocated_width() > 100
          and view.get_allocated_height() > 100)
    clip = view.get_clipboard(Gdk.SELECTION_CLIPBOARD)
    pixbuf = until("paste into GTK image viewer", clip.wait_for_image)
    w, h = pixbuf.get_width(), pixbuf.get_height()
    if not pixbuf.get_has_alpha():
        pixbuf = pixbuf.add_alpha(False, 0, 0, 0)
    data = pixbuf.get_pixels()
    stride = pixbuf.get_rowstride()
    rgba = b"".join(data[y*stride:y*stride+w*4] for y in range(h))
    # A tiling compositor can allocate less than the requested window size.
    # Keep the original pasted bytes for comparison and fit the preview.
    ratio = min(1, min(960, view.get_allocated_width())/w, min(640, view.get_allocated_height())/h)
    view.set_from_pixbuf(pixbuf.scale_simple(int(w * ratio), int(h * ratio), GdkPixbuf.InterpType.BILINEAR))
    until("GTK image painted", lambda: view.get_mapped() and view.get_pixbuf() is not None and
          view.get_allocated_width() >= int(w * ratio) and view.get_allocated_height() >= int(h * ratio))
    return window, dict(viewer=view.__gtype__.name, pixels=sha(rgba), width=w, height=h)


def window_origin(peer, title):
    if X11:
        window = run("xdotool", "search", "--all", "--onlyvisible", "--pid", str(peer.pid),
                     "--name", "^" + title + "$").splitlines()[0]
        geometry = dict(line.split("=") for line in run("xdotool", "getwindowgeometry", "--shell", window)
                        .decode().splitlines())
        return [int(geometry["X"]), int(geometry["Y"])]

    def nodes(tree):
        yield tree
        for child in tree["nodes"] + tree["floating_nodes"]:
            yield from nodes(child)

    tree = json.loads(run("swaymsg", "-r", "-t", "get_tree"))
    rect = next(n["rect"] for n in nodes(tree) if n.get("pid") == peer.pid and n.get("name") == title)
    return [rect["x"], rect["y"]]


def drag_peer(name):
    # The GtkFileChooser file browser owns its selection and offers its own
    # native URI list. Only the text-only negative control sets a custom target.
    import gi

    gi.require_version("Gtk", "3.0")
    gi.require_version("Gdk", "3.0")
    from gi.repository import Gdk, Gtk, GLib

    def note(event, **details):
        print(json.dumps(dict(event=event, **details)), flush=True)

    def monitor(widget):
        widget.connect("button-press-event", lambda w, e: note("pressed", button=e.button))
        widget.connect("drag-begin", lambda w, ctx: note("begin", targets=[a.name() for a in ctx.list_targets()]))
        widget.connect_after("drag-data-get", lambda w, ctx, data, info, when: note(
            "send", target=data.get_target().name(), uris=data.get_uris() or []))
        widget.connect("drag-failed", lambda w, ctx, why: note("failed", why=why.value_nick))
        widget.connect("drag-end", lambda w, ctx: note("end", action=int(ctx.get_selected_action())))

    def children(widget):
        yield widget
        if isinstance(widget, Gtk.Container):
            for child in widget.get_children():
                yield from children(child)

    window = Gtk.Window(title="Desktop files")
    window.set_default_size(760, 520)
    window.set_decorated(False)
    box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL)
    window.add(box)
    title = Gtk.Label(label="Desktop files")
    title.set_size_request(-1, 40)
    box.pack_start(title, False, False, 0)
    if name:
        source = Path(name)
        chooser = Gtk.FileChooserWidget(action=Gtk.FileChooserAction.OPEN)
        chooser.set_current_folder(str(source.parent))
        box.pack_start(chooser, True, True, 0)

        def select():
            for tree in children(chooser):
                if not isinstance(tree, Gtk.TreeView) or not tree.get_mapped():
                    continue
                model = tree.get_model()
                if model is None:
                    continue
                for index, row in enumerate(model):
                    if not any(model.get_column_type(i).name == "gchararray" and row[i] == source.name
                               for i in range(model.get_n_columns())):
                        continue
                    path = Gtk.TreePath.new_from_indices([index])
                    tree.set_cursor(path)
                    tree.scroll_to_cell(path, None, False, 0, 0)
                    monitor(tree)
                    rect = tree.get_cell_area(path, None)
                    pt = tree.convert_bin_window_to_widget_coords(85, rect.y + rect.height // 2)
                    x, y = tree.translate_coordinates(window, *pt)
                    note("row", x=x, y=y, file=source.name, directory=source.is_dir(), widget=type(chooser).__name__)
                    return False
            return True

        GLib.timeout_add(100, select)
    else:
        text = Gtk.EventBox()
        text.add(Gtk.Label(label="Plain text"))
        box.pack_start(text, True, True, 0)
        text.drag_source_set(Gdk.ModifierType.BUTTON1_MASK, [Gtk.TargetEntry.new("text/plain", 0, 0)],
                             Gdk.DragAction.COPY)
        text.connect("drag-data-get", lambda w, ctx, data, info, when: data.set_text("Plain text", -1))
        monitor(text)
        note("row", x=240, y=180, file=None, directory=False, widget=type(text).__name__)
    window.show_all()
    Gtk.main()


def main():
    assert __debug__ and Path(os.environ["XDG_STATE_HOME"]) == FOLDER.parent
    assert Path.home() == ROOT.parent / "Offline User's 100%" and ROOT.name == MODE + "-clipboard"
    assert os.environ["AT_SPI_BUS_ADDRESS"] == "unix:path=/runtime/a11y.sock"
    assert not FOLDER.exists() and "LD_LIBRARY_PATH" not in os.environ
    headers = json.loads(REQUEST.read_bytes())[MODE]
    plan = json.loads(Path("../clipboard.json").read_bytes())
    assert list(headers) == list(plan) and plan
    SEED.write_text("SELECT 99 AS unexecuted")
    device = None if X11 else WaylandPointer()
    Atspi.init()
    Atspi.set_timeout(1000, 1500)
    SqlApp.bus = Gio.DBusConnection.new_for_address_sync(
        os.environ["AT_SPI_BUS_ADDRESS"],
        Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT | Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION,
        None, None,
    )
    try:
        for case, inputs in plan.items():
            assert headers[case]["id"] == case and re.fullmatch(r"[a-z0-9][a-z0-9.-]+", case)
            print("  observing", case, flush=True)
            Trial(headers[case], inputs, device).record()
    finally:
        kill_apps()
        SqlApp.bus.close_sync(None)
        Atspi.exit()
        if device:
            device.close()


if __name__ == "__main__":
    if sys.argv[1:2] == ["--drag"]:
        drag_peer(sys.argv[2])
    elif sys.argv[1:2] == ["--editor"]:
        editor_peer(sys.argv[2])
    else:
        main()
