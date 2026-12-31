#!/usr/bin/env bash
# Install what it takes to build the Linux package on Ubuntu 24.04. A release
# is built there and not on a newer system, because the program needs at least
# the C library it was linked with.
set -euo pipefail
. /etc/os-release
[[ $ID == ubuntu && $VERSION_ID == 24.04 && $(uname -m) == x86_64 ]] || { echo 'Expected Ubuntu 24.04 on x86-64' >&2; exit 1; }
[[ $# == 1 ]] || { echo 'Usage: bash packaging/ubuntu.sh /path/for/tools' >&2; exit 2; }
sudo=()
[[ $(id -u) == 0 ]] || sudo=(sudo)
"${sudo[@]}" apt-get update -q
DEBIAN_FRONTEND=noninteractive "${sudo[@]}" apt-get install -qy --no-install-recommends \
    ca-certificates clang-19 cmake curl desktop-file-utils fonts-dejavu-core git libarchive-dev \
    libatk-bridge2.0-dev libatk1.0-dev libdbus-1-dev libexpat1-dev libfontconfig-dev libfreetype-dev \
    libglib2.0-dev libharfbuzz-dev libpango1.0-dev librsvg2-bin libwayland-dev libxcb-imdkit-dev libxcb-randr0-dev \
    libxcb1-dev libxkbcommon-dev lld-19 make patch pkg-config python3 unzip wayland-protocols xz-utils zlib1g-dev

mkdir -p "$1/bin" "$1/downloads"
root=$(realpath "$1")
cd "$(dirname "$0")/.."
source packaging/fetch.sh
fetch_checked https://github.com/anomalyco/blood/releases/download/v0.0.23/blood-0.0.23-linux-x86_64.tar.gz \
    22bc7b4896607dfc0d69dab91db54416b94367b81646e77d12054f682866ec9a "$root/downloads/blood.tar.gz"
fetch_checked https://github.com/casey/just/releases/download/1.59.0/just-1.59.0-x86_64-unknown-linux-musl.tar.gz \
    409044617b6f06517c1035e55ca38c8c856ff8b650e41bc2aa1ef82d5903a23e "$root/downloads/just.tar.gz"
mkdir -p "$root/blood"
tar -xzf "$root/downloads/blood.tar.gz" -C "$root/blood"
tar -xzf "$root/downloads/just.tar.gz" -C "$root/bin" just
ln -sfn ../blood/blood "$root/bin/blood"
for tool in clang clang++ ld.lld; do ln -sfn "$(command -v "$tool-19")" "$root/bin/$tool"; done
"$root/bin/blood" --version
"$root/bin/clang" --version | head -n 1
echo "Add $root/bin to PATH."
