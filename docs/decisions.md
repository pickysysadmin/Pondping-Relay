# Relay decisions

Decisions made while building the relay, with the reason for each. The binding plan is
the **Decisions** section of eric/Pondping#20. Anything here that departs from it says why.

## #1 Scaffold (2026-11-28)

- **No router framework.** The relay has four routes, and a 50-line table router in
  `src/core/router.ts` covers them without a dependency. Hono would add nothing here.
- **`@cloudflare/vitest-plugin` instead of `@cloudflare/vitest-pool-workers`.** The issue
  names the pool package, but it's deprecated and renamed; the plugin is the same thing
  and supports Vitest 5. Config: `cloudflareTest()` in `vitest.config.ts`.
- **Tests call the Worker through `exports.default.fetch`** from `cloudflare:workers`
  (the replacement for the deprecated `SELF`).
- **Types come from `wrangler types`**, not `@cloudflare/workers-types`.
  `worker-configuration.d.ts` is committed so `tsc` works on a fresh clone and in CI. Run
  `npm run types` after changing bindings.
- **Ports are declared up front** in `src/core/ports.ts` (Storage, RateLimiter,
  ApnsSender), so #2–#4 implement against a fixed shape. Nothing implements them yet.
- **Unbuilt routes answer `501 not_implemented`** instead of a fake `200`, so a premature
  deploy fails loudly.
- **Workers Logs off** (`observability.enabled: false`): invocation logs would store the
  request path, which is the topic hash. See PRIVACY.md.
- **`workers_dev` and `preview_urls` off.** The relay is only served on its own domain
  (CLAUDE.md, "Portable"). The custom-domain route comes in #5.
- **Three rate-limit bindings** (`POLL_HASH_LIMITER`, `POLL_IP_LIMITER`,
  `REGISTRATION_IP_LIMITER`) with provisional limits. #2 and #4 tune them, and update the
  Limits table in API.md.
- **`database_id` is a placeholder** until `wrangler d1 create pondping-relay` is run
  with Eric's account (README). Tests and `wrangler dev` don't need it.
- **The contract was checked against ntfy's source** (`server/server.go`
  `forwardPollRequest`, `model/model.go`, `util/util.go`, `cmd/serve.go`, main branch,
  2026-11-28):
  - It sends `POST <upstream>/<sha256hex(base-url + "/" + topic)>` with an empty body,
    `X-Poll-ID`, `User-Agent: ntfy/<ver>` and an optional `Authorization: Bearer`, with
    a 10 s timeout, and treats any non-200 as a failure.
  - Message IDs are 12 characters from `[A-Za-z0-9]`.
  - `base-url` has its trailing `/` stripped and is required whenever
    `upstream-base-url` is set.
- **Token length is 64–200 hex characters**, not exactly 64, because Apple says not to
  hard-code the token's length.

## #2 Device registration (2026-11-28)

- **Handlers get a context** (`src/core/context.ts`): storage, rate limiter, clock and the
  client IP. `src/index.ts` builds it from `env` and `CF-Connecting-IP`. A self-hosted
  build fills the same context from its socket address and SQLite.
- **The replace is one D1 batch** of `DELETE … WHERE token` plus a single
  `INSERT … SELECT … FROM json_each(?)`. A D1 batch is one transaction. One statement for
  all hashes, because a multi-row `VALUES` list would pass D1's 100 bound parameters per
  statement at 20 rows. `json_each` is plain SQLite, so the SQL carries over.
- **An empty `hashes` array goes through the same replace**, which just deletes, so `PUT`
  with `[]` and `DELETE` behave alike, as API.md says.
- **The schema adds `NOT NULL` and `CHECK` constraints** on `env` and `platform` to the
  columns the issue lists. No other columns, and no index on `updated_at`: the daily
  expiry scans the table once a day, which is cheaper than maintaining an index on
  every write.
- **The rate limit is checked before the body is read**, so a rate-limited caller costs
  no parsing. The body is read with a 32 KiB cap while streaming, as well as by
  `Content-Length`, so a body without a length can't be buffered whole.
- **The registration limit stays at 10 calls per minute per IP**, with `Retry-After: 60`
  (the limiter's period). The app calls `PUT` on launch and on subscription changes, so
  one device needs far less. Two caveats, noted for later:
  - Devices behind carrier CGNAT share an IP. At launch scale that could produce
    occasional 429s, which the app retries with backoff. Revisit if it shows up.
  - **D1 write budget.** Each `PUT` rewrites every row for the token (delete + insert),
    and D1 counts each `registrations_hash` index update as one more row written, so a
    200-hash `PUT` costs about 800 rows written. The free plan allows 100k rows written
    per day (Workers pricing page, checked 2026-11-28), so one IP at the limit could use
    the day's budget in under 15 minutes. The per-IP limit is approximate and per location, so it doesn't fully
    protect this. That's another reason for the move to Workers Paid
    (eric/Pondping#20, "Every message costs a request"), which includes 50M rows
    written per month. (#10 later added a global daily write budget; see there.)
- **`devicesForHash` returns the most recently registered devices first**, so if the
  per-poll cap (#4) bites, the devices left out are the stalest. (#8 puts verified
  devices ahead of this, and #20 replaced newest-first with a moving window; see there.)
- **The expiry job runs daily at 04:17 UTC** (moved to 00:07 in #10) (`triggers.crons`) and uses the controller's
  `scheduledTime` as "now", so tests can drive it. A row exactly 60 days old is kept; one
  second older is deleted. It logs only the count of rows removed.
- **Tests apply `migrations/` with `applyD1Migrations`** in a setup file
  (`test/apply-migrations.ts`), fed by `readD1Migrations` in `vitest.config.ts`. Worker-
  level tests use real D1 and the real local rate limiter, giving each request its own
  `CF-Connecting-IP`. Validation tests call the core router with the stubs in
  `test/stubs.ts`.

## #3 APNs sender (2026-11-28)

- **The sender is core code with the transport passed in.** `FetchApnsSender`
  (`src/core/apns.ts`) builds the request and reads the answer using only web-standard
  APIs. The host supplies a `fetch` that speaks HTTP/2: Workers' global `fetch` in
  production, and undici with `allowH2` in a Node build. `src/cloudflare/apns-sender.ts`
  only reads the vars and secrets and keeps the sender in module scope, so the JWT
  cache lives as long as the isolate. Nothing from `@fivesheepco/cloudflare-apns2` is
  used. Without the dependency it's about 150 lines.
- **No DER conversion.** WebCrypto's ECDSA `sign` already returns the raw 64-byte
  `r||s` that ES256 wants. A test checks the length and verifies the signature.
- **The JWT is re-signed after 50 minutes**, and also once on `403
  ExpiredProviderToken` (clock skew or a stale isolate). The issue doesn't mention that
  case, but it costs one subrequest. Other 403s (such as `InvalidProviderToken`, a wrong
  key or team) fail without a retry.
- **Retries:** at most one, after 1 s, on 429, 5xx or a network error (reported as
  status 0). The re-sign retry is separate, so the worst case is **three subrequests per
  device**. #4 must size its per-poll cap with that in mind.
- **Dead tokens:** `410` (any reason), and `400` with `BadDeviceToken` or
  `DeviceTokenNotForTopic`. The sender only reports them. `pushToDevice`
  (`src/core/push.ts`) deletes the token's registrations, and #4 reuses it.
- **`apns-expiration` is now + 12 hours**, ntfy's default `cache-duration`. A device
  that's offline longer than that would usually find the message gone when it polls.
- **APNs key ID, team and topic are plain vars.** Only the `.p8` is a secret
  (`APNS_KEY`). The key is created as "Sandbox & Production", so one key serves both
  hosts. Without `APNS_KEY` the context has no sender, which is the case in tests and
  `wrangler dev`.
- **The preview Worker** (`env.preview`, `pondping-relay-preview.pickysysadmin.ca`) has
  its own D1 and rate-limit namespaces (2001–2003) and no cron (`triggers` is inherited,
  so it sets `crons: []`; reversed in #14, it now runs the expiry). It's kept off `*.workers.dev`
  like production, so it shares production's routing and TLS setup.
- **`POST /v1/test-push`** is the integration test, instead of a script, because the
  push has to leave from a deployed Worker. It exists only when `TEST_PUSH_SECRET` is
  set. Without it the route doesn't match, so every method gets 404 and the route
  can't be detected. The secret is compared by SHA-256 digest in constant time.
- **The real-push acceptance check moved to app #12, and #3 was closed without it**
  (Eric's call). The app doesn't call `registerForRemoteNotifications` yet, so there's
  no development-build token to push to, and leaving #3 open would block #4. From the
  deployed preview Worker, a test push with a fake sandbox token came back
  `invalid-token`. So APNs accepted the provider JWT and rejected only the token. #12's
  session runs the `curl` in README.md against its first real token. A failure on the
  relay side becomes a relay bug.

## #4 Upstream poll endpoint (2026-11-28)

- **The APNs request budget is shared, and first attempts come first.** The Workers Free
  plan allows 50 outside subrequests per invocation, and work in `waitUntil` counts
  toward the same invocation. D1 and the rate limiter are Cloudflare services with a
  separate budget of 1,000 (Workers limits page, checked 2026-11-28). A send can take up
  to three APNs requests (#3), so the planned cap of 40 devices could need 120 and fail
  partway through with "Too many subrequests". The cap stays at 40, and the 50 requests
  are shared: every device's first attempt is reserved, and retries and re-signs take
  the rest, first come first served (`mayRetry` in `SendOptions`, `src/core/ports.ts`).
  A send refused a retry ends as `failed`. A hard cap of 16 (16 × 3 = 48) was the
  alternative, but it would waste most of the budget, since retries are rare. Eric
  agreed.
- **On Workers Paid, raise `APNS_REQUESTS_PER_POLL`** (and the device cap) in
  `src/core/limits.ts`. Paid allows 10,000 subrequests per invocation by default.
- **No timing oracle.** Before the response, the handler does only what's the same for
  every hash: the per-IP limit, the per-hash limit (for unknown hashes too), and the
  `X-Poll-ID` check. The device lookup runs in `ctx.defer` (`waitUntil`) after the
  response is sent, so a registered hash doesn't answer more slowly than an unknown one.
  The issue's "unknown hash: no work done" therefore means no APNs work: the lookup still
  runs, in the background. Eric agreed.
- **The per-IP limit is checked first**, so a flooding server is turned away before it
  uses up a hash's limit.
- **The rate limits stay at 60 per minute per hash and 600 per minute per IP**, with
  `Retry-After: 60`. ntfy doesn't retry, so a topic sending faster than one message a
  second loses pushes past the limit but still delivers the messages to its
  subscribers. Rejected requests still count toward the Workers request budget: at the
  limit, one server would use the free plan's 100k requests a day in under three hours.
  That's another reason for the move to Workers Paid (eric/Pondping#20).
- **Sends run 6 at a time**, the number of connections Workers allow to be open per
  invocation, with a small worker pool in the core, so a self-hosted build behaves the
  same. At 40 devices, with the 1 s retry delays, a fan-out fits well within
  `waitUntil`'s 30 seconds.
- **The body and other headers are never read**, so nothing ntfy adds later can break
  the endpoint. `Authorization` stays ignored until #6.
- **Without an APNs key** (tests, `wrangler dev`) the lookup runs and logs
  `apns=unavailable`, and the request still answers `200`.
- **The `501 not_implemented` placeholder is gone**, now that every route is built.
- **Checked against a real ntfy server** (Docker `binwiederhier/ntfy:latest`, 2026-11-28),
  with `base-url: http://localhost:8080` and `upstream-base-url` set to
  `wrangler dev` through `host.docker.internal:8787`. Its poll request went to
  `/sha256("http://localhost:8080/<topic>")`, the hash API.md describes. The relay
  answered `200` for a registered and an unknown topic, and ntfy logged no warnings.
  `wrangler dev` on its default `localhost` binding was reachable from Docker Desktop,
  so it doesn't need `--ip 0.0.0.0`.

## Free plan through launch (2026-11-28)

*The 750-download trigger was replaced on 2026-12-25: see "Free plan until real traffic
outgrows it" at the end.*

- **The relay stays on the Workers Free plan through the App Store launch**, and moves to
  Workers Paid once the app reaches 750 downloads (Eric's call, recorded in
  eric/Pondping#20, "Every message costs a request"). Until then, one runaway server can
  use up the day's 100k requests and take the relay down for everyone until midnight
  UTC; that risk is accepted. The upgrade also raises the per-message push limits
  (eric/Pondping-Relay#7).

## #5 CI/CD and production deploy (2026-11-28)

- **Production is served on `pondping-relay.pickysysadmin.ca`** as a Workers Custom
  Domain (`routes` with `custom_domain: true`), like the preview Worker. The issue's
  example `relay.<your domain>` was superseded by CLAUDE.md and eric/Pondping#20.
- **deploy.yml runs the tests itself** (a `test` job, then `deploy` with `needs: test`)
  instead of being triggered by ci.yml, because Forgejo Actions doesn't reliably support
  chaining workflows (`workflow_run`). So ci.yml skips `main` (`branches-ignore`), and
  `main` isn't tested twice per push.
- **`runs-on: ubuntu-24.04`** with `actions/setup-node` (Node 22, matching `engines`;
  replaced by a pinned tarball in #22).
  The runner offers `ubuntu-latest`, `ubuntu-24.04`, `ubuntu-22.04` and `ubuntu-20.04`;
  the pinned label means an image upgrade is a deliberate commit. The images are
  glibc-based, which workerd (the test runtime) needs. The repo's `REGISTRY_USER` and
  `REGISTRY_PASSWORD` secrets are for the runner and aren't referenced by these workflows.
  The first push asked for `runs-on: docker`, which no runner has, and sat waiting.
- **Migrations run before the deploy**, so the new code never meets an old schema. In
  return, every migration must work with the Worker version still live (RUNBOOK.md).
- **The deploy ends with `GET /health` on the production hostname**, so a deploy that
  succeeded but doesn't serve shows up as a failed run. It resolves the name over DoH
  (`curl --doh-url`), because `pickysysadmin.ca` uses split DNS: the runner, like
  everything in the homelab, only resolves hostnames that also have a local DNS entry.
  On the first deploy it had none, and the check failed although the Worker was serving.
  The check should test what the public sees. (The commit that added DoH blamed a cached
  NXDOMAIN; split DNS was the real cause.)
- **`WRANGLER_SEND_METRICS=false`** in CI, so wrangler doesn't send usage telemetry from
  the runner.
- **Token scope:** the "Edit Cloudflare Workers" template limited to one account and the
  `pickysysadmin.ca` zone, plus D1 Edit, minus KV and R2 (RUNBOOK.md). The template's
  contents were checked against Cloudflare's API token templates page (2026-11-28).
  Whether the custom domain also needs DNS Edit isn't documented there, so it's left out
  until the first deploy shows otherwise.
- **The preview Worker stays a manual deploy** (`wrangler deploy --env preview`). It's
  for one-off APNs tests, and deploying it on every push would only spend requests.
  *Reversed in #17: CI now deploys preview before production.*

## #8 Junk registrations and the per-poll cap (2026-12-05)

The 2026-12-05 security audit found that anyone who knows a topic hash can register 40
made-up tokens under it. They are newer than the real devices, so the newest-first cap
pushed only the junk. Eric approved the design below before it was built, because it
stores one new thing (CLAUDE.md, principle 1).

- **A `verified` bit per row** (`migrations/0002_verified.sql`). It's set when APNs
  answers `200` to a push to the token in that env, from a poll or a test push.
  `devicesForHash` orders by `verified DESC, updated_at DESC`. Made-up tokens never get a
  `200`, so they can't rank ahead of a device that has received a push. This is the
  relay's version of what ntfy.sh gets from Firebase: ntfy.sh sends to a Firebase
  *topic* (`server/server_firebase.go`, `messaging.Message{Topic: ...}`). It keeps no
  token list and has no device cap, and Firebase only takes subscriptions from real app
  installs.
- **A bit, not a timestamp**, so it records nothing about when or how often a device got
  pushes (docs/PRIVACY.md).
- **It survives re-registration.** `replaceRegistrations` is now an upsert plus a delete
  of the hashes left out, rather than delete-all-then-insert. New hashes inherit the bit
  from the token's other rows in the same env. A change of env clears it, because an APNs
  token is valid in one environment only. `markVerified` matches token and env for the
  same reason.
  - **Fixed in #23 (2026-12-12): the upsert runs before the delete.** The batch first
    ran the delete, so a `PUT` whose hash set shared no hash with the old one removed
    every row before the upsert could read the bit, and the device went back to
    unverified until its next successful push. With the upsert first, the old rows are
    still there to inherit from. The delete then removes them in the same transaction.
    A change of env still clears the bit.
- **Marking is best effort.** If the `UPDATE` fails, the push still counts as sent and the
  next successful push tries again. Devices that are already verified skip the write, so
  a steady-state poll adds no D1 writes.
- **Existing rows start unverified**, so until each real device's next push the ranking is
  the same as before. No app change is needed: the API is unchanged.
- **Rejected alternatives.**
  - **Oldest first.** The audit rejected it: devices re-register on every launch, so
    planted junk would outrank them and lock out new subscribers.
  - **A silent verification push on every registration.** It costs an APNs request per
    PUT, wakes the app for nothing and makes registration depend on APNs.
  - **A per-hash row limit alone.** Junk still fills the slots.
- **No separate per-hash limit on unverified rows.** With verified devices ranked first,
  junk can't displace them, and how many rows anyone can write is already bounded by the
  registration rate limit (the D1-write side of that is #10).
- **Remaining trade-off.** A brand-new device on a hash that already has 40 or more
  verified devices waits behind them, because it can't get verified without a push. A
  hash that large is unlikely for a self-hosted topic on the Free plan, and #7 raises the
  cap on Workers Paid.

## #9 Per-hash poll limit keyed on the caller (2026-12-05)

The security audit (run 1) showed that anyone who knows a topic hash could use up its
shared 60-per-minute budget, even with requests rejected for a bad `X-Poll-ID`, and so
suppress the real ntfy server's pushes for that topic. ntfy doesn't retry a `429`.

- **The poll-hash limit is keyed on `"<client IP> <hash>"`**, not the hash alone. One
  caller can't use up another's budget. The thresholds are unchanged (60 per minute per
  (IP, hash), 600 per minute per IP), and so is the binding (`POLL_HASH_LIMITER`): only
  its key changed. This supersedes the per-hash part of #4's limits above.
- **`X-Poll-ID` is checked between the two limits.** The per-IP limit still comes first,
  so a flood of invalid requests is capped per caller, but a request answered `400` uses
  up no hash budget. Every pre-response step is still the same for every hash, so there's
  still no timing oracle.
- **Trade-off: the per-topic spam cap is looser.** Someone using many IPs can now trigger
  up to 60 "New message" alerts per minute per IP on a hash they know, where before the
  topic as a whole was capped at 60. Spam from people who know a hash was already
  accepted (docs/PRIVACY.md, "Spam"); suppressing the real server's pushes wasn't. There
  is still no `(hash, poll_id)` dedupe, so a replayed poll re-alerts the devices; that's
  ntfy's own behaviour too.
- **The durable fix is #6**: once the relay can authenticate the upstream ntfy server, a
  shared per-hash budget can apply to authenticated callers only.
- **No client impact.** Only ntfy calls `POST /<hash>`; the app's registration API is
  unchanged, so eric/Pondping#12 and #13 need no change.
- **No new data.** The key combines the IP and the hash, both of which the limiter already
  saw; it stays in Workers Rate Limiting's memory and isn't logged.

## #10 D1 write budget for registrations (2026-12-05)

The security audit (run 1) showed that anonymous `PUT`s could use up D1's 100k rows
written per day on the Free plan: one IP at 10 calls a minute in under half an hour, and
more IPs faster. Cloudflare's D1 FAQ (checked 2026-12-05) says that once an account hits a
daily limit, **every** D1 query fails until 00:00 UTC, reads included. So it would stop
every push, not just registrations. Per-IP rate limits can't prevent that: Workers Rate
Limiting's longest period is 60 s, and even one 200-hash `PUT` a minute per IP is over
1M rows a day. Eric approved a global daily budget, which stores one new thing (an
aggregate count; CLAUDE.md, principle 1), and set it to 50,000 rows a day.

- **A `write_budget` table** (`migrations/0003_write_budget.sql`): one row per UTC day,
  with an estimate of the rows registrations wrote. `PUT` and `DELETE` reserve their cost
  before writing, in one `INSERT … ON CONFLICT DO UPDATE … WHERE` statement, so concurrent
  callers can't both pass the cap. Past 50,000 they answer `503 over_capacity` with
  `Retry-After` set to the seconds until 00:00 UTC. That leaves half the account's quota
  for the poll path, the expiry job and the preview Worker, which share it. The daily job
  deletes past days' rows. It's plain SQL behind the `Storage` port, so it carries over
  to SQLite.
- **The costs are measured, then padded** (`WRITE_COST`, `src/core/limits.ts`). Local D1
  reported, for 100-row batches: insert 3 rows written per row (table, primary-key index,
  `registrations_hash`), an `updated_at`-only upsert 1, a delete 1, a `verified` update 1,
  and the counter's upsert 1. Deletes are charged 3 anyway, in case production counts
  index entries for them as the pricing page describes.
- **Writes nobody asks the budget for are paid in advance.** The expiry job and
  `markVerified` don't check the budget. So every row a `PUT` leaves with a fresh
  `updated_at` is charged for its later verify (1) and its expiry delete (3) as well:
  7 for a new hash, 5 for a kept one, 3 for a removed one, plus 1 per call. The expiry job
  on a given day deletes rows whose last write was 60 days earlier, and those writes were
  charged then. It runs at **00:07 UTC** now (it was 04:17), so its window lines up with
  one budget day. Expiry is at most 3/5 of what a row was charged (3 of a kept row's 5),
  so the worst day is 50k charged plus 30k of expiry, about 80k, still under 100k. That
  needs an attacker to max out the budget 60 days earlier and again on the day.
- **A dead token's delete on the poll path is charged and gated** (`deleteTokenWithinBudget`,
  `src/core/write-budget.ts`). Past the cap it's skipped: the next push to the token tries
  again, and the expiry job removes it in the end. Otherwise someone could build up junk
  tokens over weeks, then have polls delete them all on one day.
- **A `DELETE` past the cap is refused too**, for the same reason: deleting a stock built
  up over weeks could exceed the quota in one day. The app retries `5xx`. A token with no
  rows costs nothing and is never refused. (Since #16 it can be refused, by the read
  budget's check, which runs before the token's rows are read.)
- **An unchanged `PUT` writes nothing** while the token's rows are less than 7 days old
  (`REGISTRATION_REFRESH_SECONDS`): same hashes in any order, same platform and env.
  Before, every `PUT` rewrote every row, so one IP re-sending the same 200 hashes cost
  hundreds of rows a call. The check is one read of the token's rows (Free allows 5M
  reads a day; #16 later charged those reads to a read budget). The 7 days match the app's background keep-fresh
  (`PushRegistrar.staleAfter`), and the app also doesn't re-send an unchanged set within
  a session, so its refresh always lands on rows at least 7 days old and does write. A
  registration now expires 53 to 60 days after the device's last `PUT` instead of exactly
  60.
- **The registration limiter counts an IPv6 client by its /64** (`registrationRateKey`,
  `src/core/client-key.ts`), so one host can't get a fresh 10 calls a minute per address
  in its own /64. IPv4, IPv4-mapped and all-zero prefixes are left as they are. The poll
  limiters stay per address, because hosted ntfy servers can share a /64 and the poll path
  doesn't write to D1 on its own.
- **What the budget doesn't fix.** Someone can still spend the day's budget and lock out
  new registrations and changes until 00:00 UTC. Existing devices keep getting pushes,
  which is the outage the budget prevents. Proving a token belongs to a real device (App
  Attest, or a push round-trip) would close it, but it was rejected in #8 as costly and
  needs an app change. On Workers Paid (#7) the daily cutoff becomes a bill, so raise
  `REGISTRATION_WRITE_BUDGET_PER_DAY` then and keep it as a cost cap.
- **Capacity.** At 5 per kept hash, a 10-topic device costs 51 per weekly refresh, so
  50,000 a day covers about 1,000 refreshes a day, or about 7,000 devices refreshing
  weekly. That's well past the 750-download move to Paid. (#16 lowered this: see there.)
- **App impact: none needed.** The app already retries `5xx` with backoff
  (`PushRegistrar.retryDelays`) and re-registers on the next launch or background refresh.
  After its retries it shows "The relay answered 503." in Settings, which is accurate if
  not friendly. The `Retry-After` on `503` isn't read by the app; it doesn't need to be.
- **Owner-observed (2026-12-05).** The account is on Free, and the dashboard shows D1 at
  100,000 rows written and 5M rows read a day ($1.00 and $0.001 per million on Paid).
  Cloudflare's dashboard assistant confirmed what the FAQ says: past either limit, every
  D1 query fails, through the binding and the REST API, with "Your account has exceeded
  D1's free tier daily row write limit…" until 00:00 UTC, and an email alert is sent.
  Stored data is unaffected. Production's real use is tiny: `wrangler d1 info` showed 825
  rows written and 709 read in the last 24 hours, for 2 devices with 12 rows. The
  Worker's Metrics page has no D1 numbers; they're on the database's own page (RUNBOOK.md).
  The IPv6 /64 check wasn't run, because Eric has no IPv6 access, so how Workers Rate
  Limiting treats IPv6 is still unobserved. How production D1 counts deletes is also
  unobserved; deletes stay charged 3.

## #16 D1 rows read: the poll index and a registration read budget (2026-12-05)

Found while closing #10: the Free plan's other daily D1 limit, 5M rows read, has the same
effect as the write limit when it runs out (every D1 query fails until 00:00 UTC, so no
pushes), and nothing capped reads. Three paths let an anonymous caller spend far more
reads than requests:

1. **Polling a stuffed hash.** `devicesForHash` sorted every row for the hash, whatever
   the `LIMIT`: 2,002 rows read for a 1,001-row hash (local D1). Anyone can register
   made-up tokens under any 64-hex hash and poll it 60 times a minute per IP.
2. **Unchanged `PUT`s.** They write nothing (#10), so the write budget never sees them,
   but each reads all of the token's rows, up to 200. At the 100k requests a day the
   Free plan allows, that's 20M reads.
3. **Dead tokens on the poll path** (not in the issue; found while working on it).
   `deleteTokenWithinBudget` read the token's rows to price the delete before asking the
   budget. With the write budget spent the delete is refused, so the next poll read the
   same rows again: about 7,000 rows a poll for 35 made-up 200-hash tokens.

What changed:

- **The poll query reads only what it returns** (`migrations/0004_read_budget.sql`).
  `registrations_hash (hash)` is replaced by `registrations_hash_rank (hash, verified
  DESC, updated_at DESC)`, the query's own order. Local D1: 41 rows read for `LIMIT 41`
  on a 1,001-row hash (was 2,002), and `EXPLAIN QUERY PLAN` shows no temp B-tree. A
  covering index (adding `token, platform, env`) read the same 41, so D1 counts table
  rows, not index entries, here; the narrower index was kept because it makes an `env`
  change cheaper.
- **`WRITE_COST` re-measured** with the new index (local D1): insert 3 per row, an upsert
  that sets `updated_at` 2 (was 1), marking verified 2 (was 1), delete 1. So a new hash is
  charged 8 (was 7) and a kept one 7 (was 5); deletes stay 3. #10's worst day gets better:
  expiry is at most 3/7 of what a row was charged, so 50k plus about 21k, about 71k.
- **A registration read budget**, approved by Eric on 2026-12-05 as a new stored value
  (CLAUDE.md, principle 1): a `reads` column in the same `write_budget` row, a count and
  nothing else. `PUT`, `DELETE` and the poll's dead-token deletes now:
  1. check today's row (`mayRead`, 1 read) and answer `503 over_capacity` **without
     reading the token's rows** unless there's room for the most a call can read (200
     rows + 1) and for the counter's own write;
  2. read the token's rows;
  3. charge what they read (rows + 1): in the write reservation when they write, or in a
     separate uncapped charge when they don't (an unchanged `PUT`, or a write the write
     budget refused). Every charge writes the counter row once, charged as `call` to the
     write budget. A token with no rows read nothing beyond the check and isn't charged.
  The read side is approximate, unlike the writes: callers that pass the check at the
  same moment can each read up to 200 more. That's acceptable because each of them is
  still charged, and the check refuses the next ones.
- **The poll checks the budget once, not once per dead token** (`DeleteGate`), and stops
  deleting after the first refusal. So a poll reads at most 41 rows for its devices plus
  1 for the check, and dead-token reads are charged to the read budget like any other.
  (#20 raised the lookup to at most 49 rows; see there for the new worst case.)
- **Sizing: 400,000 reads a day** (`REGISTRATION_READ_BUDGET_PER_DAY`). The aim is that
  reads run out no sooner than the 100k requests a day do, however an attacker splits
  them between polls and registrations. Worst cases per day:
  - polls: at most 42 uncharged reads each;
  - registrations: the read budget, at 201 reads a request at most;
  - the replace statements of `PUT`s that write: about 1 read per write unit charged
    (local D1: 1,352 reads for a 200-row refresh charged 1,401), so at most about 50k;
  - the expiry job's full scan of `updated_at` (no index): at most the table size. At 8
    per new row the write budget allows about 6,250 new rows a day, 375k over 60 days.

  With P polls and R registration reads in 100k requests, the total is at most
  42 × (100k − R/201) + R + 50k + 375k = 4.625M + 0.79 R, which is 4.94M at R = 400k.
  That only happens as the request quota runs out too, which is the outage already
  accepted under "Free plan through launch". An index on `updated_at` would cut the
  expiry scan, but would add a write to every refresh; not worth it at this size.
- **Contract changes** (`docs/API.md`): an unchanged `PUT` now gets `503 over_capacity`
  on a day the budget is spent (#10 kept it `204`), and so can a `DELETE` of an unknown
  token. Both are needed: answering them requires reading the token's rows, which is the
  read being bounded.
- **Capacity.** Each `PUT` now writes the counter row once, even an unchanged one, so app
  launches cost 1 write each. With a weekly refresh of a 10-topic device at 71 and about
  3 launches a day, a device costs about 13 a day: 50,000 covers about 3,800 devices (was
  about 7,000). Reads: an unchanged 10-topic `PUT` is charged 11, so 400,000 covers about
  36,000 launches a day. Both are past the 750-download move to Paid, where #7 should
  raise both budgets (reads cost $0.001 per million past 25 billion a month there).
- **App impact: not breaking.** Pushes are unaffected. On a day the budget is spent, an
  app launch's re-registration now gets `503` where it got `204`. The app retries `5xx`
  and then shows "The relay answered 503." in Settings, although its registration is
  still in place. Filed as eric/Pondping#37 so the app can say so, and honor `Retry-After`
  instead of retrying within seconds (each retry is a request and a budget check).
- **Measured vs inferred.** Measured on local D1 (`meta.rows_read`, vitest workers pool,
  2026-12-05), and asserted in `test/read-budget.test.ts`: the poll reads, a refused `PUT`
  reading exactly 1 row (the check), an unchanged 200-hash `PUT` reading 202 (check,
  rows, charge). Inferred, not observed: that production D1 counts reads the same way,
  and the worst-case arithmetic above.

## #12 Missing client IP and dependency failures (2026-12-06)

Hardening from the security audit (run 1); neither was a vulnerability on Cloudflare.

- **No client IP fails closed, in the core.** `route()` takes the IP as
  `string | null | undefined` (`RouteContext`) and answers `503 unavailable` when it's
  missing or blank, before routing. It used to fall back to the literal `"unknown"`, so
  every such caller would share one rate-limit bucket: unreachable behind Cloudflare,
  which always sets `CF-Connecting-IP`, but a global lockout for a self-hosted build
  behind a proxy that doesn't set its header. Putting the check in the core means a
  future host adapter only has to pass what it has; it can't pick a bad default.
- **It covers `/health` too.** A relay that can't tell callers apart is broken for every
  rate-limited route, and a failing health check is how a self-hosted admin would notice.
  `503` rather than `400` because the caller did nothing wrong: it's the host's
  configuration.
- **Dependency failures answer `503 unavailable`** with `Retry-After: 60` and a fixed
  message, instead of a runtime `500` (Cloudflare error 1101). The `try` wraps the
  handler in `route()`, so it covers the rate limiter, D1 and request-body reads, on any
  host. The log line has the error's `name` only (docs/PRIVACY.md). Errors in deferred
  work (the poll fan-out) are already caught there (#4) and don't reach it.
- **One new error code** for both cases, rather than one each: a client can't act
  differently on them, and the log line tells the operator which it was. 60 s matches the
  `429` `Retry-After`.
- **App impact: none.** Adding an error code isn't breaking (docs/API.md, "Versioning").
  The app retries every `5xx` with backoff (`RelayClient.swift`, `PushRegistrar.swift`),
  which already covered the old `500`. eric/Pondping#12 is closed and needs no change.
  eric/Pondping#37 special-cases `503 over_capacity` (don't retry until the next day);
  `503 unavailable` must keep the ordinary `5xx` retries, so a note was added there to
  branch on the `error` code, not the status. ntfy treats any non-`200` as a failure
  and doesn't retry, as before.

## #13 Dead-token deletes and re-signing the provider token (2026-12-06)

Hardening from the security audit (run 1). None of the three was reachable by an
attacker; they were ways a misconfiguration or bad timing could cost real registrations
or annoy APNs.

- **`DeviceTokenNotForTopic` is deleted only with proof the topic is right.** A wrong
  `APNS_TOPIC` (say, after a bundle-ID change) makes every send answer it, and deleting
  on it would wipe every registration a poll touched. Now the poll handler holds those
  deletes until the fan-out ends, and runs them only if some other send in it was
  accepted. Chosen over an invalid-ratio threshold: no number to tune, and a wrong
  topic can never pass it, because nothing is accepted. The cost: a hash whose only
  devices are foreign tokens keeps them until the 60-day expiry, at one subrequest per
  poll each. The app is one bundle ID on every platform (checked in the app repo), so
  a real Pondping device never gets this answer while the topic is right.
- **Only `DeviceTokenNotForTopic`.** `410` and `BadDeviceToken` are still deleted at
  once: a wrong topic doesn't cause them, and `BadDeviceToken` is what the made-up
  tokens of #8 get, so holding it back would keep junk around. (An env mixup would cause
  `BadDeviceToken`, but env is set per device by the app, not by relay config.)
- **`POST /v1/test-push` never deletes on `DeviceTokenNotForTopic`**: one send can't
  tell a foreign token from a wrong topic. The result now carries `reason` for
  `invalid-token` too, as `failed` already did.
- **Counts are logged either way**: `notForTopic=` (answers) and `held=` (kept because
  nothing was sent). `RUNBOOK.md` says what `sent=0` with `held` = `devices` means.
- **Re-signing is single-flight** (`ApnsTokenCache`). Concurrent `token()` calls share
  one sign, and `invalidate(jwt)` drops the token only if it's still the current one, so
  six senders that all get `403 ExpiredProviderToken` for the same token cause one new
  token, not six. Apple answers `TooManyProviderTokenUpdates` when a provider updates
  too often. This also covers the 50-minute refresh, which raced the same way.
- **Compare-and-delete.** `Storage.deleteToken(token, before?)` deletes only rows
  with `updated_at < before` (`<=` until #25). The poll passes the time just before its
  device lookup (`devicesForHash` then; since #20, `updatedAtRanges`), not the time of
  the APNs answer: the push used the env the read returned, so a `PUT` after the read
  (say, a switch to `production`) hasn't been judged by APNs. `test-push` passes the
  time before its send. The `DELETE` endpoint passes nothing and still deletes every
  row. This first said a `PUT` could be lost only "in the same second as the read". That
  understated it: the `PUT` took its stamp before three D1 round trips, so one that
  started in an earlier second and committed after the lookup was lost too. #25 moved
  the stamp and made the compare strict; the window that's left is described there.
- **An unchanged `PUT` isn't protected, and needn't be.** Within 7 days it writes
  nothing (#10), so its rows keep their old `updated_at`. But it's the same token in the
  same env that APNs just rejected, so deleting is still right.
- **Budget:** the delete is priced on the rows it will remove, and the read is charged
  for all the token's rows it read. If every row is newer than the cutoff, nothing is
  deleted and only the read is charged.

## #14 Preview environment (2026-12-06)

Hardening from the security audit (run 1). It affects only the preview Worker.

- **No second APNs key for preview** (Eric's call). Preview keeps using the production
  key. A separate key would let a preview leak be revoked without touching production,
  but Apple allows two APNs keys per team, and rotation (RUNBOOK.md) uses the second
  slot to switch keys without an outage. Giving it to preview would mean every rotation
  revokes production's key first, or borrows preview's slot. A Sandbox-only preview key
  wouldn't help either: TestFlight builds use production APNs. So a leaked preview
  `APNS_KEY` or `TEST_PUSH_SECRET` is handled like a production leak (RUNBOOK.md).
- **`TEST_PUSH_SECRET` stays unthrottled; its strength is the control.** RUNBOOK.md now
  requires `openssl rand -hex 32`. A limiter on the route was the option, and it was
  left out: 256 random bits can't be guessed at any rate, and a rejected request costs
  the same request budget whether it gets `401` or `429`, so a limiter would protect
  nothing.
- **Preview runs the expiry cron**, by inheriting the top-level `triggers` instead of
  setting `crons: []`. Its rows hold real device tokens from testing, so they should
  expire like production's (docs/PRIVACY.md). That uses a second of the Workers Free
  plan's 5 cron triggers per account (Workers limits page, checked 2026-12-06), and
  costs one invocation a day. Chosen over a documented manual purge, which relies on
  someone remembering it. RUNBOOK.md still has the manual purge for emptying preview
  early. No code changed, so no test was added: it's the same `scheduled` handler
  production runs, already covered.

## #15 Monitoring and alerting (2026-12-06)

Eric needs to hear about a limit before users notice missed pushes, and Workers Logs is
off for privacy, so the relay's own log lines can't be the signal.

- **Alerts come from Cloudflare, not from a checker of our own.** The issue proposed a
  scheduled job on the homelab runner. It isn't needed: the account has the
  **Custom Alert** notification (`custom_analytics`), on the Free plan, with the SQL API
  (`events.workersInvocations`, `events.d1Queries`) and Workers Analytics Engine as
  sources and a threshold trigger (checked through the API, 2026-12-06). Both SQL
  datasets return data with Workers Observability off. So nothing runs on our side and
  no extra API token exists. The alerts live in Cloudflare, so a move off Cloudflare
  would need a replacement (CLAUDE.md, "Portable"); the counters themselves go through
  a port.
- **Real-Time Issue and Alert Policy are out.** They belong to Workers Observability,
  whose dashboard pages stay locked until it's enabled, and enabling it turns on Workers
  Logs, which would store the topic hash (docs/PRIVACY.md). A Custom Alert on
  `events.workersInvocations` covers failed invocations instead.
- **New `Metrics` port** (src/core/ports.ts), on Analytics Engine
  (src/cloudflare/analytics-metrics.ts), with a test stub. It records what Cloudflare
  can't see: fan-outs (outcome and counts, including the new `refused`, retries the
  per-poll APNs budget turned away), 429s by scope, `503 over_capacity` and
  `503 unavailable` by cause. Counts and names only; Eric approved the fields
  (docs/PRIVACY.md, "Metrics"). The preview Worker writes to its own dataset so it never
  trips a production alert.
- **A poll that finds no devices records nothing.** Analytics Engine on Free takes
  100,000 data points a day, the same as the Worker's request limit, and unknown-hash
  polls are most of the noise. The requests alert fires at 70% of the Worker limit, well
  before the metrics quota matters, and the fix for both is Workers Paid (#7).
- **Budget-exhausted 503s are their own alert.** The registration budgets (#10, #16)
  refuse writes well before D1's own limits, so the D1 alerts mostly guard against
  writes that bypass the budget (polls, the expiry job); `over-capacity` is the one
  users would notice.
- **Delivery: email only, at most one per alert per day** (Eric's call). An ntfy alert
  would reach Eric through this relay, so it could be lost exactly when the relay is the
  problem. `alert_interval: 24h` on each policy.
- **Four alerts, not nine.** The account allows at most 5 Custom Alerts (API error
  17204, found while creating them). The two D1 checks are one alert, and the five
  relay-counter checks are one "needs attention" alert with each threshold kept inside
  the query, leaving a slot free. The email then says only that something tripped; the
  breakdown query in RUNBOOK.md says what.
- **Thresholds are starting values**, listed with their queries in RUNBOOK.md,
  "Monitoring and alerts". The SQL windows are a rolling 24 h, not the UTC day the limits
  reset on; a rolling window always covers today's usage so far, so it can only fire
  early, never late (apart from sampling).

## #11 Deploy pipeline hardening (2026-12-06)

From the 2026-12-05 security audit. None of these fixes a shown vulnerability; they
limit what a compromised dependency, a moved tag or two quick pushes could do.

- **Actions are pinned to commit SHAs**, with the tag in a comment: `actions/checkout`
  v4.4.0 (`11d5960…`) and `actions/setup-node` v4.4.0 (`49933ea…`). Tags can be moved,
  and the deploy job holds the Cloudflare token. Both SHAs were checked to be identical
  on data.forgejo.org (Forgejo's default actions mirror) and on GitHub, so the pin works
  whichever one the runner pulls from. How to update them is in RUNBOOK.md.
  **Superseded by #22:** the workflows no longer use any action.
- **The Cloudflare secrets are step-scoped**, given only to `db:migrate` and `deploy`, so
  `npm ci`'s lifecycle scripts never see them. That was chosen over
  `npm ci --ignore-scripts`, which would also skip workerd's and esbuild's own install
  steps, and leaves every package's code free to run, as `wrangler` does in those two
  steps. The env lines are written out twice rather than through a YAML anchor, because
  Forgejo's support for anchors isn't documented. **Superseded in part by #18:** scoping
  alone left an install script free to plant code for the credentialed steps, so
  install scripts are now limited to an allow-list as well.
- **`concurrency: deploy-production`, `cancel-in-progress: false`**, workflow-level in
  `deploy.yml`. Forgejo's docs (17.x, read 2026-12-06) say that without the key a new
  push *cancels* the running invocation of the same workflow, which could stop a deploy
  between migrate and deploy. With the group and `false`, an earlier run finishes
  before a newer one starts. The docs call this best-effort and don't say whether all
  pending runs are kept or only the latest. Either is fine here, because every run
  deploys the head of `main` it was started for, and the latest one runs last.
  `ci.yml` keeps the default: cancelling an outdated test run is harmless.
- **`/health` is a readiness check.** It calls a new `Storage.ping()`, which on D1 runs
  `SELECT (SELECT 1 FROM registrations LIMIT 0), (SELECT 1 FROM write_budget LIMIT 0)`.
  That fails if the binding or either table is broken, but steps no rows, so a public,
  unlimited route can't spend D1's rows-read allowance. `meta.rows_read` is 0 in the
  local test D1. Production D1 is expected to match, since both are SQLite, but that
  wasn't measured. A storage failure goes through the router's existing catch and
  answers `503 unavailable`. A separate `/ready` route and a CI-side
  `wrangler d1 execute` were rejected: the first adds a route to the contract, and the
  second doesn't prove the deployed Worker's binding works.
- **A missing `APNS_KEY` fails the deploy** (Eric's call). `/health` reports
  `"apns":"configured"` or `"missing"` and stays `200` either way, since the relay
  still serves. The deploy step checks the field. Telling the public whether a key is
  set was judged low-sensitivity. The cost is that the very first deploy of a new
  Worker fails once, until `wrangler secret put` (RUNBOOK.md, "First production
  deploy"). The app doesn't call `/health`, so its contract change needs no app issue.
- **The CI token loses Workers Tail (read).** Deploys never tail, and tail streams
  request paths, which carry topic hashes. Removed from the live token by Eric
  (2026-12-11).
- **Owner checks (2026-12-06).** Through the API, `main` has **no branch protection**
  (`GET /repos/eric/Pondping-Relay/branch_protections` → `[]`). The repo is private with
  no forks. Forgejo's docs say a `pull_request` workflow from a fork gets no secrets and
  a read-only token, and neither workflow uses `pull_request_target`, so fork PRs can't
  reach the Cloudflare token.
- **`main` stays unprotected** (Eric's call, 2026-12-11). He is the only contributor and
  pushes to `main` directly, so protection would guard against nobody. If the repo is
  mirrored to GitHub, outside PRs get reviewed before anything is merged.

## #17 Deploy preview from CI, with an APNs smoke test (2026-12-11)

- **CI deploys the preview Worker before production**, reversing #5. #5's reason didn't
  hold: a deploy spends none of the Free plan's request budget, and since #14 preview's
  cron runs whether CI deploys it or not. Kept manual, preview drifted: when this issue
  started, it ran code from before #11 (no `apns` field in `/health`) and its D1 lacked
  migrations 0003 and 0004, so `POST /v1/test-push` answered `503 unavailable`. It was
  migrated and redeployed by hand from `main` (same `src/` and `migrations/`) before the
  check below.
- **The smoke test is a test push to a made-up sandbox token** (`5eed…`, 64 hex) on
  preview, and passes only on `invalid-token`. Confirmed by hand on 2026-12-11 against
  the redeployed preview: `200 {"result":{"kind":"invalid-token","reason":"BadDeviceToken"}}`,
  as in #3. The token has no registrations, so the dead-token delete touches no rows. It
  costs about three preview requests and one APNs subrequest per push, and writes one
  `invalid-token` event to preview's Analytics Engine dataset (not production's, so the
  alerts don't see it).
- **It checks preview's `APNS_KEY`, not production's.** Each Worker has its own copy of
  the shared key (#14). Production's deploy still only checks that its key is set (#11).
- **`TEST_PUSH_SECRET` is also a Forgejo Actions secret** (Eric's call, 2026-12-06),
  given only to the smoke-test step, never to `npm ci` or the wrangler steps. It's sent
  to curl on stdin from `printf` (a shell builtin), so it never appears on a command line.
  The old value was rotated on 2026-12-11: a new 256-bit one was put on the preview
  Worker and in Forgejo at once, because a Worker secret can't be read back to copy.
- **APNs key rotation reordered** (RUNBOOK.md): new `.p8` on preview first, then the key
  ID push, then the `.p8` on production. Putting the key ID first, as before, would fail
  the smoke test and never reach production. In the new order production only gets the
  new key ID after preview has shown the new ID and key work together. The order is
  worked out from how the steps interact; it hasn't been run, since no rotation is due.
- **The smoke test doesn't retry.** The preview health check before it already retries
  until the hostname answers.

## #18 Install scripts limited to an allow-list (2026-12-11)

From the 2026-12-11 security audit (run 2). #11 kept the Cloudflare secrets away from
`npm ci`, but its install scripts ran in the same workspace as the later wrangler steps.
Any package in the lockfile, test-only ones included, could rewrite
`node_modules/wrangler` or `.bin/wrangler`, and that code would then run with the token.

- **All three jobs install with `npm ci --ignore-scripts`, then
  `npm rebuild esbuild workerd`.** Those are the only packages in the lockfile with
  install scripts that matter, and both belong to wrangler's tree, which #11 already
  trusts with the token. The test and CI jobs hold no secrets, but they use the same
  install so the tests cover what the deploy job installs. The deploy job never runs
  test-only code, so with scripts off that code is on disk there but doesn't execute.
  Checked locally on 2026-12-11 (npm 11.21): typecheck, 184 tests and
  `wrangler deploy --dry-run` pass on this install.
- **The alternative was rejected:** a separate install of only wrangler's tree for the
  credentialed steps. That means a second lockfile or an unlocked install. The
  allow-list gets the same effect for the deploy job with two lines.
  **Superseded by #27:** bin links and the name match let test-only code run anyway, so
  the deploy job now has that separate install and the rebuild goes by path.
- **`allowScripts` in `package.json`** allows `esbuild` and `workerd` and denies
  `fsevents`. npm 12 (2026-07-08) blocks dependency install scripts unless that field
  allows them, and npm 11.21 warns about any it doesn't cover. The runner's npm comes
  with Node 22 (npm 10), which ignores the field, so the workflows don't rely on it.
  It keeps `npm rebuild` working if the runner moves to npm 12, and it applies the same
  policy to local installs. Entries are name-only (`--no-allow-scripts-pin`), not
  pinned to versions, because workerd releases almost weekly. Name-only grants no more
  trust than `npm rebuild esbuild workerd`, which also matches by name.
- **fsevents is denied.** It's macOS-only, an optional dependency of wrangler and of
  vite (under vitest), and installs on the Mac but not on the Linux runner. Its
  implicit install script is a `node-gyp rebuild`, and the package already ships a
  prebuilt `fsevents.node`.

## #19 Checkout no longer leaves the job token on disk (2026-12-11)

From the 2026-12-11 security audit (run 2). `actions/checkout` wrote the automatic job
token into `.git/config`, where code run by `npm ci`, `npm test` or wrangler could read it.

- **The automatic token can write contents on push.** Forgejo's docs (Actions,
  "Automatic token") say the token `FORGEJO_TOKEN`/`GITHUB_TOKEN` has write permission to
  the repository and can push commits. It's read-only only for `pull_request` workflows
  from a fork. Both workflows here run on `push`, so the audit's condition holds, and with
  `main` unprotected (#11) a leaked token could push to `main` and the next deploy would
  ship it. Taken from the docs; not tried against git.pickysysadmin.ca (Forgejo 17.0.3).
- **Every checkout sets `persist-credentials: false`** (`ci.yml`, both jobs in
  `deploy.yml`). The token is still used to fetch, then removed. No step after checkout
  runs git, so nothing needs it.
- **No `permissions:` block.** Forgejo's docs say the `permissions` key is ignored. It
  would read as a restriction that isn't enforced, so it's left out.
- **The token was still in every step's environment.** A probe on a throwaway branch
  (2026-12-11, runs 548–555, branch deleted) found that the runner exports the job token
  to every `run:` step as `GITHUB_TOKEN` and `FORGEJO_TOKEN`. Both could push: a
  `git push --dry-run` with each was accepted, and one with no credentials was refused.
  This also confirms the owner check on the instance. `ACTIONS_RUNTIME_TOKEN` is a
  different token and can't push; the two `ACTIONS_ID_TOKEN_*` variables are empty.
  So `persist-credentials: false` alone didn't close the finding.
- **Both workflows set `defaults.run.shell`** to
  `env -u GITHUB_TOKEN -u FORGEJO_TOKEN bash --noprofile --norc -eo pipefail {0}`. The
  probe showed that with it a step and its children see neither variable, that no other
  process in the job container holds them (PID 1 is a bare `tail`), and that `set -e`
  and `pipefail` still apply. A job-level `env:` setting both to `""` was tried first
  and didn't work: the runner's values win. Actions (`checkout`, `setup-node`) still
  get the token, but they're pinned by SHA and run no dependency code. **Wrong, see
  #22:** their post steps run after `npm test`, from files that test code can rewrite.
- **A step that sets its own `shell:` bypasses this.** None does; a new one must not
  without the same `env -u`.

## #20 A moving window for the per-poll cap (2026-12-12)

The 2026-12-11 security audit (run 2) found two ways left around #8's verified-first
ranking, both because a capped poll always pushed the same rows: verified first, then
newest first. Made-up tokens newer than a real device that isn't verified yet took all 40
slots, and once the day's write budget was spent, APNs's dead-token answers no longer
deleted them. And someone with 40 or more real, verified tokens could re-register them
on a victim's hash often enough to always be the newest verified rows. Eric chose the
design below on 2026-12-11.

- **The window moves from poll to poll** (`devicesToPush`, `src/core/poll.ts`). Verified
  devices still come first and unverified ones get the slots left (#8). Within each
  group, the relay picks a random pivot between the group's oldest and newest
  `updated_at`, and takes rows newest first from the pivot, wrapping round to the
  group's newest. A group that fits is read whole, so for a hash with 40 devices or
  fewer nothing changes but the query order. `random() = 0` puts the pivot at the newest
  row, the window before #20, and the test stub defaults to it.
- **What it fixes.** No fixed set of rows takes every slot on every poll. A real
  unverified device behind made-up tokens is pushed on some later poll, and that first
  accepted push verifies it, so from then on it ranks ahead of all of them. A verified
  device behind someone's 40 verified tokens gets its share of polls. After 00:00 UTC
  each poll also sends a different set of made-up tokens to APNs, so they're deleted
  40 per poll instead of the same 40 every time. Regression tests:
  `test/poll.test.ts`, "capped fan-out window (#20)".
- **It's a chance, not a guarantee.** A row's chance grows with the time between it
  and the rows registered after it: the pivot is a time, not a row, because picking a
  row uniformly would need a count or an `OFFSET`, and both read every row they skip
  (#16). Someone who registered a burst right after a real device would shrink that
  device's chance, but nothing the relay answers shows when a device registered. With
  many made-up rows spread over time, a device's chance per poll is about 40 in the
  number of rows. The range is the group's own rows, not the last 60 days: with 60
  days, a burst in the last hour would leave the pivot before every row almost always,
  and the window would be newest first again.
- **Randomness** comes from `crypto.getRandomValues` (web standard, so it carries over to
  Node or Bun), through an optional `RelayContext.random` that tests set. Nothing is
  stored or logged: no new column, no new log field (docs/PRIVACY.md).
- **Storage interface.** `devicesForHash` is gone. `updatedAtRanges(hash)` reads one
  index entry from each end of each group, and `devicesForHashSlice` reads a range of
  `registrations_hash_rank` from its newest end. Both are plain SQLite on the existing
  index (no migration), and the memory stub has the same semantics.
- **Rows read per poll go up, from 42 to 50 at most.** Measured on local D1: the lookup
  reads 4 for the ranges, the devices plus one to tell that the cap was reached (41),
  and one index entry past the end of each slice that runs out before its limit (at
  most 4 slices); 45 to 47 in the tests, 49 at most, plus 1 for the dead-token budget
  check. Reading the newest 41 first and then the window would read about 85. #16's
  worst case becomes 50 × (100k − R/201) + R + 50k + 375k = 5.425M + 0.75 R, which is
  5.73M at R = 400k, past the 5M a day. Reads could then run out at about 85k–92k
  requests instead of at 100k or later. That needs every poll aimed at a hash with more
  than 40 rows, the read budget spent, and the write budget maxed out 60 days earlier.
  Accepted for now; #7 (Workers Paid) lifts both quotas. If it has to hold on Free, the
  way back is a lower `MAX_DEVICES_PER_POLL` (32 gives 42 again), not a fixed window.
- **Declined: deleting dead tokens on the poll path past the budget.** The audit argued
  their deletes were paid for at registration. They were, but for the expiry delete 60
  days later, on that day's budget, not today's. #10 gates these deletes so that junk
  built up over weeks can't all be deleted in one day: one poll can delete 40 tokens of up
  to 200 rows each, and an unbudgeted day could pass D1's 100k writes and take the whole
  relay down. The moving window does the draining instead.
- **Declined: verifying a row only after a push for its own hash.** With the window it
  adds little: an attacker's real tokens would be verified on the victim's hash after
  one push anyway. It would add a write for every (token, hash) pair, and change what
  the verified bit means for every existing row.

## #22 No actions in CI: checkout and Node as run: steps (2026-12-12)

From the 2026-12-12 security audit (run 3). #19 took the job token out of every `run:`
step, but the actions still got it, and #19 accepted that because they "run no
dependency code". That was wrong. An action's post step runs when the job ends, after
`npm test`, in the same container, as root, with the token in its environment. A probe
(run 560, branch deleted) showed that a `run:` step could rewrite `checkout`'s and
`setup-node`'s `dist/*.js` under `/var/run/act/actions/` and the `node` that setup-node
put on PATH, and that a line it appended ran in both post steps with `GITHUB_TOKEN` and
`FORGEJO_TOKEN` set. Those tokens can push (#19), `main` isn't protected, and
`deploy.yml` ships `main`. So any test-only package, or a PR's code, could reach
production.

- **No job uses an action.** Every job (`ci.yml`, and both jobs in `deploy.yml`) now
  checks out and sets up Node in `run:` steps, so there are no post steps. The rule: no
  step that holds the job token runs after dependency code. The `deploy` job had no new
  exposure (its wrangler steps already hold the Cloudflare token), but follows the same
  pattern so there's one rule to check, not two.
- **Checkout** is `git init`, `git fetch --depth 1 --no-tags origin $GITHUB_SHA`,
  `git checkout --detach FETCH_HEAD`, then a check that `HEAD` is `$GITHUB_SHA`. The
  token is given to that step only, as `FETCH_TOKEN: ${{ github.token }}` (the default
  shell still drops `GITHUB_TOKEN`/`FORGEJO_TOKEN`), and reaches git as an
  `Authorization: basic` header through `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_0`/
  `GIT_CONFIG_VALUE_0`: never in `.git/config`, never on a command line. The repo is
  private, so the fetch needs it.
- **Node** comes from `.forgejo/setup-node.sh`: the `v22.24.0` `linux-x64.tar.gz` from
  nodejs.org, checked against a pinned SHA-256 before it's unpacked, its version checked,
  and added to PATH through `$GITHUB_PATH`. The checksum is from nodejs.org's
  `SHASUMS256.txt`, whose detached signature (`SHASUMS256.txt.sig`) was verified with
  the keyring from nodejs/release-keys: a good signature by
  `5BE8A3F6C8A5C01D106C0AD820B1A390B168D356` (Antoine du Hamel), a key listed under
  "Release keys" in nodejs/node's README. The
  `.tar.gz` is used rather than `.tar.xz`, so the step doesn't depend on `xz`. setup-node
  had resolved `22` to the same 22.24.0.
- **Pull requests:** on this Forgejo (runner v13.3.0), a `pull_request` run has
  `GITHUB_REF=refs/pull/<n>/head` and `GITHUB_SHA` is the PR's head commit, not a merge
  commit, and fetching it by SHA works. Seen in the probe below.
- **Declined: running `npm` as a non-root user** that can't write `/var/run/act` or the
  Node directory. It would keep the actions, but every step and path would have to get
  the permissions right, and a new action would bring a new post step.
- **No shared tool cache.** The audit also claimed the deploy job could reuse a Node from
  a tool cache that the test job had poisoned (F-2f18c7d5e6). It doesn't hold: the
  runner is Docker-in-Docker with `docker.gitea.com/runner-images:ubuntu-24.04`, there's
  no toolcache volume, `valid_volumes` is only `/certs/client`, and every job downloaded
  Node itself.
- **Checked after the change** (probe on a throwaway branch and PR #24, 2026-12-12, runs
  561–564, branch deleted and PR closed). `ci.yml` passed on `push` and `pull_request`
  (194 tests). A probe job using the same steps showed: Node `v22.24.0` from
  `/tmp/node-v22.24.0-linux-x64` first on PATH; only `ACTIONS_*` token variables in a
  later step's environment (`ACTIONS_RUNTIME_TOKEN` set, the two `ACTIONS_ID_TOKEN_*`
  empty); `.git/config` with the remote URL and no credentials, and no credential or
  `extraheader` entry in any git config; and no `/var/run/act/actions` directory at all.
  The job logs list no post step, where run 557's listed `Post actions/setup-node` and
  `Post actions/checkout` after the tests.
- **Don't add an action** to a job that runs `npm ci`, `npm test` or wrangler. RUNBOOK.md
  says the same.

## #25 A registration PUT stamped after its D1 round trips (2026-12-13)

From the 2026-12-12 security audit (run 4). A poll's dead-token delete (#13) could drop
a `PUT` that raced it, wider than #13 said (see there).

- **The rows' stamp is taken just before `replaceRegistrations`,** after `mayRead`,
  `registrationsOf` and `reserveWrites`. `isFresh` (#10) still uses the time at the start
  of the handler; the round trips' delay doesn't matter against 7 days.
- **The compare is strict:** `deleteToken` deletes `updated_at < before`, and
  `deleteTokenWithinBudget` charges only those rows. The two must match (`ports.ts`).
  `notAfter` was renamed `before`, since it no longer means "at or before".
- **What's left:** a `PUT`'s rows are still lost if their stamp falls in an earlier
  second than the poll's `readAt` and they commit after the poll's lookup. That needs
  the `PUT`'s one batch round trip to be in flight across the poll's `readAt` and its
  whole lookup, with a second boundary between the stamp and `readAt`. The app's next
  launch repairs it, as before.
- **The cost of `<`:** a dead token whose rows were written in the same second as the
  poll's read (or `test-push`'s send) survives that delete. The next push to it, or the
  60-day expiry, removes it. The made-up tokens of #8 stay one poll longer at most.
- **Declined: a version from SQL.** A per-token counter written by the upsert and
  returned by the lookup, with the delete comparing against it, would close the window
  entirely. It needs a migration, a lookup that returns the version and a changed
  `Storage` port, for a low-severity race that repairs itself. A
  SQL-side timestamp (`unixepoch()`) was declined too: it would compare the database's
  clock with the Worker's.
- **Test:** `test/poll.test.ts` holds a `PUT` at its first read, runs a poll that reads
  the old row, lets the `PUT` commit before APNs rejects the old env, and checks the new
  rows survive, for a `PUT` that started in the poll's second and one a second earlier.
  Both cases fail on the old code. Budget tests that seeded rows in the poll's own
  second now seed them a second earlier.

## #26 No backup outside D1; a bookmark before each migration (2026-12-13)

Raised in the 2026-12-13 security audit (run 5): nothing covered backup or restore.

- **Time Travel is the backup.** Cloudflare's docs (checked 2026-12-13) say it's always
  on, costs nothing and restores to any minute of the last 7 days on Free (30 on Paid).
  It's continuous, so no snapshot step is needed. It covers a bad migration, a bad
  deploy or an accidental delete.
- **Everything else rebuilds itself.** D1 holds registrations and daily budget counters.
  The app re-registers on every launch and from background refresh (`keepFresh` in the
  app's `BackgroundRefresh` closure), and budgets reset daily. Losing the database is an
  outage, not lost user content. A push can't trigger the rebuild, because without the
  row there's no push. So a device whose app isn't opened stays silent until it is.
  After a total loss every device starts unverified (#8), and the re-registrations write
  full rows and can use up the day's write budget (#10). Both fix themselves.
- **Declined: a scheduled export.** It would cover only losing the Cloudflare account or
  a move off it, and re-registration covers both. Against that, it would be a new copy
  of every token and hash that outlives the deletions PRIVACY.md promises (principle 1),
  and it would need a D1-reading Cloudflare token on a scheduled runner job (#18, #19,
  #22).
- **Added: a pre-migration bookmark.** The deploy job runs `.forgejo/d1-bookmark.sh`
  before each `migrations apply`. It logs the bookmark and the restore command, so a
  rollback goes to the exact pre-migration point rather than a guessed minute. It uses
  the existing token (D1 Edit) and fails the deploy if there's no bookmark. It's
  recorded on every deploy, not only when a migration is pending: it's cheap, and a bad
  deploy can damage data too.
- **Restoring rolls back `d1_migrations` too.** It's in the same database, so the
  migration's commit must be reverted on `main` first, or the next deploy re-applies it.
  The order is in docs/RUNBOOK.md, "Backup and restore".
- **Portability: tested once, not scheduled.** `wrangler d1 export` of preview (one
  made-up row) loaded into stock `sqlite3` with every table, index and migration record,
  and `integrity_check` returned ok. The file was deleted afterwards.
- **Restore tested on preview:** bookmark, insert a made-up row, restore by bookmark. The
  row was gone, `d1_migrations` was intact and `/health` was ok. `restore --json` skips
  Wrangler's confirmation and returns a `previous_bookmark` that undoes the restore.

## #27 A wrangler-only install for the deploy job (2026-12-15)

From the 2026-12-15 security audit (run 6). #18 kept test-only install scripts from
running in the deploy job, but the deploy job still installed the whole lockfile. Three
paths let a test-only package, after a lock update, run code there anyway: a `node` bin
in `node_modules/.bin`, which shadows the real Node for `npm run`, `npx` and every
`#!/usr/bin/env node` script they start; a `wrangler` bin from another package; and
`npm rebuild esbuild workerd`, which matches by folder name, so an aliased nested package
called `esbuild` would match too. Checked in the code; whether npm 10 links a conflicting
`wrangler` bin and matches an alias is npm behaviour this fix doesn't depend on (#28).

- **The deploy job installs only `.forgejo/deploy`**: a `package.json` with wrangler as
  its single dependency, and its own lockfile. It doesn't install the root tree at all.
  That's 133 packages, all of them wrangler's tree, which #11 already trusts with the
  token, and no vitest or vite. The only bins are esbuild's, semver's, workerd's and
  wrangler's.
- **The credentialed steps call `.forgejo/wrangler.sh`**, which runs
  `"$CI_NODE" .forgejo/deploy/node_modules/wrangler/bin/wrangler.js`. `CI_NODE` is the
  pinned Node's absolute path, which `setup-node.sh` writes to `GITHUB_ENV`. Nothing
  goes through `npm run` or `npx`, so `node_modules/.bin` is never on PATH in a step
  with the token. The `package.json` scripts stay for local use.
- **All three installs rebuild by path**: `npm rebuild ./node_modules/esbuild
  ./node_modules/workerd`. With no test-only package in the deploy install it matters
  less there, but it closes the alias case in the test and CI jobs too.
- **Two wrangler versions to keep equal.** `.forgejo/check-deploy-wrangler.sh` runs in
  the test and CI jobs before `npm ci` and fails if the root lockfile's wrangler, the
  deploy `package.json`'s exact pin and the deploy lockfile's differ, or if the deploy
  manifest lists anything but wrangler. Updating wrangler is a two-place change
  (docs/RUNBOOK.md).
- **Why not one lockfile with `npm ci --omit=dev`** (wrangler moved to `dependencies`):
  tried, and it doesn't work. `@cloudflare/workers-utils`, a wrangler dependency, has an
  optional peer on vitest, so npm marks vitest and vite `devOptional`. `--omit=dev` still
  installs them, and `--omit=optional` would also drop esbuild's and workerd's platform
  binaries. That's why #18's rejected alternative, a second lockfile, is the fix now.
- **Checked locally on 2026-12-15** (npm 10.9, as on the runner): a clean copy without
  the root `node_modules` installs `.forgejo/deploy`, rebuilds by path (workerd's script
  ran and swapped in its native binary), and passes `wrangler deploy --dry-run` for both
  environments and `d1 migrations apply --local`. The bundled `index.js` is
  byte-identical to the full install's. The Worker imports no npm package, so the
  bundle doesn't need the root tree.

## Free plan until real traffic outgrows it (2026-12-25)

- **The 750-download trigger for Workers Paid is gone** (Eric's call). The app makes no
  money, so the relay stays free for as long as it can. Downloads were also the wrong
  measure: load comes from every message on every connected ntfy server, not from app
  installs.
- **The new trigger is usage:** real traffic regularly setting off the 70,000-requests
  alert (#15). At 100 messages a day per server, 100,000 requests covers about 1,000
  servers.
- **Paying isn't the first step then.** The order is: block a single misbehaving server,
  ask for sponsorship, then either Workers Paid if tips cover it or self-hosting. Steps
  are in docs/RUNBOOK.md, "When traffic outgrows Free".
- **The flood risk stays accepted** (THREAT-MODEL.md, N5). 100,000 requests is about 1.2
  a second, so one machine can use up the day. The worst case is no instant pushes until
  00:00 UTC; messages stay on the ntfy server and the app can still fetch them. README.md
  now says the hosted relay is best effort.
- **No WAF rate limiting rule by default.** It could stop a single-source flood before it
  reaches the Worker, but its security events can show IP addresses and paths (topic
  hashes) for up to 31 days, which conflicts with docs/PRIVACY.md.
- Mentions of "the 750-download move" in #10 and #16 above predate this. Their capacity
  figures still hold; #7 raises the budgets if the relay ever moves to Paid.
