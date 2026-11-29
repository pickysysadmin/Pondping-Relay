// RateLimiter on Workers Rate Limiting. Each scope is its own binding in wrangler.jsonc,
// which also holds the thresholds.

import type { RateLimiter, RateLimitScope } from "../core/ports.ts";

export class WorkersRateLimiter implements RateLimiter {
  private readonly bindings: Record<RateLimitScope, RateLimit>;

  constructor(env: Env) {
    this.bindings = {
      "poll-hash": env.POLL_HASH_LIMITER,
      "poll-ip": env.POLL_IP_LIMITER,
      "registration-ip": env.REGISTRATION_IP_LIMITER,
    };
  }

  async allow(scope: RateLimitScope, key: string): Promise<boolean> {
    const { success } = await this.bindings[scope].limit({ key });
    return success;
  }
}
