// Limits from docs/API.md, "Limits". Keep the two in sync. Rate-limit thresholds live in
// wrangler.jsonc (Workers Rate Limiting bindings), not here.

/** Distinct hashes one device may register. */
export const MAX_HASHES = 200;

/** Largest accepted registration request body, in bytes. */
export const MAX_REGISTRATION_BODY_BYTES = 32 * 1024;

/** A registration not refreshed by a PUT for this long is deleted by the daily job. */
export const REGISTRATION_TTL_SECONDS = 60 * 24 * 60 * 60;

/**
 * A PUT that changes nothing (same hashes, platform and env) writes nothing, unless the
 * token's oldest row was last written this long ago (#10). Then it refreshes the rows.
 * So a registration expires 53 to 60 days after the device's last PUT. Matches the
 * app's background keep-fresh interval (eric/Pondping#13, `PushRegistrar.staleAfter`).
 */
export const REGISTRATION_REFRESH_SECONDS = 7 * 24 * 60 * 60;

/**
 * Estimated D1 rows written that registrations may use per UTC day, all callers together
 * (#10). Half of the Workers Free plan's 100k a day, which is per account: the rest is
 * for the poll path, the expiry job and the preview Worker. Past it, PUT and DELETE
 * answer 503 until 00:00 UTC. Raise it on Workers Paid (#7).
 */
export const REGISTRATION_WRITE_BUDGET_PER_DAY = 50_000;

/**
 * What a registration write is charged against the budget, in D1 rows written. Measured
 * on local D1 (2026-12-05): inserting a row writes 3 (the table, the primary-key index
 * and `registrations_hash`), updating `updated_at`, `env` or `verified` writes 1, and
 * deleting writes 1. Deletes are charged 3 in case production D1 counts index entries
 * there too. Every row a PUT leaves with a fresh `updated_at` is also charged now for
 * the writes it will cause later without a charge of its own: being marked verified (1)
 * and being deleted by the expiry job (3). So the expiry job, which never asks the budget,
 * deletes at most what was charged for it 60 days earlier (docs/decisions.md, #10).
 */
export const WRITE_COST = {
  /** A hash new to the token: insert 3, later verify 1, later expiry 3. */
  newRow: 7,
  /** A hash the token keeps: update 1, later verify 1, later expiry 3. */
  keptRow: 5,
  /** A row deleted now, by a PUT that leaves it out, DELETE or a dead APNs token. */
  deletedRow: 3,
  /** The budget's own counter row, written once per charged call. */
  call: 1,
} as const;

/**
 * APNs requests one poll request may make in total, first attempts and retries together.
 * The Workers Free plan allows 50 external subrequests per invocation, and work in
 * `waitUntil` counts toward the same invocation. D1 and the rate limiter are Cloudflare
 * services with their own, larger budget. Raise this on Workers Paid (10,000 by default).
 */
export const APNS_REQUESTS_PER_POLL = 50;

/**
 * Devices pushed per poll request: verified ones (APNs has accepted a push to them)
 * first, then the most recently registered (#8). Each gets its first attempt; retries and
 * re-signs share the APNS_REQUESTS_PER_POLL left over.
 */
export const MAX_DEVICES_PER_POLL = 40;

/** APNs sends in flight at once. Workers allow 6 open connections per invocation. */
export const APNS_CONCURRENCY = 6;

/** `Retry-After` on a 429: the rate limiters' period (wrangler.jsonc). */
export const RATE_LIMIT_RETRY_AFTER_SECONDS = 60;

/**
 * apns-expiration: how long APNs keeps trying an offline device. 12 hours, ntfy's default
 * `cache-duration`: after that the app's poll fetch would usually find the message gone.
 */
export const APNS_EXPIRATION_SECONDS = 12 * 60 * 60;

/** Wait before the single retry of an APNs send that got 429, 5xx or a network error. */
export const APNS_RETRY_DELAY_MS = 1000;
