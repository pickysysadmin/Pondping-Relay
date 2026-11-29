// Formats fixed by ntfy (docs/API.md).

/** SHA-256 of `<base-url>/<topic>` as 64 lowercase hex characters (ntfy forwardPollRequest). */
export const HASH_PATTERN = /^[0-9a-f]{64}$/;

/** ntfy message ID: 12 characters from [A-Za-z0-9] (ntfy model.messageIDLength). */
export const POLL_ID_PATTERN = /^[A-Za-z0-9]{12}$/;

/**
 * APNs device token as hex. 32 bytes today, but Apple says not to hard-code the length,
 * so 64-200 characters, either case (docs/API.md).
 */
export const TOKEN_PATTERN = /^[0-9a-fA-F]{64,200}$/;

export function isToken(value: string): boolean {
  return TOKEN_PATTERN.test(value);
}

export function isHash(value: string): boolean {
  return HASH_PATTERN.test(value);
}

export function isPollId(value: string): boolean {
  return POLL_ID_PATTERN.test(value);
}
