"""Run the existing connector fixtures against the matching Windows PE."""

from http.server import ThreadingHTTPServer
import os
from pathlib import Path
import sys
import tempfile

import remote


work = Path(os.environ["WORK"])


class Catalog(remote.Server):
    def log_request(self, code="-", size="-"):
        if code in (200, 206) and self.path == "/service.duckdb":
            (work / "catalog-read").touch()


# A separate process serves a real mutable catalog for the installed UI test.
if sys.argv[1:] == ["--serve"]:
    with ThreadingHTTPServer(("127.0.0.1", 0), Catalog) as server:
        server.catalog = {}
        server.files = {"/service.duckdb": Path("service.duckdb")}
        server.seen = set()
        (work / "catalog-port").write_text(str(server.server_port))
        server.serve_forever()
    sys.exit()

# remote.run creates a bare process environment for each fixture. Keep the
# Linux plug-in path in the CLI only. Wine finds the actual DLLs by its PE.
variables = [
    "DISPLAY", "XAUTHORITY", "WINEPREFIX", "WINEDEBUG", "WINEDLLOVERRIDES",
    "XDG_RUNTIME_DIR", "XDG_DATA_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME",
    "HOME", "USER", "LANG", "LC_ALL", "VK_DRIVER_FILES", "LIBGL_ALWAYS_SOFTWARE",
]
runner = [
    "/usr/bin/env", "-u", "POND_DUCKDB_EXTENSIONS",
    *(f"{key}={os.environ[key]}" for key in variables),
    "/usr/bin/wine", str(work / "checks" / "remote.exe"),
]
with tempfile.TemporaryDirectory(prefix="loopback-", dir=work) as folder:
    remote.run(Path(folder), runner=runner)
