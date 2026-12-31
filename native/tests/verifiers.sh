#!/usr/bin/env bash
# Test the verifiers against the web app that the desktop app was reviewed with.
# They compare menus, settings and tests of both apps, so without a fixed
# revision each new web feature would break them. Move web-revision once the
# desktop app and its procedures cover the changes since then.
set -euo pipefail
cd "$(dirname "$0")/../.."
root=$PWD
revision=$(< native/tests/web-revision)
work=$(mktemp -d "${TMPDIR:-/tmp}/pondpilot-verifiers.XXXXXXXX")
trap 'git worktree remove --force "$work/tree" 2>/dev/null || :; rm -rf "$work"' EXIT

# The reviewed DuckDB 2.0 commit is not in main, because its pull request was
# squashed. A fresh clone only gets it from that pull request.
duckdb=$(sed -n "s/^export const duckdb = '\(.*\)';$/\1/p" native/tests/coverage/source.mjs)
git cat-file -e "$duckdb^{commit}" 2>/dev/null ||
    git fetch --quiet --no-tags https://github.com/pondpilot/pondpilot.git refs/pull/353/head
git cat-file -e "$duckdb^{commit}"

git worktree add --quiet --detach "$work/tree" "$revision"
rm -rf "$work/tree/native"
git ls-files -z --cached --others --exclude-standard native |
    while IFS= read -rd '' file; do if [[ -e $file || -L $file ]]; then printf '%s\0' "$file"; fi; done |
    tar --null -T - -cf - | tar -xf - -C "$work/tree"
ln -s "$root/node_modules" "$work/tree/node_modules"
cd "$work/tree"
node --test native/tests/parity.test.mjs native/tests/coverage/*.test.mjs
