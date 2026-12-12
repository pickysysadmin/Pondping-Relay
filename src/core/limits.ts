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
 * on local D1 (2026-12-05, after #16's index): inserting a row writes 3 (the table, the
 * primary-key index and `registrations_hash_rank`), an upsert that sets `updated_at`
 * writes 2 and marking a row verified writes 2 (both columns are in that index), and
 * deleting writes 1. Deletes are charged 3 in case production D1 counts index entries
 * there too. Every row a PUT leaves with a fresh `updated_at` is also charged now for
 * the writes it will cause later without a charge of its own: being marked verified (2)
 * and being deleted by the expiry job (3). So the expiry job, which never asks the budget,
 * deletes at most what was charged for it 60 days earlier (docs/decisions.md, #10).
 */
export const WRITE_COST = {
  /** A hash new to the token: insert 3, later verify 2, later expiry 3. */
  newRow: 8,
  /** A hash the token keeps: update 2, later verify 2, later expiry 3. */
  keptRow: 7,
  /** A row deleted now, by a PUT that leaves it out, DELETE or a dead APNs token. */
  deletedRow: 3,
  /** The budget's own counter row, written once per charged call. */
  call: 1,
} as const;

/**
 * Estimated D1 rows read that registrations may use per UTC day, all callers together
 * (#16). The Free plan allows 5M a day per account, and past it every D1 query fails,
 * writes included. An unchanged PUT writes nothing, so the write budget doesn't bound it,
 * and it reads all of the token's rows. Sized so that reads run out no sooner than the
 * 100k requests a day do, however those requests are split between polls and
 * registrations (docs/decisions.md, #16). Past it, PUT and DELETE answer 503 until 00:00
 * UTC. Raise it on Workers Paid (#7).
 */
export const REGISTRATION_READ_BUDGET_PER_DAY = 400_000;

/**
 * Rows read by the budget check that comes before a registration read: one lookup of
 * today's budget row (measured on local D1, 2026-12-05). A token's own rows are charged
 * one read each on top.
 */
export const BUDGET_CHECK_READS = 1;

/**
 * APNs requests one poll request may make in total, first attempts and retries together.
 * The Workers Free plan allows 50 external subrequests per invocation, and work in
 * `waitUntil` counts toward the same invocation. D1 and the rate limiter are Cloudflare
 * services with their own, larger budget. Raise this on Workers Paid (10,000 by default).
 */
export const APNS_REQUESTS_PER_POLL = 50;

/**
 * Devices pushed per poll request: verified ones (APNs has accepted a push to them)
 * first (#8), and within the group that overflows, a window that moves from poll to poll
 * (#20, `devicesToPush` in src/core/poll.ts). Each gets its first attempt; retries and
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
