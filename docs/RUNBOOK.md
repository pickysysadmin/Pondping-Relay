# Relay runbook

How to run the production relay, `pondping-relay` on
`https://pondping-relay.pickysysadmin.ca`. For development setup see `README.md`; for
why things are the way they are, `docs/decisions.md`.

## How a deploy happens

Every push to `main` runs `.forgejo/workflows/deploy.yml` on the Forgejo runner:

1. `npm ci`, `npm run typecheck` and `npm test`. A failure stops the run here.
2. `npm run db:migrate`: applies new files in `migrations/` to the production D1.
3. `npm run deploy`: `wrangler deploy`, which also syncs the custom domain and cron.
4. `GET /health` on the production hostname must answer.

Pull requests and other branches run only step 1 (`.forgejo/workflows/ci.yml`).

Migrations run before the new code goes out, so a migration must keep working with the
Worker version that's still live (add columns or tables, don't rename or drop them in the
same deploy).

CI migrates only the production D1. Before deploying the preview Worker, apply any new
migrations to its database too:

```sh
npx wrangler d1 migrations apply pondping-relay-preview --env preview --remote
```

## Secrets: what lives where

| Secret | Where | Used by |
|---|---|---|
| `CLOUDFLARE_API_TOKEN` | Forgejo repo → Settings → Actions → Secrets | `deploy.yml` |
| `CLOUDFLARE_ACCOUNT_ID` | Forgejo repo → Settings → Actions → Secrets | `deploy.yml` |
| `APNS_KEY` (the `.p8`) | Cloudflare Worker secret (`wrangler secret put`) | the Worker |
| `TEST_PUSH_SECRET` | Cloudflare, **preview Worker only** | `POST /v1/test-push` |

APNs credentials never go into Forgejo. Production never gets `TEST_PUSH_SECRET`.

**`TEST_PUSH_SECRET` must be 256-bit random**, made with `openssl rand -hex 32` (README,
"test pushes"), never a password you pick. `POST /v1/test-push` has no rate limit or
lockout, so the secret's length is the only thing that stops guessing. If it may have
leaked, put a new one the same way; nothing else uses it.

**Preview and production share one APNs key** (decisions.md, #14). A leaked preview
`APNS_KEY` or `TEST_PUSH_SECRET` is treated like a leaked production key: revoke and
rotate (below).

### The Cloudflare API token

Dashboard → My Profile → API Tokens → Create Token → "Edit Cloudflare Workers" template,
then:

- **Account resources:** only the account that owns the relay.
- **Zone resources:** only `pickysysadmin.ca`.
- **Add:** Account → D1 → Edit (the template has no D1 permission; needed for
  `migrations apply --remote`).
- **Remove** what the relay doesn't use: Workers KV Storage and Workers R2 Storage.

That leaves Workers Scripts (edit), Workers Routes (edit, zone), Workers Tail (read),
D1 (edit), Account Settings (read), User Details (read) and Memberships (read).

Cloudflare's docs don't say whether a custom domain also needs Zone → DNS → Edit
(it creates a DNS record and a certificate). If the first deploy fails on the custom
domain with an authorization error, add that permission to the token.

## First production deploy (once)

1. Create the token above and add both Forgejo secrets.
2. Push to `main` (or re-run the latest Deploy run). CI creates the Worker, applies
   `0001_registrations.sql` and attaches `pondping-relay.pickysysadmin.ca`.
3. Give it the APNs key. Until this is set, polls answer `200` but send nothing
   (`apns=unavailable`):

   ```sh
   npx wrangler secret put APNS_KEY < ~/path/to/AuthKey_<KEYID>.p8
   ```

4. `curl https://pondping-relay.pickysysadmin.ca/health` → `{"status":"ok","api":"v1"}`.

**Split DNS.** `pickysysadmin.ca` uses split DNS, so a new hostname (this one, the
preview's, any future one) resolves on the internet straight away but not from the Mac,
the Forgejo runner or anything else in the homelab until it's added to the local DNS. A
homelab ntfy server pointed at the relay needs that entry too. Until then, test with
`curl --doh-url https://cloudflare-dns.com/dns-query …`. The deploy's health check
already resolves that way.

## The preview Worker's data

The preview Worker runs the same daily expiry cron as production, so its registrations
are deleted 60 days after their last refresh. The cron only takes effect when the
preview is deployed (`npx wrangler deploy --env preview`); CI doesn't deploy it. To
empty its database sooner, for example after a round of testing:

```sh
npx wrangler d1 execute pondping-relay-preview --env preview --remote \
  --command "DELETE FROM registrations"
```

## Rolling back a deploy

Preferred: `git revert <bad commit>` and push. CI tests and deploys the revert like any
other change, and `main` stays the truth.

Fast path, when it can't wait for CI:

```sh
npx wrangler deployments list      # recent deployments and their version IDs
npx wrangler rollback <version-id> # omit the ID to go back one version
```

Then still revert on `main`, or the next push redeploys the bad code. A rollback only
changes code and config: **D1 isn't rolled back**. A migration that went out stays
applied, which is one more reason migrations must stay backward compatible. To undo
one, write a new migration.

## Rotating the APNs key

Apple allows two APNs keys per team, so the old key keeps working while you switch.

1. Developer portal → Keys → new key with APNs, "Sandbox & Production". Note its key ID.
2. In `wrangler.jsonc`, set `APNS_KEY_ID` to the new ID **in both places** (top level and
   `env.preview`). Commit and push, and wait for the Deploy run to finish.
3. Right after it finishes, put the new `.p8`:

   ```sh
   npx wrangler secret put APNS_KEY < AuthKey_<NEWKEYID>.p8
   npx wrangler secret put APNS_KEY --env preview < AuthKey_<NEWKEYID>.p8
   npx wrangler deploy --env preview   # preview isn't deployed by CI
   ```

   Between steps 2 and 3 the key ID and the key don't match, and APNs rejects pushes
   (`403 InvalidProviderToken`). Do it at a quiet time and keep the gap short. Missed
   pushes aren't retried, but the app still fetches those messages on its next refresh.
4. Send a test push from the preview Worker (README, "test pushes"), then revoke the old
   key in the portal. Delete the `.p8` from your downloads.

If the key leaked, revoke it first and accept the outage until the new one is in.

## Viewing logs

Workers Logs (stored logs) is **off** and stays off: stored invocation logs would keep
the request path, which is the topic hash (`docs/PRIVACY.md`). For live debugging:

```sh
npx wrangler tail --format pretty
npx wrangler tail --format pretty --status error   # only failures
```

`tail` streams live and stores nothing. In `--format json` each event also carries the
request headers, including the caller's IP (`CF-Connecting-IP`), so don't use the JSON
format or save tail output to a file. The relay's own `console.log` lines contain only
counts and outcomes, never tokens, hashes or IPs.

A poll logs `poll: devices=… sent=… failed=… invalid=… notForTopic=… held=…`. Lines
with `sent=0` and `held` equal to `devices` mean every push got `400
DeviceTokenNotForTopic`: `APNS_TOPIC` in `wrangler.jsonc` doesn't match the app's bundle
ID (`ca.pickysysadmin.Pondping`). The relay keeps those registrations rather than
deleting them (#13), so fixing the var and redeploying is enough.

Request counts and errors over time are in the dashboard: Workers & Pages →
`pondping-relay` → Metrics. Those are aggregate and fine to look at.

## Free-plan limits

The relay is on the **Workers Free** plan through the App Store launch and moves to
Workers Paid at 750 downloads (eric/Pondping#20, "Every message costs a request").

| Limit (Free) | Value | What happens |
|---|---|---|
| Requests | 100,000 per day, reset at 00:00 UTC | Further requests fail with **Error 1027** until the reset |
| CPU time | 10 ms per request | The request fails |
| Subrequests (APNs) | 50 per invocation | Covered by the push budget in `src/core/limits.ts` |
| D1 rows written | 100,000 per day | **Every** D1 query fails until the reset, reads too, so no pushes. Registrations are capped at 50,000 a day to prevent it (#10) |
| D1 rows read | 5 million per day | Every D1 query fails until the reset, writes too. Registrations are capped at 400,000 reads a day, and a poll reads at most about 41 rows (#16) |

**Registration budget (#10, #16).** `PUT`/`DELETE /v1/registrations` answer
`503 over_capacity` once registrations have used their 50,000 estimated rows written or
400,000 rows read for the UTC day. Existing devices keep getting pushes. To see today's
counts (`rows` is writes, `reads` is reads):
`npx wrangler d1 execute pondping-relay --remote --command "SELECT * FROM write_budget"`
(day = Unix time / 86400). D1's own usage isn't on the Worker's Metrics page: see
Storage & Databases → D1 → `pondping-relay` → Metrics, or
`npx wrangler d1 info pondping-relay` (`rows_written_24h`, `rows_read_24h`). If
legitimate traffic hits it, compare with the dashboard's
D1 rows written and read, and on Workers Paid raise `REGISTRATION_WRITE_BUDGET_PER_DAY`
and `REGISTRATION_READ_BUDGET_PER_DAY` in `src/core/limits.ts`.

ntfy sends one request per message on every topic of every server pointed at the relay,
whether or not a Pondping device subscribes, and rejected requests (429) still count.
So one busy or runaway server can use up the day for everyone. Watch Metrics; a steady
climb toward 100k a day means it's time to upgrade.

### Upgrading to Workers Paid ($5/month)

1. Dashboard → Workers & Pages → Plans → Workers Paid.
2. Set a spending limit / billing notification so a runaway server can't run up a bill.
3. Raise the per-message push limits (eric/Pondping-Relay#7), and the registration
   write and read budgets (#10, #16).

Paid includes 10 million requests a month, then $0.30 per million, and 30 s of CPU per
request. The Error 1027 cutoff no longer applies.
