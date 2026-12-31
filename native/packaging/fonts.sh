#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
source packaging/fetch.sh

# The Linux renderer uses scalable outlines for emoji.
font=https://raw.githubusercontent.com/google/fonts/8b0a1d0f5983c89bc2b93f1b5fb55f9e252744b5/ofl/notoemoji
fetch_checked "$font/NotoEmoji%5Bwght%5D.ttf" \
    de6c18832938afc99caf132b39d6a30a19bac7f2e812e28db2535b4608d27551 .blood/fonts/NotoEmoji.ttf
fetch_checked "$font/OFL.txt" \
    500bb1ccf43df7bbb522112f9133a52b16e1c35e809632f5d8609b179152de5b .blood/fonts/OFL.txt
