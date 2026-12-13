# Pondping Relay — privacy

The relay is **content-blind**: it never receives a message's title, body, attachments or
topic name. The app fetches those straight from the ntfy server. This document lists
everything the relay does see, and it's binding: code that stores or logs more is a bug
(CLAUDE.md, principle 1).

## What the relay receives

| Data | From | Used for |
|---|---|---|
| Topic hash: SHA-256 of `<base-url>/<topic>` | ntfy (path), app (registration) | Matching messages to devices |
| ntfy message ID (`X-Poll-ID`) | ntfy | Passed through in the APNs payload so the app can fetch the message |
| APNs device token, platform (`ios`/`macos`), APNs environment | App | Sending the push |
| Request time | Both | Expiry (`updated_at`) |
| Source IP address | Both (implicitly) | Rate limiting only, in memory (for registrations, an IPv6 address's /64) |
| `User-Agent`, `Authorization: Bearer` from ntfy | ntfy | Ignored |

## What is stored

Two D1 tables. `registrations` has these columns and no others:

| Column | Content |
|---|---|
| `token` | APNs device token |
| `platform` | `ios` or `macos` |
| `env` | `sandbox` or `production` |
| `hash` | Topic hash |
| `updated_at` | When the device last registered (Unix time) |
| `verified` | `1` once APNs has accepted a push to the token, else `0` (#8) |

`write_budget` (#10) has one row per UTC day: the day number and estimates of the rows
registrations wrote to D1 that day and, since #16, the rows they read. It holds no token,
hash, IP or per-request detail, and the daily job deletes past days, so only today's row
exists. It caps registration writes and reads so a flood of them can't use up the
database's daily quotas and stop every push.

**Not stored:** message IDs, message content, topic names, server URLs, IP addresses,
user agents, push history or delivery counts. `verified` is a single bit, set once and
never updated after that: it records neither when nor how often pushes were sent. It
exists so that made-up tokens can't push real devices out of the per-poll cap (#8).

## Retention

- A registration that hasn't been refreshed in **60 days** is deleted by a daily
  scheduled job (#2). The app re-registers on every launch. A re-registration that
  changes nothing refreshes the rows only once they're 7 days old (#10), so rows expire
  53 to 60 days after the app last registered.
- `DELETE /v1/registrations` deletes a device's rows immediately, and so does a `PUT`
  that leaves a hash out. On a day the write or read budget is spent (#10, #16), they're
  refused with `503` and nothing changes until the app retries.
- When APNs reports a token as invalid (`410 Unregistered`, `BadDeviceToken`,
  `DeviceTokenNotForTopic`), its rows are deleted (#3). On a day the write or read budget
  is spent, that waits for the next push to the token or for the 60-day expiry (#10, #16).
  So does a `DeviceTokenNotForTopic` token in a poll where no push was accepted (#13).
- D1 Time Travel keeps a point-in-time history of the database for 7 days on the free
  plan (30 on paid), so deleted rows can be restored from it until then. It's used only
  to undo a bad migration or deploy, and a restore brings back only rows that existed at
  the point restored to.
- **No other copy is kept** (#26): no export, dump or backup of the database outside D1,
  so nothing outlives the deletions above by more than that window. The deploy log
  records a Time Travel bookmark before each migration, which is an opaque position in
  that history, not data.

## Logging

- The relay's own logs contain **counts and status codes only**: never a hash, token,
  message ID or IP address. A poll request logs one line such as
  `poll: devices=2 capped=false sent=2 failed=0 invalid=0 notForTopic=0 held=0 refused=0`, and an
  error logs only its type (`poll: error=Error`), because an error message could quote a
  query or a token (#4). A request that fails because the rate limiter or D1 threw logs
  `route: error=<type>` the same way, and one refused for lack of a client IP logs
  `route: error=missing-client-ip` (#12).
- **Workers Logs is turned off** (`observability.enabled: false` in `wrangler.jsonc`),
  because its invocation logs would store each request's path, and the path is the
  topic hash.
- `wrangler tail` streams live requests, including paths, to whoever runs it. Nothing is
  kept. Use it only for debugging.

## Metrics

So that the relay's limits can raise an alert before users notice missed pushes (#15),
it writes **event counters** to Workers Analytics Engine (dataset `pondping_relay`;
`pondping_relay_preview` for the preview Worker). Each data point has the time Cloudflare
received it and these fields, and no others:

| Event | Written when | Fields |
|---|---|---|
| `fan-out` | A poll's fan-out found devices, or failed | Outcome (`pushed`, `no-apns`, `error`) and the counts from the log line: devices, capped, sent, failed, invalid, notForTopic, held, refused |
| `rate-limited` | A request is answered `429` | The limiter's scope: `poll-ip`, `poll-hash` or `registration-ip` |
| `over-capacity` | A registration is refused because the day's D1 budget is spent | Nothing else |
| `unavailable` | A request is answered `503 unavailable` | The cause: `dependency` or `missing-client-ip` |

**Not in a data point:** a hash, token, message ID, IP address, path or anything else
that could single out a topic, a device or a caller. A poll that finds no devices writes
nothing. Analytics Engine keeps data points for three months. The exact layout is in
`src/cloudflare/analytics-metrics.ts`.

One thing does follow from the timing: a `fan-out` point says that *some* topic with that
many devices got a message at that moment. Without the hash it can't say which, and the
relay already learns as much from each request it serves (see "Limits of the protection").

## What third parties can see

**Cloudflare** hosts the relay and terminates TLS, so it can see everything in the first
table: source IPs, paths (hashes), headers and timing, including for requests the relay
rejects. It also keeps its own aggregate analytics (request counts, status codes,
countries) in the dashboard. That's covered by Cloudflare's privacy policy, not ours, and
it's the reason the relay is designed so that what it sees is meaningless without the
ntfy server.

**Apple (APNs)** sees each device token, the payload (`hash`, `poll_id`, the placeholder
alert) and when it's sent, from Cloudflare's IP addresses.

**The ntfy server** sees none of this. The app fetches from it directly, as it would
without the relay.

## Limits of the protection

- **Guessable topic URLs.** The hash isn't secret if the topic is guessable: anyone can
  hash `https://ntfy.example.com/alerts` and compare. With the hash, an observer
  (Cloudflare, Apple, or anyone who obtained a database copy) can tell that the topic gets
  messages and when, and how many devices follow it. They still can't read messages. Use
  long random topic names.
- **Timing.** The relay, Cloudflare and Apple learn when messages are sent on a topic.
- **Spam.** Someone who knows a hash can POST to it and trigger "New message" pushes
  (rate limited per source IP). The app fetches the ID from the real server, finds
  nothing, and keeps the generic text. Their requests don't use up the real ntfy server's
  budget, so they can't stop its pushes.
