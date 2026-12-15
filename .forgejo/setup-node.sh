#!/usr/bin/env bash
# Installs the pinned Node for CI and puts it on PATH for the later steps, and its absolute
# path in CI_NODE for .forgejo/wrangler.sh (#27). It replaces
# actions/setup-node, whose post step would run after `npm test` with the job token, from
# files and a Node binary that test code could rewrite (docs/decisions.md, #22).
#
# To update: take the version and the linux-x64.tar.gz line from
# https://nodejs.org/dist/<version>/SHASUMS256.txt after checking that file's signature
# (docs/RUNBOOK.md), and change both values below.
set -euo pipefail

version=v22.24.0
sha256=041b90ba23e6cdf953295aa9eb437e4eba1e161eb492d52b63c1860ae428a463

name="node-$version-linux-x64"
base="${RUNNER_TEMP:-/tmp}"
archive="$base/$name.tar.gz"

curl -fsSL --proto '=https' --tlsv1.2 --retry 3 -o "$archive" \
  "https://nodejs.org/dist/$version/$name.tar.gz"
echo "$sha256  $archive" | sha256sum --check --strict --quiet
tar -xzf "$archive" -C "$base"
rm "$archive"

test "$("$base/$name/bin/node" --version)" = "$version"
echo "$base/$name/bin" >> "$GITHUB_PATH"
echo "CI_NODE=$base/$name/bin/node" >> "$GITHUB_ENV"
echo "Node $version from $base/$name"
