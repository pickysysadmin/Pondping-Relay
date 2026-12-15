#!/usr/bin/env bash
# Runs wrangler in the deploy job's steps that hold the Cloudflare token. It runs the
# wrangler-only install in .forgejo/deploy, which has no test-only package in it, with the
# Node that setup-node.sh installed, by absolute path. Not through `npm run` or `npx`:
# those put node_modules/.bin ahead of PATH, where a dependency's `node` or `wrangler`
# bin could take over the step (docs/decisions.md, #27).
#
# Usage: bash .forgejo/wrangler.sh <wrangler arguments>
set -euo pipefail

: "${CI_NODE:?CI_NODE is not set: run .forgejo/setup-node.sh first}"
here=$(cd "$(dirname "$0")" && pwd)
exec "$CI_NODE" "$here/deploy/node_modules/wrangler/bin/wrangler.js" "$@"
