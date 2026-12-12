# Pondping Relay API — v1

Status: **draft for review** (eric/Pondping-Relay#1). Once agreed, the app's
eric/Pondping#12 implements against it. A change after that must also be written into
the affected app issue (#12 or #13).

Base URL: `https://pondping-relay.pickysysadmin.ca` (planned; see CLAUDE.md, "Portable").
It's served only there, never on `*.workers.dev`, because ntfy admins hard-code it.

There are three parties:

```
publisher → self-hosted ntfy ──POST /<hash>, X-Poll-ID──▶ relay ──APNs alert {hash, poll_id}──▶ device
device (Notification Service Extension) ──GET <base-url>/<topic>/json?poll=1&id=<poll_id>──▶ ntfy
```

The relay never receives message content. See [PRIVACY.md](PRIVACY.md).

## Versioning

- Endpoints the app calls are under `/v1/`. A breaking change gets `/v2/`, with `/v1/`
  served side by side until old app builds are gone.
- `POST /<hash>` has no version prefix, because ntfy fixes that path. It changes only
  if ntfy changes `forwardPollRequest`.
- Adding optional request fields, response fields or error codes isn't breaking. Clients
  must ignore unknown fields.

## The topic hash

```
hash = lowercase_hex(SHA-256(UTF-8("<base-url>/<topic>")))
```

- `<base-url>` is the ntfy server's `base-url` setting, **exactly** as the server has it:
  scheme, host, any non-default port, any path prefix. ntfy strips one trailing `/` at
  startup, so there's never a trailing slash. Example:
  `https://ntfy.example.com/alerts` → `sha256("https://ntfy.example.com/alerts")`.
- ntfy requires `base-url` whenever `upstream-base-url` is set, so a server that uses the
  relay always has one.
- **App note (#12):** the app has to hash the same string the server does. A server
  reached at `https://ntfy.example.com` but configured with `base-url: http://…` or
  with a different port produces a different hash, and pushes silently never arrive.
  The app can only use the URL the user typed; server-setup docs (#12) should tell
  admins to make `base-url` match the URL users subscribe with.
- The hash of a guessable topic URL can be brute-forced. Random topic names are
  recommended (docs/PRIVACY.md).

## Endpoints

### `POST /<hash>` — upstream poll request (from ntfy)

Exactly what ntfy's `forwardPollRequest` (`server/server.go`) sends when
`upstream-base-url` points at the relay. ntfy sends one for **every** message on every
topic of that server, apart from UnifiedPush, whether or not any Pondping device is
registered.

| Part | Value |
|---|---|
| Path | `/` + 64 lowercase hex characters (the topic hash). Anything else is `404`. |
| `X-Poll-ID` | The ntfy message ID: 12 characters from `[A-Za-z0-9]`. Required. |
| `Authorization` | `Bearer <upstream-access-token>` if the admin set one. **Ignored** in v1 (eric/Pondping-Relay#6 may use it). |
| `User-Agent` | `ntfy/<version>`. Ignored. |
| Body | Empty. Any body is accepted and ignored, as are any other headers (ntfy may add some). |

Responses:

| Status | When |
|---|---|
| `200` | Accepted. The same for a hash with no registered devices, so the response doesn't reveal whether a hash is registered. Pushes go out after the response, so a `200` doesn't mean a push was delivered. |
| `400 invalid_poll_id` | `X-Poll-ID` is missing or malformed. |
| `429 rate_limited` | Over the per-IP limit or the per-(IP, hash) limit, with `Retry-After: 60`. ntfy logs 429 with a hint about rate limits. |
| `503 unavailable` | The relay couldn't handle the request (see "Errors"), with `Retry-After: 60`. |

The checks run in this order: the per-IP limit, then `X-Poll-ID`, then the per-(IP, hash)
limit, so a request rejected with `400` uses up no hash budget. The hash limit is keyed on
the caller's IP and the hash together, so nobody else who knows a hash can use up the
ntfy server's budget for it (#9).
None of them depends on whether the hash is registered, and the device lookup runs only
after the response is sent. So neither the status nor the response time tells a caller
whether a hash has devices (no timing oracle).

ntfy treats any non-`200` as a failure, logs it and doesn't retry. The response body is
ignored by ntfy; the relay sends `{"status":"ok"}` on `200`.

### `PUT /v1/registrations` — register a device (from the app)

Replaces the device's whole set of hashes. The app sends the full current set every time:
on launch, when the APNs token changes, and when a relay-enabled subscription is added
or removed.

```json
{
  "token": "<APNs device token, hex>",
  "platform": "ios",
  "env": "production",
  "hashes": ["<64 lowercase hex>", "..."]
}
```

| Field | Rules |
|---|---|
| `token` | Hex string, 64–200 characters (APNs tokens are 32 bytes today, but Apple says not to hard-code the length). Case-insensitive; stored lowercase. |
| `platform` | `ios` or `macos`. iPadOS registers as `ios`. |
| `env` | `sandbox` (debug builds) or `production` (TestFlight and App Store). Picks the APNs host. |
| `hashes` | Array of 64-lowercase-hex strings, at most **200**. Duplicates are collapsed. An empty array removes every registration for the token, the same as `DELETE`. |

The request body must be JSON and at most 32 KiB. Unknown fields are ignored.

Semantics: after a `204`, the token is registered for exactly `hashes` and nothing else,
with `platform` and `env` replaced too. The replace is atomic. Every registered row's
`updated_at` is set to now, which resets its 60-day expiry, with one exception (#10): a
`PUT` that changes nothing (same hashes in any order, same `platform` and `env`) writes
nothing while the token's rows are less than 7 days old. So a registration expires 53 to
60 days after the device's last `PUT`. An unchanged `PUT` still reads the token's rows,
so since #16 it gets `503 over_capacity` like any other `PUT` once the day's
registration budget is spent; the registration it would have confirmed stays in place.

| Status | When |
|---|---|
| `204` | Registered. No body. |
| `400` | `invalid_json`, `invalid_token`, `invalid_platform`, `invalid_env`, `invalid_hash` or `too_many_hashes`. |
| `413 payload_too_large` | Body over 32 KiB. |
| `429 rate_limited` | Over the per-IP registration limit. Retry after `Retry-After` seconds. |
| `503 over_capacity` | The relay's daily D1 budget for registrations is spent: rows written (#10) or rows read (#16). Nothing was changed. `Retry-After` is the seconds until 00:00 UTC, when it resets. |
| `503 unavailable` | The relay couldn't handle the request (see "Errors"). Retry after `Retry-After` seconds. |

### `DELETE /v1/registrations` — unregister a device (from the app)

```json
{ "token": "<APNs device token, hex>" }
```

Removes every registration for the token. Idempotent: an unknown token is also `204`.
Errors are `400 invalid_json`, `400 invalid_token`, `413`, `429` and `503 over_capacity`,
as for `PUT`. Since #16 an unknown token can get `503` too, on a day the budget is spent.

### `POST /v1/test-push` — preview Worker only (not part of the app contract)

Sends one real APNs alert, to check the APNs path from a deployed Worker (#3). It exists
only where the `TEST_PUSH_SECRET` secret is set, which is the preview Worker; everywhere
else it's `404` for every method.

```http
POST /v1/test-push
Authorization: Bearer <TEST_PUSH_SECRET>

{ "token": "<hex>", "env": "sandbox", "hash": "<optional 64 hex>", "poll_id": "<optional 12 chars>" }
```

`hash` and `poll_id` default to placeholders the app won't match, so it shows the generic
text. The answer is `200` with `{"result": …}`: `{"kind":"sent"}`,
`{"kind":"invalid-token","reason":"<APNs reason>"}` (the token's registrations are
deleted, as for a real push, except on `DeviceTokenNotForTopic`: one push can't tell a
foreign token from a wrong `APNS_TOPIC`), or
`{"kind":"failed","status":…,"reason":"<APNs reason>"}`. Errors: `401 unauthorized`,
`503 apns_unavailable` (no APNs key), and the `400`s of `PUT /v1/registrations`.

### `GET /health`

`200` with `{"status":"ok","api":"v1","apns":"configured"}`. `HEAD` is also accepted.

It's a readiness check (#11): it runs one D1 query that reads no rows, so it answers
`503 unavailable` when the database is unreachable or lacks the relay's tables. It
doesn't contact APNs; `apns` is `"missing"` when no APNs key is configured, in which
case polls answer `200` but send nothing. Every deploy fails unless `status` is `ok` and
`apns` is `configured`. Like every route, it answers `503 unavailable` when the host passes no client IP
(#12), so a proxy that doesn't forward the caller's IP shows up in health checks.

## APNs payload

For every device registered for the hash, the relay sends:

```json
{
  "aps": {
    "alert": { "title": "Pondping", "body": "New message" },
    "mutable-content": 1,
    "sound": "default"
  },
  "hash": "<the topic hash>",
  "poll_id": "<the X-Poll-ID value>"
}
```

APNs request headers: `apns-push-type: alert`, `apns-topic: ca.pickysysadmin.Pondping`,
`apns-priority: 10`, and `apns-expiration` 12 hours ahead (ntfy's default
`cache-duration`; after that the poll fetch would usually find nothing). Sandbox tokens go to
`api.sandbox.push.apple.com`, production tokens to `api.push.apple.com`.

The app's Notification Service Extension (#12) matches `hash` to a subscription, fetches
`GET <base-url>/<topic>/json?poll=1&id=<poll_id>` and rewrites the notification. If that
fails, the user sees the generic "New message" text. Future versions may add payload keys;
the app must ignore unknown ones.

Tokens that APNs rejects with `410 Unregistered`, `400 BadDeviceToken` or
`400 DeviceTokenNotForTopic` are deleted (#3), if the daily registration budget allows;
if not, the next push to the token tries again (#10, #16). A `DeviceTokenNotForTopic`
token is deleted only if another push in the same poll was accepted, because a
misconfigured relay gets that answer for every token (#13). Only rows written before the
poll looked the device up are deleted, so a `PUT` that lands while APNs is answering
survives (#13). The app finds out only by re-registering, which it does on every launch
anyway.

## Limits

The rate limits are set in `wrangler.jsonc`, the others in `src/core/limits.ts`. Keep this
table in sync with both.

| Limit | Value |
|---|---|
| Hashes per registration | 200 |
| Registration body size | 32 KiB |
| Devices pushed per poll request | 40 (#4): first devices APNs has accepted a push to before, then the others (#8). When a group doesn't fit, which of its devices are pushed changes from poll to poll (#20). Devices past the cap get no push for that message. |
| APNs requests per poll request | 50 in all (#4), the Workers Free plan's limit on outside requests per invocation. Each device's first attempt is reserved; retries share the rest, so with 40 devices up to 10 sends can retry. |
| Poll requests per hash, per source IP | 60 per minute (#4; per IP since #9) |
| Poll requests per source IP (ntfy server) | 600 per minute (#4) |
| Registration calls per source IP | 10 per minute (#2; see docs/decisions.md for the CGNAT caveat). An IPv6 client is counted by its /64 (#10). |
| Registration writes per day, all clients | 50,000 estimated D1 rows written (#10), reset at 00:00 UTC. Past it, `PUT` and `DELETE` that would write answer `503 over_capacity`. |
| Registration reads per day, all clients | 400,000 D1 rows read (#16), reset at 00:00 UTC. Each `PUT` or `DELETE` is charged the token's rows plus 1, and is let through only while a full 200-row token would still fit, or else answers `503 over_capacity` without reading. |
| Registration expiry | 60 days after the rows were last written; an unchanged `PUT` rewrites them only once they're 7 days old, so 53 to 60 days after the last `PUT` (#2, #10) |

Workers Rate Limiting is per Cloudflare location and eventually consistent, so the
limits are approximate. The IP is used only as a rate-limit key in memory. It's never
stored or logged.

## Errors

Every error response is JSON with `Content-Type: application/json`:

```json
{ "error": "invalid_hash", "message": "Human-readable detail, for logs only." }
```

Clients branch on `error`, never on `message`.

| `error` | Status | Meaning |
|---|---|---|
| `not_found` | 404 | No such route, including a malformed hash path. |
| `method_not_allowed` | 405 | Known path, wrong method. The `Allow` header lists valid methods. |
| `invalid_json` | 400 | The body isn't a JSON object. |
| `invalid_token` | 400 | `token` is missing or isn't 64–200 hex characters. |
| `invalid_platform` | 400 | `platform` isn't `ios` or `macos`. |
| `invalid_env` | 400 | `env` isn't `sandbox` or `production`. |
| `invalid_hash` | 400 | `hashes` isn't an array, or an entry isn't 64 lowercase hex characters. |
| `too_many_hashes` | 400 | More than 200 distinct hashes. |
| `invalid_poll_id` | 400 | `X-Poll-ID` is missing or isn't 12 `[A-Za-z0-9]` characters. |
| `payload_too_large` | 413 | The body is over the size limit. |
| `rate_limited` | 429 | Over a rate limit. `Retry-After` is in seconds. |
| `unauthorized` | 401 | `POST /v1/test-push` only: missing or wrong bearer secret. |
| `over_capacity` | 503 | The daily registration write or read budget is spent. `Retry-After` is the seconds until 00:00 UTC. |
| `apns_unavailable` | 503 | `POST /v1/test-push` only: the APNs key isn't configured. |
| `unavailable` | 503 | Any route: a dependency (the rate limiter or the database) failed, or the host passed no client IP to rate-limit on (#12). `Retry-After: 60`. The body gives no detail. A `PUT` or `DELETE` that gets it may or may not have been applied, so retry it; both are idempotent. |

The app should retry `429` and `5xx` with backoff and treat other `4xx` as a bug. Before
#12 a dependency failure was an unformatted runtime `500` (Cloudflare error 1101); it's
now `503 unavailable`, and any other `5xx` is still possible from the host or a proxy.
