// Limits from docs/API.md, "Limits". Keep the two in sync. Rate-limit thresholds live in
// wrangler.jsonc (Workers Rate Limiting bindings), not here.

/** Distinct hashes one device may register. */
export const MAX_HASHES = 200;

/** Largest accepted registration request body, in bytes. */
export const MAX_REGISTRATION_BODY_BYTES = 32 * 1024;

/** A registration not refreshed by a PUT for this long is deleted by the daily job. */
export const REGISTRATION_TTL_SECONDS = 60 * 24 * 60 * 60;

/** `Retry-After` on a 429: the rate limiters' period (wrangler.jsonc). */
export const RATE_LIMIT_RETRY_AFTER_SECONDS = 60;
