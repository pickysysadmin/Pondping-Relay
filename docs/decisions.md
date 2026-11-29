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
