# Pondping Relay

The push relay for [Pondping](https://git.pickysysadmin.ca/eric/Pondping), an ntfy client
for iPhone, iPad and Mac. A self-hosted ntfy server points its `upstream-base-url` here.
For every message, ntfy sends the relay an empty request naming a topic hash, and the
relay sends an APNs push to the devices registered for that hash. The app then fetches
the message from the ntfy server itself, so **the relay never sees message content**.

- [docs/API.md](docs/API.md): the contract between ntfy, the relay and the app
- [docs/PRIVACY.md](docs/PRIVACY.md): what's stored, for how long, and who can see what
- [docs/decisions.md](docs/decisions.md): why things are the way they are
- Roadmap: [eric/Pondping#20](https://git.pickysysadmin.ca/eric/Pondping/issues/20)

## For ntfy server admins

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
| `npm run deploy` | Deploys to Cloudflare. CI does this from #5 on, so you normally won't run it yourself. |

Try it locally:

```sh
npm run dev
curl -i http://localhost:8787/health
```

### APNs doesn't work locally

APNs needs HTTP/2, which `wrangler dev` (workerd) can't send
([workerd#4841](https://github.com/cloudflare/workerd/issues/4841)). Deployed Workers can.
That's why APNs sending sits behind an interface that tests replace with a stub. Real
pushes are tested against the APNs sandbox from a deployed preview (#3).

### Layout

```
src/index.ts         Cloudflare entry point: adapts the runtime to the core
src/core/            Plain TypeScript: router, validation, APNs payload, ports
src/cloudflare/      Cloudflare implementations of the ports (from #2)
migrations/          Plain-SQLite D1 migrations (from #2)
test/                Vitest tests, run in workerd
docs/                API contract, privacy, decisions
```
