#!/usr/bin/env bash
# Prints a D1 database's current Time Travel bookmark and the command that restores it.
# The deploy job runs it just before each `migrations apply`, so the log holds the exact
# pre-migration point to roll back to (docs/RUNBOOK.md, "Backup and restore", #26).
# It fails the deploy if there's no bookmark: a migration shouldn't go out without one.
#
# Usage: bash .forgejo/d1-bookmark.sh <database> [--env <name>]
set -euo pipefail

db=$1
shift

info=$(bash "$(dirname "$0")/wrangler.sh" d1 time-travel info "$db" "$@" --json)
bookmark=$("$CI_NODE" -e '
  const b = JSON.parse(process.argv[1]).bookmark;
  if (typeof b !== "string" || !/^[0-9a-f-]+$/.test(b)) throw new Error("no bookmark in: " + process.argv[1]);
  console.log(b);
' "$info")

echo "Pre-migration bookmark for $db at $(date -u +%Y-%m-%dT%H:%M:%SZ): $bookmark"
echo "To roll this database back to it (destructive, docs/RUNBOOK.md first):"
echo "  npx wrangler d1 time-travel restore $db $* --bookmark=$bookmark"
