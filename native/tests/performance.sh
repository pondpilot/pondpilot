#!/usr/bin/env bash
# Build the performance probes inside workspace.sh's private application tree.
set -euo pipefail
for cmd in fuse2fs fusermount3 mkfs.ext4 findmnt pkg-config; do
    command -v "$cmd" >/dev/null || { echo "Missing performance test dependency $cmd" >&2; exit 1; }
done
[[ -w /dev/fuse ]] || { echo 'The ENOSPC test needs a user-accessible /dev/fuse' >&2; exit 1; }
cc=${POND_CC:-${BLOOD_CC:-clang}}
flags=(-std=c23 -Wall -Wextra -Werror -O2)
pkg-config --print-errors --exists atk wayland-client
read -r -a atk <<<"$(pkg-config --cflags --libs atk)"
read -r -a wayland <<<"$(pkg-config --cflags --libs wayland-client)"
"$cc" "${flags[@]}" -fPIC -shared tests/performance.c "${atk[@]}" -ldl -o "$1/frames.so"
"$cc" "${flags[@]}" tests/desktop-pointer.c "${wayland[@]}" -o "$1/pointer"
printf '%s\n' "$(uname -srmo)" "$(awk -F ' : |\t: ' '/^model name/ {print $NF; exit}' /proc/cpuinfo)"
printf '%s CPUs, %s MiB RAM, 1/5/15 min load %s\n' "$(getconf _NPROCESSORS_ONLN)" \
    "$(awk '/^MemTotal:/ {print int($2/1024)}' /proc/meminfo)" "$(cut -d' ' -f1-3 /proc/loadavg)"
echo "Storage $(stat -f -c %T "$TMPDIR"), virtual display 1400x930, LP_NUM_THREADS=4"
grep '^Cpus_allowed_list:' /proc/self/status
if [[ -L $1/pondpilot ]]; then
    # The standalone C benchmark links the development bridge. An installed
    # measurement must use only the engine shipped with the archive.
    exit 0
fi
bash tests/duck-benchmark.sh | tee "$1/engine.txt"
uv run --offline --no-project --python /usr/bin/python3 python - "$1/engine.txt" <<'PY'
from pathlib import Path
import sys

metrics = dict(field.split("=") for field in Path(sys.argv[1]).read_text().split() if "=" in field)
assert int(metrics["rows"]) == 5_000_000 and int(metrics["cancellations"]) == 80, metrics
for name, limit in {
    "open_ms": 1000, "first_page_ms": 1000, "result_ms": 10000, "last_page_ms": 100,
    "browse_first_ms": 500, "browse_late_ms": 100, "browse_sort_ms": 60, "browse_next_ms": 60, "browse_deep_ms": 1500,
    "browse_total_ms": 60, "browse_search_ms": 4000, "browse_found_ms": 60,
    "allocated_spill_mib": 300, "p95_ms": 250, "peak_rss_mib": 600,
}.items():
    assert 0 < float(metrics[name]) < limit, f"Engine {name}={metrics[name]} outside (0,{limit})"
PY
