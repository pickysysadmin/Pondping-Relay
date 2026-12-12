// What a handler gets besides the request. The host entry point (src/index.ts on
// Cloudflare) builds it from its own runtime, so the core never touches host APIs.

import type { ApnsSender, Metrics, RateLimiter, Storage } from "./ports.ts";

export interface RelayContext {
  storage: Storage;
  rateLimiter: RateLimiter;
  metrics: Metrics;
  /** Absent when the APNs key isn't configured (tests, `wrangler dev`). */
  apns?: ApnsSender | undefined;
  /** Current time in Unix seconds. */
  now(): number;
  /**
   * A number in [0, 1) for the rotating window of a capped poll (#20). Tests set it;
   * otherwise `crypto.getRandomValues` is used.
   */
  random?: (() => number) | undefined;
}

export interface RequestContext extends RelayContext {
  /** The caller's IP. Used only as a rate-limit key, never stored or logged. */
  clientIp: string;
  /**
   * Bearer secret for POST /v1/test-push. Set only on the preview Worker; when absent the
   * route answers 404, as if it didn't exist.
   */
  testPushSecret?: string | undefined;
  /**
   * Keeps `task` running after the response is sent (`ctx.waitUntil` on Workers). The
   * task must handle its own errors.
   */
  defer(task: Promise<unknown>): void;
}
