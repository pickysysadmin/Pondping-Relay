#!/usr/bin/env bash
# Fails if the deploy job's wrangler (.forgejo/deploy) differs from the one the tests run
# with (the root package-lock.json), or if the deploy install lists anything but wrangler.
# So updating wrangler in one place and not the other fails CI, not the deploy (#27).
set -euo pipefail

node -e '
  const root = require("./package-lock.json").packages["node_modules/wrangler"].version;
  const lock = require("./.forgejo/deploy/package-lock.json").packages;
  const deploy = lock["node_modules/wrangler"].version;
  const deps = require("./.forgejo/deploy/package.json").dependencies;
  const names = Object.keys(deps).join(",");
  if (names !== "wrangler" || lock[""].dependencies === undefined ||
      Object.keys(lock[""].dependencies).join(",") !== "wrangler")
    throw new Error(`.forgejo/deploy must depend on wrangler only, not ${names}`);
  if (deps.wrangler !== root || deploy !== root)
    throw new Error(`wrangler is ${root} in package-lock.json but ${deps.wrangler} ` +
      `(lock: ${deploy}) in .forgejo/deploy. Update both (docs/RUNBOOK.md).`);
  console.log(`wrangler ${root} in both installs`);
'
