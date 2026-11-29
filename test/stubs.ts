// Test stubs for the ports in src/core/ports.ts (CLAUDE.md, "Portable").

import type { RequestContext } from "../src/core/context.ts";
import type { ApnsPayload } from "../src/core/payload.ts";
import type {
  ApnsResult,
  ApnsSender,
  Device,
  RateLimiter,
  RateLimitScope,
  Storage,
} from "../src/core/ports.ts";

interface Row extends Device {
  hash: string;
  updated_at: number;
}

/** In-memory Storage with the same semantics as D1Storage. */
export class MemoryStorage implements Storage {
  rows: Row[] = [];

  async replaceRegistrations(device: Device, hashes: readonly string[], now: number) {
    this.rows = this.rows.filter((r) => r.token !== device.token);
    for (const hash of hashes) this.rows.push({ ...device, hash, updated_at: now });
  }

  async deleteToken(token: string) {
    this.rows = this.rows.filter((r) => r.token !== token);
  }

  async devicesForHash(hash: string, limit: number) {
    return this.rows
      .filter((r) => r.hash === hash)
      .sort((a, b) => b.updated_at - a.updated_at)
      .slice(0, limit)
      .map(({ token, platform, env }) => ({ token, platform, env }));
  }

  async deleteStale(before: number) {
    const kept = this.rows.filter((r) => r.updated_at >= before);
    const removed = this.rows.length - kept.length;
    this.rows = kept;
    return removed;
  }
}

/** Allows everything until `deny` is set; records every call. */
export class StubRateLimiter implements RateLimiter {
  deny = false;
  calls: [RateLimitScope, string][] = [];

  async allow(scope: RateLimitScope, key: string) {
    this.calls.push([scope, key]);
    return !this.deny;
  }
}

/** Answers every send with `result`; records every call. */
export class StubApnsSender implements ApnsSender {
  result: ApnsResult = { kind: "sent" };
  sent: [Device, ApnsPayload][] = [];

  async send(device: Device, payload: ApnsPayload) {
    this.sent.push([device, payload]);
    return this.result;
  }
}

export function stubContext(now = 1_800_000_000): RequestContext & {
  storage: MemoryStorage;
  rateLimiter: StubRateLimiter;
  apns: StubApnsSender;
} {
  return {
    storage: new MemoryStorage(),
    rateLimiter: new StubRateLimiter(),
    apns: new StubApnsSender(),
    now: () => now,
    clientIp: "192.0.2.1",
  };
}
