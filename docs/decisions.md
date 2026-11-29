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
    protect this. That's another reason for the move to Workers Paid at launch
    (eric/Pondping#20, "Every message costs a request"), which includes 50M rows
    written per month.
- **`devicesForHash` returns the most recently registered devices first**, so if the
  per-poll cap (#4) bites, the devices left out are the stalest.
- **The expiry job runs daily at 04:17 UTC** (`triggers.crons`) and uses the controller's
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
  so it sets `crons: []`). It's kept off `*.workers.dev`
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
