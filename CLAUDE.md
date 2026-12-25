# Pondping Relay

The push relay for [Pondping](https://git.pickysysadmin.ca/eric/Pondping), an ntfy client
for iPhone, iPad and Mac. It's a Cloudflare Worker with D1. A self-hosted ntfy server uses
it as its `upstream-base-url`: ntfy sends an empty poll request for a topic hash, and the
relay sends an APNs alert to the devices registered for that hash, which then fetch the
message from the ntfy server themselves.

## Principles

1. **Privacy first: the relay is content-blind.** It never receives message content. It
   sees only the topic hash, the message (poll) ID, timing and the device token. Never log
   or store anything beyond what `docs/API.md` and `docs/PRIVACY.md` describe, and never
   log IP addresses. If a change would make the relay store or see anything new, stop and
   ask.
2. **Portable: Cloudflare is the host, not a dependency.** The relay must stay movable to
   a self-hosted runtime (Node or Bun, with SQLite) in case Cloudflare's costs or terms
   stop working.
   - Keep the core logic (routing, validation, hash→token lookup, APNs payload and JWT)
     in plain TypeScript that uses only web-standard APIs. Reach Cloudflare-specific
     services only through small interfaces: **storage** (D1), **rate limiter** (Workers
     Rate Limiting) and **APNs sender**. Each has a Cloudflare implementation and a test
     stub. A self-hosted build would add one more implementation, not a rewrite.
   - Keep the schema plain SQLite in `migrations/`, so `wrangler d1 export` loads straight
     into SQLite.
   - Self-hosted **workerd won't work**: it has the same APNs HTTP/2 problem as
     `wrangler dev` (workerd issue 4841). That's why the interfaces matter.
   - **The public hostname is part of the contract.** Every ntfy admin hard-codes it in
     `upstream-base-url`, so the relay is served on a domain Eric controls
     (`pondping-relay.pickysysadmin.ca`) and never on `*.workers.dev`. A move off
     Cloudflare is then a DNS change.
   - If a change would tie the core to Cloudflare (for example Durable Objects, KV or
     Queues used outside an interface), stop and ask.

## Test and deploy

- `npm test` runs Vitest in workerd via `@cloudflare/vitest-plugin`, and
  `npm run typecheck` runs `tsc --noEmit`. Both must be green before a commit.
- `npm run dev` serves locally on :8787. It can't reach APNs (workerd 4841), so APNs is
  tested from a deployed preview (#3).
- `npm run types` regenerates `worker-configuration.d.ts` after a binding change. Commit
  the result.
- Deploys go through Forgejo Actions from #5 on. Each push to `main` migrates and deploys
  the preview Worker, runs an APNs smoke test against it, then migrates and deploys
  production (#17). A failure on preview stops the run before production. Setup for newcomers is in `README.md`, and decisions are in
  `docs/decisions.md`.

## How the work is tracked (two repos)

The overall plan lives in the **app repo**, but the relay's work lives **here**:

- **Roadmap / tracking issue:** eric/Pondping#20
  (https://git.pickysysadmin.ca/eric/Pondping/issues/20). It lists every issue for both
  repos in order, and its **Decisions** section (especially "Push architecture" and
  "Relay deployment") is binding for every session here. Deviate only with a recorded
  reason in `docs/`.
- **Relay issues (milestone R1 Relay v1):** this repo's #1–#5, worked in order. #6 is
  post-v1 (R2). In #20 they appear as `eric/Pondping-Relay#N`.
- The app's eric/Pondping#12 implements against this repo's `docs/API.md`, so the API
  contract is shared: a change to it must be reflected in the affected app issue
  (#12 or #13) too, because that session reads its own issue, not this repo.
- The app repo is checked out at `~/Documents/Gitrepos/Pondping`. Its `CLAUDE.md` and
  `docs/notes/` are useful background, but don't change it from a relay session except
  to tick #20 or to add a finding to a later app issue.

## GitHub mirror

https://github.com/pickysysadmin/Pondping-Relay is a public, read-only mirror (since
2026-12-25). Forgejo is the main repository, and it's private.

- **Every push to `main` is public right away.** Never put secrets, or details of a
  security problem that isn't fixed and deployed yet, in a commit, its message or a doc.
- Only `main` is mirrored (the push mirror's branch filter), so other branches stay
  private. Keep the filter: SECURITY.md promises that fixes are worked on in private.
- **Never merge or push on GitHub.** The mirror overwrites it. Public bug reports and pull
  requests arrive there. Read an outside pull request before pushing it to Forgejo, since
  CI then runs its code on the homelab runner. Merge it here.
- Issue numbers in commits and docs (`#17`) mean Forgejo issues, not GitHub ones.
- If GitHub falls behind, look at `last_error` in
  `gt api repos/eric/Pondping-Relay/push_mirrors`. An expired GitHub token is the likely
  cause.

## Issues and `gt`

Issues are on Forgejo at `git.pickysysadmin.ca`, which is also the git remote. It isn't
GitHub, so `gh` doesn't work. Use the `gt` CLI (gitea-cli 2.x; it replaced `tea`, which
is gone). It's logged in and picks the repo up from the remote. Its subcommand is
singular (`gt issue`, not `issues`); check `gt issue <sub> --help` before using a new one.

- In this repo, `gt issue view <n>` and `gt issue list --state all` act on
  **Pondping-Relay**. For the app repo add `-R eric/Pondping`, e.g.
  `gt issue view 20 -R eric/Pondping`.
- `gt issue close <n>` closes an issue. Run `gt` writes in a call of their own, not
  chained with `git`, so the permission rule matches.
- `gt issue create --title ... --body-file body.md` creates one. `--dry-run` shows the
  request without sending it.
- `gt issue view <n>` renders markdown. For the raw body use
  `gt issue view 20 -R eric/Pondping --json body -q .body`.
- **Ticking a box in #20:** fetch the raw body as above, change
  `- [ ] eric/Pondping-Relay#<n>` to `- [x] eric/Pondping-Relay#<n>` and nothing else,
  write it to a scratch file, then
  `gt issue edit 20 -R eric/Pondping --body-file <file>`. Re-read #20 afterwards
  to confirm only that line changed.

## Session workflow

Work **one issue per session**.

1. Read this file, `docs/`, the issue (`gt issue view <n>`), and the **Decisions** in
   eric/Pondping#20.
2. Check that the issue's **Depends on** issues are closed. If one isn't, stop and say so.
3. Do the work in the issue's **Scope**, and meet its **Acceptance criteria**.
4. At the end, `npm test` (Vitest, workers pool) and `npx tsc --noEmit` must be green.
5. Record decisions in `docs/`. A finding that changes future work also goes into the
   affected later issue (in this repo, or in the app repo for #12/#13).
6. Commit with a message that references the issue, for example
   `Scaffold the relay and API contract (#1)`, then push to `origin main`. Keep one
   commit per issue, so a bad one can be reverted on its own.
7. Close the issue with `gt issue close <n>` and tick it in eric/Pondping#20.

## Machine

It's a fanless MacBook Air. Don't run test suites in parallel or back to back in watch
mode; run `npm test` once and read the summary.

<!-- #1 extends this file with the stack, layout, testing and deploy details. -->
