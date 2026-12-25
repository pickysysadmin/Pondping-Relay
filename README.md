# Pondping Relay

The push relay for [Pondping](https://pondping.pickysysadmin.ca/), an ntfy client
for iPhone, iPad and Mac. A self-hosted ntfy server points its `upstream-base-url` here.
For every message, ntfy sends the relay an empty request naming a topic hash, and the
relay sends an APNs push to the devices registered for that hash. The app then fetches
the message from the ntfy server itself, so **the relay never sees message content**.

- [docs/API.md](docs/API.md): the contract between ntfy, the relay and the app
- [docs/PRIVACY.md](docs/PRIVACY.md): what's stored, for how long, and who can see what
- [docs/decisions.md](docs/decisions.md): why things are the way they are
- [docs/RUNBOOK.md](docs/RUNBOOK.md): deploys, rollback, secrets, APNs key rotation, logs, plan limits

## For ntfy server admins

The hosted relay is free and run by one person in their spare time, on a best-effort
basis: there's no uptime guarantee. If it's down, instant pushes stop, but your messages
stay on your ntfy server and the app can still fetch them.

In `server.yml`:

```yaml
base-url: "https://ntfy.example.com"   # must match the URL your users subscribe with
upstream-base-url: "https://pondping-relay.pickysysadmin.ca"
```

This replaces ntfy.sh as the upstream, so on this server the official ntfy iOS app stops
getting instant pushes (see eric/Pondping-Relay#6).

## Development

It's a TypeScript [Cloudflare Worker](https://developers.cloudflare.com/workers/) with a
[D1](https://developers.cloudflare.com/d1/) (SQLite) database. The core under
`src/core/` is plain TypeScript, so the relay can move to Node or Bun later.

### First-time setup

Install Node 22 or newer, then:

```sh
npm install                 # installs wrangler, vitest and typescript locally
npx wrangler login          # opens a browser to authorize your Cloudflare account
```

You don't need a Cloudflare account to run the tests or `npm run dev`.

Create the production database once, and paste the `database_id` it prints into
`wrangler.jsonc`:

```sh
npx wrangler d1 create pondping-relay
```

### Everyday commands

| Command | What it does |
|---|---|
| `npm test` | Runs the Vitest suite inside the Workers runtime (workerd), with a local D1. |
| `npm run typecheck` | `tsc --noEmit`. |
| `npm run dev` | Serves the Worker locally at `http://localhost:8787`, with a local D1 and local rate limiters. |
| `npm run types` | Regenerates `worker-configuration.d.ts`. Run it after changing bindings in `wrangler.jsonc`, and commit the result. |
| `npm run db:migrate:local` | Applies `migrations/` to the local D1 used by `npm run dev`. |
| `npm run db:migrate` | Applies `migrations/` to the production D1. |
| `npm run deploy` | Deploys to Cloudflare. CI does this on every push to `main`, so you normally won't run it yourself. |

Try it locally:

```sh
npm run dev
curl -i http://localhost:8787/health
```

### CI/CD

Forgejo Actions (`.forgejo/workflows/`) type-checks and tests every pull request and
branch. A push to `main` runs the tests, then applies D1 migrations and deploys
production. Before production, it migrates and deploys the preview Worker and sends it an
APNs smoke test; a failing test or a failure on preview stops the deploy. The repo needs
the `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` and `TEST_PUSH_SECRET` Actions
secrets; how to create the token is in [docs/RUNBOOK.md](docs/RUNBOOK.md).

### APNs doesn't work locally

APNs needs HTTP/2, which `wrangler dev` (workerd) can't send
([workerd#4841](https://github.com/cloudflare/workerd/issues/4841)). Deployed Workers can.
That's why APNs sending sits behind an interface that tests replace with a stub. Real
pushes are tested from the preview Worker below.

### The preview Worker and test pushes

`pondping-relay-preview` (`env.preview` in `wrangler.jsonc`) is a second Worker on
`https://pondping-relay-preview.pickysysadmin.ca`, with its own D1 and the same daily expiry cron. It's the
only Worker with `TEST_PUSH_SECRET`, which turns on `POST /v1/test-push` (docs/API.md).
CI deploys it on every push to `main`, before production (#17).

One-time setup, after creating the APNs key in the Developer portal (Keys → APNs,
"Sandbox & Production"; put its key ID in `APNS_KEY_ID` in both places in
`wrangler.jsonc`):

```sh
npx wrangler d1 create pondping-relay-preview   # paste the id into env.preview
npx wrangler d1 migrations apply pondping-relay-preview --env preview --remote
npx wrangler deploy --env preview
npx wrangler secret put APNS_KEY --env preview < ~/Downloads/AuthKey_<KEYID>.p8
```

Then make `TEST_PUSH_SECRET` and put it on the preview Worker **and** in the Forgejo
repo's Actions secrets (docs/RUNBOOK.md, "Secrets: what lives where").

`wrangler secret put` takes the secret's *name*; the value comes from stdin. Production
gets `APNS_KEY` the same way without `--env preview`, and never gets `TEST_PUSH_SECRET`.
Keep the `.p8` out of the repo (`.gitignore` covers `*.p8`).

Send a push to a development build's token:

```sh
curl -s https://pondping-relay-preview.pickysysadmin.ca/v1/test-push \
  -H "Authorization: Bearer $TEST_PUSH_SECRET" \
  -d '{"token":"<device token hex>","env":"sandbox"}'
```

`{"result":{"kind":"sent"}}` means APNs accepted it. A debug build from Xcode has a
`sandbox` token; TestFlight and App Store builds have `production` tokens.

### Layout

```
src/index.ts         Cloudflare entry point: adapts the runtime to the core
src/core/            Plain TypeScript: router, validation, APNs payload, JWT and sender, ports
src/cloudflare/      Cloudflare implementations of the ports (from #2)
migrations/          Plain-SQLite D1 migrations (from #2)
test/                Vitest tests, run in workerd
docs/                API contract, privacy, decisions, runbook
.forgejo/workflows/  CI (tests) and deploy
```

## Contributing, security and license

- Bug reports, ideas and pull requests are welcome. Please read
  [CONTRIBUTING.md](CONTRIBUTING.md) first.
- Report security problems privately, as described in [SECURITY.md](SECURITY.md).
  [THREAT-MODEL.md](THREAT-MODEL.md) lists the risks already known and accepted.
- Pondping Relay is free software, licensed under the GNU General Public License,
  version 3 or (at your option) any later version. See [LICENSE](LICENSE). The license
  doesn't cover the Pondping name or logo.

If this relay was useful, you can [buy me a coffee](https://buymeacoffee.com/pickysysadmin).
