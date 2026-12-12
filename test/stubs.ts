// Test stubs for the ports in src/core/ports.ts (CLAUDE.md, "Portable").

import type { RequestContext } from "../src/core/context.ts";
import type { ApnsPayload } from "../src/core/payload.ts";
import type {
  ApnsResult,
  ApnsSender,
  BudgetCount,
  Device,
  MetricEvent,
  Metrics,
  RateLimiter,
  RateLimitScope,
  SendOptions,
  Storage,
  TokenRow,
} from "../src/core/ports.ts";

interface Row extends Device {
  hash: string;
  updated_at: number;
  verified: boolean;
}

/** In-memory Storage with the same semantics as D1Storage. */
export class MemoryStorage implements Storage {
  rows: Row[] = [];
  /** Write count per UTC day, as in the write_budget table's `rows`. */
  budget = new Map<number, number>();
  /** Read count per UTC day, as in the write_budget table's `reads` (#16). */
  reads = new Map<number, number>();
  /** Calls that write registration rows: replaceRegistrations and deleteToken. */
  writes = 0;
  /** Calls of registrationsOf: each reads the token's rows. */
  tokenReads = 0;

  async registrationsOf(token: string): Promise<TokenRow[]> {
    this.tokenReads++;
    return this.rows
      .filter((r) => r.token === token)
      .map(({ hash, platform, env, updated_at }) => ({ hash, platform, env, updatedAt: updated_at }));
  }

  async budgetUsed(day: number): Promise<BudgetCount> {
    return { writes: this.budget.get(day) ?? 0, reads: this.reads.get(day) ?? 0 };
  }

  async reserveWrites(day: number, cost: BudgetCount, writeCap: number) {
    if ((this.budget.get(day) ?? 0) + cost.writes > writeCap) return false;
    await this.chargeBudget(day, cost);
    return true;
  }

  async chargeBudget(day: number, cost: BudgetCount) {
    this.budget.set(day, (this.budget.get(day) ?? 0) + cost.writes);
    this.reads.set(day, (this.reads.get(day) ?? 0) + cost.reads);
  }

  async deleteWriteBudgetBefore(day: number) {
    for (const d of this.budget.keys()) if (d < day) this.budget.delete(d);
    for (const d of this.reads.keys()) if (d < day) this.reads.delete(d);
  }

  async ping() {}

  async replaceRegistrations(device: Device, hashes: readonly string[], now: number) {
    this.writes++;
    // The verified bit survives a PUT unless the env changes, as in D1Storage.
    const verified = this.rows.some(
      (r) => r.token === device.token && r.env === device.env && r.verified,
    );
    this.rows = this.rows.filter((r) => r.token !== device.token);
    for (const hash of hashes) this.rows.push({ ...device, hash, updated_at: now, verified });
  }

  async markVerified(device: Device) {
    for (const r of this.rows) if (r.token === device.token && r.env === device.env) r.verified = true;
  }

  async deleteToken(token: string, notAfter?: number) {
    this.writes++;
    this.rows = this.rows.filter(
      (r) => r.token !== token || (notAfter !== undefined && r.updated_at > notAfter),
    );
  }

  async updatedAtRanges(hash: string) {
    const range = (verified: boolean) => {
      const times = this.rows
        .filter((r) => r.hash === hash && r.verified === verified)
        .map((r) => r.updated_at);
      return times.length === 0
        ? undefined
        : { oldest: Math.min(...times), newest: Math.max(...times) };
    };
    const verified = range(true);
    const unverified = range(false);
    return { ...(verified && { verified }), ...(unverified && { unverified }) };
  }

  async devicesForHashSlice(
    hash: string,
    verified: boolean,
    side: "older" | "newer",
    pivot: number,
    limit: number,
  ) {
    return this.rows
      .filter(
        (r) =>
          r.hash === hash &&
          r.verified === verified &&
          (side === "older" ? r.updated_at <= pivot : r.updated_at > pivot),
      )
      .sort((a, b) => b.updated_at - a.updated_at)
      .slice(0, limit)
      .map(({ token, platform, env, verified }) => ({ token, platform, env, verified }));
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

/** Keeps every recorded event. */
export class StubMetrics implements Metrics {
  events: MetricEvent[] = [];

  record(event: MetricEvent) {
    this.events.push(event);
  }
}

/** Answers every send with `result`; records every call. */
export class StubApnsSender implements ApnsSender {
  result: ApnsResult = { kind: "sent" };
  sent: [Device, ApnsPayload][] = [];

  async send(device: Device, payload: ApnsPayload, _options?: SendOptions) {
    this.sent.push([device, payload]);
    return this.result;
  }
}

export function stubContext(now = 1_800_000_000): RequestContext & {
  storage: MemoryStorage;
  rateLimiter: StubRateLimiter;
  metrics: StubMetrics;
  apns: StubApnsSender;
  deferred: Promise<unknown>[];
  /** Waits for everything passed to `defer` so far. */
  settle(): Promise<void>;
} {
  const deferred: Promise<unknown>[] = [];
  return {
    storage: new MemoryStorage(),
    rateLimiter: new StubRateLimiter(),
    metrics: new StubMetrics(),
    apns: new StubApnsSender(),
    now: () => now,
    // A capped poll's window starts at the newest row, as before #20. Tests of the
    // rotation set their own.
    random: () => 0,
    clientIp: "192.0.2.1",
    deferred,
    defer: (task) => void deferred.push(task),
    settle: async () => void (await Promise.all(deferred)),
  };
}

/** A throwaway P-256 key, as a .p8-style PEM plus its public half for verifying. */
export async function testKey(): Promise<{ pem: string; publicKey: CryptoKey }> {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const der = new Uint8Array(
    (await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer,
  );
  const b64 = btoa(String.fromCharCode(...der));
  const lines = b64.match(/.{1,64}/g)!.join("\n");
  return {
    pem: `-----BEGIN PRIVATE KEY-----\n${lines}\n-----END PRIVATE KEY-----\n`,
    publicKey: pair.publicKey,
  };
}
