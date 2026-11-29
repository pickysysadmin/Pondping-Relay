// What a handler gets besides the request. The host entry point (src/index.ts on
// Cloudflare) builds it from its own runtime, so the core never touches host APIs.

import type { RateLimiter, Storage } from "./ports.ts";

export interface RelayContext {
  storage: Storage;
  rateLimiter: RateLimiter;
  /** Current time in Unix seconds. */
  now(): number;
}

export interface RequestContext extends RelayContext {
  /** The caller's IP. Used only as a rate-limit key, never stored or logged. */
  clientIp: string;
}
