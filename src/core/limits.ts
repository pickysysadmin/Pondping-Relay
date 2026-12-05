// Limits from docs/API.md, "Limits". Keep the two in sync. Rate-limit thresholds live in
// wrangler.jsonc (Workers Rate Limiting bindings), not here.

/** Distinct hashes one device may register. */
export const MAX_HASHES = 200;

/** Largest accepted registration request body, in bytes. */
export const MAX_REGISTRATION_BODY_BYTES = 32 * 1024;

/** A registration not refreshed by a PUT for this long is deleted by the daily job. */
export const REGISTRATION_TTL_SECONDS = 60 * 24 * 60 * 60;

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
