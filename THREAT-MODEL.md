# Threat model: Pondping Relay
<!-- threat-model-format: 1 -->

<!-- Drafted by an agent from the repository on 2026-12-11; the owner reviewed and
     confirmed its assumptions (P3, W5-W7, V1) the same day. -->

## System
A push relay for the Pondping ntfy client (iPhone, iPad, Mac): a Cloudflare Worker with D1, Workers Rate
Limiting and Analytics Engine. Self-hosted ntfy servers set it as `upstream-base-url`; ntfy POSTs an empty poll
request per message for a topic hash, and the relay sends a placeholder APNs alert `{hash, poll_id}` to the devices
registered for it. It is content-blind (docs/PRIVACY.md). One operator (Eric) runs a production and a preview
Worker; deploys go through Forgejo Actions on push to `main`. Internet-facing on its own custom domain only
(`workers_dev` and `preview_urls` off), behind Cloudflare, which always sets `CF-Connecting-IP`. Multi-tenant
across every ntfy server and device that uses it, with no accounts. Workers Free plan through launch.
`test/` does not ship; `src/core/` is host-neutral, `src/cloudflare/` and `src/index.ts` adapt it to Workers.

## Principals
- P1 Anonymous internet caller: anyone who can reach the public hostname. Controls: method, path, headers and body
  of any request, and its source IP within the addresses it holds (an IPv6 /64 counts as one for registrations).
  Trusted for: nothing.
- P2 Self-hosted ntfy server: any server whose admin points `upstream-base-url` at the relay. Not authenticated in
  v1 (`Authorization` is ignored until #6), so indistinguishable from P1. Controls: the hash path, `X-Poll-ID`,
  request rate. Trusted for: nothing.
- P3 Pondping app on a device: calls `PUT`/`DELETE /v1/registrations`. Unauthenticated; whoever presents a token
  acts for it. Controls: `token`, `platform`, `env`, `hashes`. Trusted for: managing the registrations of the token
  it sends (the relay treats knowing a token as owning it).
- P4 Apple APNs: answers each push. Controls: status and `reason`, which decide dead-token deletes and the
  `verified` bit. Trusted for: judging whether a token is valid for the app's topic.
- P5 Holder of `TEST_PUSH_SECRET` (operator and the CI smoke-test step): can call `POST /v1/test-push` on the
  preview Worker. Controls: token, env, hash, poll ID of one push. Trusted for: sending test pushes.
- P6 Dependency authors (npm packages; the Node release, by pinned SHA-256): their code runs in CI. Trusted for:
  build and test only, not for the Cloudflare credentials (decisions #11).
- P7 Maintainer and CI (Eric, Forgejo Actions on `main`): push to `main` deploys preview then production. Holds the
  Cloudflare API token, `APNS_KEY`, `TEST_PUSH_SECRET`. Trusted for: everything.
- P8 Cloudflare (host): terminates TLS and sees all request metadata (docs/PRIVACY.md). Trusted for: hosting.

## Assets
- A1 Registrations (token, platform, env, hash): which device follows which topic. A leak links devices to topics.
- A2 Push delivery to real devices: the relay's availability, which depends on D1's daily row quotas and the
  Workers request budget (a spent D1 quota fails every query until 00:00 UTC, so no pushes).
- A3 `APNS_KEY` (.p8, shared by preview and production): sends alerts to any Pondping install.
- A4 The content-blindness and data-minimisation promise of docs/PRIVACY.md: nothing stored, logged or recorded
  beyond what it lists, and no IP addresses.
- A5 The Cloudflare API token in Forgejo secrets: deploys code to production and reads or changes D1.
- A6 `TEST_PUSH_SECRET`: sends real pushes from preview.

## Wanted
- W1 The relay stores, logs or records in metrics anything beyond docs/PRIVACY.md (a hash, token, poll ID, IP or
  path in a log line, data point, error message or new column). Where: S1, S2, S3, S4. Why: binding principle 1.
- W2 A response's status, body or timing reveals whether a hash has registered devices. Where: S1. Why: stated in
  docs/API.md ("no timing oracle").
- W3 An anonymous caller suppresses the real ntfy server's or real devices' pushes for a topic: using up a budget
  the real server relies on, displacing verified devices from the per-poll cap, or causing real registrations to
  be deleted. Where: S1, S2. Why: accepted for spam, not for suppression (decisions #8, #9).
- W4 An anonymous caller spends D1's daily rows written or read faster than the registration budgets allow, or
  outside them, stopping every push. Where: S1, S2. Why: decisions #10, #16.
- W5 A caller changes or deletes the registrations of a token it does not hold, or alters a device's `verified`
  bit without an APNs acceptance. Where: S2, S1. Why: integrity of A1.
- W6 A path by which `APNS_KEY`, `TEST_PUSH_SECRET` or the Cloudflare token reaches a log, a response, a command
  line or a step that does not need it. Where: S3, S5. Why: A3, A5, A6.
- W7 A request makes the relay push attacker-chosen alert content, or push to an APNs host or topic other than
  the configured ones. Where: S1, S3. Why: the payload is fixed by contract.

## Not wanted
- N1 Someone who knows a hash triggering "New message" pushes to its devices, up to the per-(IP, hash) limit,
  including from many IPs. Reason: accepted risk. Source: docs/PRIVACY.md "Spam"; decisions #9.
- N2 Replaying a poll re-alerts the devices (no `(hash, poll_id)` dedupe). Reason: accepted, ntfy's own behaviour.
  Source: decisions #9.
- N3 The upstream ntfy server is not authenticated. Reason: post-v1 work. Source: docs/API.md; issue #6.
- N4 Brute-forcing the hash of a guessable topic URL, and Cloudflare or Apple learning hashes and timing.
  Reason: inherent, mitigated by random topic names. Source: docs/PRIVACY.md "Limits of the protection".
- N5 Flooding that spends the Workers Free plan's daily request budget and takes the relay down until 00:00 UTC.
  Reason: accepted until the move to Workers Paid. Source: decisions "Free plan through launch".
- N6 Spending the daily registration write or read budget, which refuses new registrations and changes (503
  `over_capacity`) until 00:00 UTC while existing pushes continue. Reason: accepted; device attestation rejected.
  Source: decisions #10, #16.
- N7 No rate limit on `POST /v1/test-push`. Reason: the control is a 256-bit secret. Source: decisions #14.
- N8 Preview uses the production APNs key. Reason: Apple's two-key limit and rotation. Source: decisions #14.
- N9 `/health` tells the public whether an APNs key is configured. Reason: judged low-sensitivity.
  Source: decisions #11.
- N10 `main` has no branch protection. Reason: sole contributor. Source: decisions #11.
- N11 Devices behind a shared CGNAT IP getting occasional registration 429s. Reason: accepted, app retries.
  Source: decisions #2.
- N12 A new device waiting behind 40+ verified devices on one hash, and foreign tokens answering
  `DeviceTokenNotForTopic` being kept until expiry. Reason: accepted trade-offs. Source: decisions #8, #13.

## Validation
- V1 A finding on an HTTP route names the request (method, path, relevant headers and body), the principal that
  sends it, and the handler path from `src/index.ts` `fetch` through `src/core/router.ts` `dispatch` to the sink.
- V1b A finding in the build or deploy pipeline names the workflow and step, who controls the code that runs there
  (for example a dependency author), and the secret or write access it reaches.
- V2 An availability finding states the cost per request in D1 rows read or written, or APNs subrequests, and shows
  that it escapes the budgets in `src/core/limits.ts` and `src/core/write-budget.ts`. Local D1 reports
  `meta.rows_read`/`rows_written`, as `test/read-budget.test.ts` and `test/write-budget.test.ts` do. Production D1
  accounting and IPv6 rate-limit behaviour are unobserved (decisions #10, #16): say when a finding relies on them.
- V3 Workers Rate Limiting is per location and eventually consistent. A finding that needs exact limiter counts
  must not assume them (docs/API.md "Limits").
- V4 A privacy finding names the value and the log line, data point or column it reaches, against docs/PRIVACY.md.
- V5 Check with `npm test` (Vitest in workerd via `@cloudflare/vitest-plugin`, real local D1 and rate limiter;
  worker-level tests call `exports.default.fetch` with a `CF-Connecting-IP` per request, core tests use
  `test/stubs.ts`) and `npm run typecheck`. APNs cannot be reached locally (workerd 4841); APNs answers are
  simulated with a stub fetch in `test/apns.test.ts`.

## Surfaces
### S1 Upstream poll and APNs fan-out
- paths: `src/core/poll.ts`, `src/core/push.ts`, `src/core/payload.ts`, `src/core/apns.ts`, `src/core/apns-jwt.ts`, `src/cloudflare/apns-sender.ts`
- reached by: P1, P2, P4
- input: the 64-hex path, `X-Poll-ID`, request rate; APNs status and reason
- invariants:
  - I1 Before the response, a poll does only the per-IP limit, the `X-Poll-ID` check and the per-(IP, hash) limit,
    the same for every hash; the device lookup and pushes run in `ctx.defer`. Enforced: `src/core/poll.ts` `poll`.
  - I2 The poll-hash limiter key is `"<clientIp> <hash>"`, never the hash alone. Enforced: `src/core/poll.ts` `poll`.
  - I3 The payload is the fixed alert plus the validated hash and poll ID only. Enforced: `src/core/payload.ts`
    `apnsPayload`, `src/core/validation.ts` `isPollId`, `src/core/router.ts` (hash route match).
  - I4 A fan-out pushes at most `MAX_DEVICES_PER_POLL` devices, verified first, and makes at most
    `APNS_REQUESTS_PER_POLL` APNs requests. Enforced: `src/core/poll.ts` `fanOut`, `pushAll`;
    `src/cloudflare/d1-storage.ts` `devicesForHash`.
  - I5 A dead-token delete removes only rows written before the device lookup and only within the day's budget;
    `DeviceTokenNotForTopic` is deleted only if another send in the same fan-out was accepted. Enforced:
    `src/core/push.ts` `pushToDevice`, `isTopicMismatch`; `src/core/poll.ts` `pushAll`;
    `src/core/write-budget.ts` `deleteTokenWithinBudget`.
  - I6 `verified` is set only after APNs accepts a push to that token in that env. Enforced: `src/core/push.ts`
    `pushToDevice`, `src/cloudflare/d1-storage.ts` `markVerified`.
  - I7 The APNs key is imported non-extractable and the APNs host comes from `env` only. Enforced:
    `src/core/apns-jwt.ts` `importApnsKey`, `src/core/apns.ts` `APNS_HOSTS`.
- sinks: APNs sends, `deleteToken`, `markVerified`, D1 reads per poll.

### S2 Device registration and expiry
- paths: `src/core/registrations.ts`, `src/core/write-budget.ts`, `src/core/client-key.ts`, `src/core/http.ts`, `src/core/validation.ts`, `src/cloudflare/d1-storage.ts`, `migrations/*.sql`
- reached by: P1, P3
- input: JSON body `{token, platform, env, hashes}` or `{token}`; source IP
- invariants:
  - I8 The registration rate limit (IPv6 keyed by /64) runs before the body is read, and the body is capped at
    32 KiB while streaming. Enforced: `src/core/registrations.ts` `guardedBody`, `src/core/client-key.ts`
    `registrationRateKey`, `src/core/http.ts` `readCapped`.
  - I9 Every field is checked against a closed format before storage: token 64-200 hex (stored lowercase),
    platform and env enumerated, hashes 64 lowercase hex, at most 200 distinct. Enforced: `src/core/registrations.ts`
    `putRegistrations`, `parseToken`; `src/core/validation.ts`; `CHECK` constraints in `migrations/0001_registrations.sql`.
  - I10 All SQL uses bound parameters; the hash set is one JSON parameter read with `json_each`. Enforced:
    `src/cloudflare/d1-storage.ts` `D1Storage`.
  - I11 `PUT` and `DELETE` check the read budget before reading a token's rows and reserve their write cost
    atomically before writing; over budget they answer `503 over_capacity` with nothing changed. Enforced:
    `src/core/write-budget.ts` `mayRead`, `reserveWrites`, `deleteTokenWithinBudget`;
    `src/cloudflare/d1-storage.ts` `reserveWrites`.
  - I12 A replace is one D1 batch, and a change of env clears `verified`. Enforced: `src/cloudflare/d1-storage.ts`
    `replaceRegistrations`.
  - I13 The daily job deletes rows not written for 60 days and past days' budget rows. Enforced:
    `src/core/registrations.ts` `expireStaleRegistrations`, `src/index.ts` `scheduled`.
- sinks: D1 writes and deletes on `registrations` and `write_budget`.

### S3 Test push (preview only)
- paths: `src/core/test-push.ts`
- reached by: P1, P5
- input: `Authorization` header; JSON body `{token, env, hash?, poll_id?}`
- invariants:
  - I14 The route matches only when `TEST_PUSH_SECRET` is set; otherwise every method gets 404. Enforced:
    `src/core/router.ts` `routes`, `src/core/test-push.ts` `testPush`.
  - I15 The bearer secret is compared as SHA-256 digests in constant time before the body is read. Enforced:
    `src/core/test-push.ts` `sameSecret`.
  - I16 Inputs are validated as for registration, and a `DeviceTokenNotForTopic` answer never deletes. Enforced:
    `src/core/test-push.ts` `testPush`, `src/core/push.ts` `pushToDevice`.
- sinks: one APNs send, `deleteToken`, `markVerified`.

### S4 Routing, host adapter, health and telemetry
- paths: `src/index.ts`, `src/core/router.ts`, `src/core/context.ts`, `src/core/ports.ts`, `src/core/limits.ts`, `src/cloudflare/rate-limiter.ts`, `src/cloudflare/analytics-metrics.ts`, `wrangler.jsonc`
- reached by: P1, P2, P3
- input: every request's method, path and `CF-Connecting-IP`
- invariants:
  - I17 A request without a client IP gets `503 unavailable` before routing. Enforced: `src/core/router.ts` `dispatch`.
  - I18 A handler exception becomes `503 unavailable` with a fixed message, logging the error name only. Enforced:
    `src/core/router.ts` `dispatch`.
  - I19 Only `/` + 64 lowercase hex reaches the poll handler; other paths are 404. Enforced: `src/core/router.ts`
    `routes`, `src/core/validation.ts` `isHash`.
  - I20 `/health` runs a D1 query that steps no rows. Enforced: `src/cloudflare/d1-storage.ts` `ping`.
  - I21 Workers Logs is off and the Worker is served only on its custom domain. Enforced: `wrangler.jsonc`
    (`observability.enabled: false`, `workers_dev: false`, `preview_urls: false`).
- sinks: rate-limiter keys, console log lines, Analytics Engine data points.

### S5 Build and deploy pipeline
- paths: `.forgejo/workflows/*.yml`, `.forgejo/*.sh`, `.forgejo/deploy/*`, `package.json`, `package-lock.json`, `wrangler.jsonc`, `migrations/*.sql`
- reached by: P6, P7
- input: commits to `main`, dependency and action code
- invariants:
  - I22 No job uses an action (`uses:`): checkout and Node setup are `run:` steps, Node is a pinned tarball checked
    against a pinned SHA-256, and the job token reaches only the checkout step, which runs before `npm ci`. So no
    step holding the token runs after dependency code (decisions #22). Enforced: `.forgejo/workflows/deploy.yml`,
    `.forgejo/workflows/ci.yml`, `.forgejo/setup-node.sh`.
  - I23 Cloudflare secrets are given only to the wrangler migrate and deploy steps, never to `npm ci`;
    `TEST_PUSH_SECRET` only to the smoke-test step, on curl's stdin. Enforced: `.forgejo/workflows/deploy.yml`.
  - I24 Deploys run only on push to `main`, after tests, preview before production, one at a time without
    cancelling. Enforced: `.forgejo/workflows/deploy.yml` (`needs: test`, `concurrency`).
  - I25 No workflow uses `pull_request_target`, and `ci.yml` references no secrets (only `github.token`, in the
    checkout step). Enforced: `.forgejo/workflows/ci.yml`.
  - I26 No test-only package is installed in the deploy job, and the steps holding Cloudflare secrets run wrangler
    with the pinned Node by absolute path, never through `npm run` or `npx`, so nothing in `node_modules/.bin`
    can stand in for `node` or `wrangler`. Install scripts run only for esbuild and workerd, rebuilt by path
    (decisions #18, #27). Enforced: `.forgejo/workflows/deploy.yml`, `.forgejo/deploy/`, `.forgejo/wrangler.sh`,
    `.forgejo/check-deploy-wrangler.sh`.
- sinks: `wrangler deploy`, `wrangler d1 migrations apply`.

## Global invariants
- G1 Log lines and metrics carry counts, status codes, error names and enumerated causes only: never a hash, token,
  poll ID, IP or path. Enforced: `src/core/poll.ts` `fanOut`, `src/core/router.ts` `dispatch`,
  `src/cloudflare/analytics-metrics.ts` `dataPoint`, `src/index.ts` `scheduled`.
- G2 Stored data is only the `registrations` columns and one aggregate `write_budget` row per UTC day. Enforced:
  `migrations/*.sql`.
- G3 The client IP is used only as a rate-limiter key and is never stored. Enforced: `src/index.ts` `fetch`,
  `src/cloudflare/rate-limiter.ts` `WorkersRateLimiter`.
- G4 Error bodies are `{error, message}` with a fixed code and message, no internal detail. Enforced:
  `src/core/http.ts` `error`.
- G5 `src/core/` uses only web-standard APIs; Cloudflare services are reached through the ports. Enforced:
  `src/core/ports.ts`.
