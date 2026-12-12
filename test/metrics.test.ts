// The relay's event counters (#15): what each event records, that nothing identifying is
// in it, and the Analytics Engine data-point layout the Cloudflare alerts query.

import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { AnalyticsEngineMetrics, dataPoint } from "../src/cloudflare/analytics-metrics.ts";
import { FetchApnsSender } from "../src/core/apns.ts";
import { APNS_REQUESTS_PER_POLL, MAX_DEVICES_PER_POLL } from "../src/core/limits.ts";
import { fanOut } from "../src/core/poll.ts";
import type { Device, FanOutCounts, MetricEvent } from "../src/core/ports.ts";
import { route } from "../src/core/router.ts";
import { stubContext, testKey } from "./stubs.ts";

const BASE = "https://relay.test";
const HASH = "a".repeat(64);
const POLL_ID = "abcDEF123456";
const TOKEN = "ab".repeat(32);

function device(n: number): Device {
  return { token: n.toString(16).padStart(64, "0"), platform: "ios", env: "production" };
}

async function register(ctx: Pick<ReturnType<typeof stubContext>, "storage">, count: number) {
  for (let i = 0; i < count; i++) await ctx.storage.replaceRegistrations(device(i), [HASH], 1_000 + i);
}

function poll(): Request {
  return new Request(`${BASE}/${HASH}`, { method: "POST", headers: { "x-poll-id": POLL_ID } });
}

function registration(method: "PUT" | "DELETE"): Request {
  const body =
    method === "PUT" ? { token: TOKEN, platform: "ios", env: "production", hashes: [HASH] } : { token: TOKEN };
  return new Request(`${BASE}/v1/registrations`, { method, body: JSON.stringify(body) });
}

const ZERO: FanOutCounts = {
  devices: 0,
  capped: false,
  sent: 0,
  failed: 0,
  invalid: 0,
  notForTopic: 0,
  held: 0,
  refused: 0,
};

describe("fan-out metrics", () => {
  it("records one event per fan-out that found devices, with its counts", async () => {
    const ctx = stubContext();
    await register(ctx, 3);
    await fanOut(ctx, HASH, POLL_ID);
    expect(ctx.metrics.events).toEqual([
      { kind: "fan-out", outcome: "pushed", counts: { ...ZERO, devices: 3, sent: 3 } },
    ]);
  });

  it("records nothing for a fan-out that found no devices", async () => {
    const ctx = stubContext();
    await fanOut(ctx, HASH, POLL_ID);
    expect(ctx.metrics.events).toEqual([]);
  });

  it("records a capped fan-out", async () => {
    const ctx = stubContext();
    await register(ctx, MAX_DEVICES_PER_POLL + 1);
    await fanOut(ctx, HASH, POLL_ID);
    expect(ctx.metrics.events).toMatchObject([
      { kind: "fan-out", outcome: "pushed", counts: { devices: MAX_DEVICES_PER_POLL, capped: true } },
    ]);
  });

  it("counts retries refused by the per-poll APNs request budget", async () => {
    const ctx = stubContext();
    await register(ctx, MAX_DEVICES_PER_POLL);
    const { pem } = await testKey();
    const sender = new FetchApnsSender({
      credentials: { keyId: "ABC123DEFG", teamId: "8WB2PKB5YF", privateKeyPem: pem },
      topic: "ca.pickysysadmin.Pondping",
      now: () => 1_800_000_000,
      sleep: async () => {},
      fetch: async () => new Response(JSON.stringify({ reason: "ServiceUnavailable" }), { status: 503 }),
    });

    const counts = await fanOut({ ...ctx, apns: sender }, HASH, POLL_ID);
    // Each device wants one retry; the budget has room for only some of them.
    const refused = MAX_DEVICES_PER_POLL - (APNS_REQUESTS_PER_POLL - MAX_DEVICES_PER_POLL);
    expect(counts.refused).toBe(refused);
    expect(ctx.metrics.events).toMatchObject([
      { kind: "fan-out", outcome: "pushed", counts: { failed: MAX_DEVICES_PER_POLL, refused } },
    ]);
  });

  it("records a fan-out whose storage threw as an error, even with no devices counted", async () => {
    const ctx = stubContext();
    ctx.storage.updatedAtRanges = async () => {
      throw new Error("D1_ERROR: daily limit");
    };
    await fanOut(ctx, HASH, POLL_ID);
    expect(ctx.metrics.events).toEqual([{ kind: "fan-out", outcome: "error", counts: ZERO }]);
  });

  it("records a fan-out with devices but no APNs sender", async () => {
    const ctx = { ...stubContext(), apns: undefined };
    await register(ctx, 2);
    await fanOut(ctx, HASH, POLL_ID);
    expect(ctx.metrics.events).toEqual([
      { kind: "fan-out", outcome: "no-apns", counts: { ...ZERO, devices: 2 } },
    ]);
  });
});

describe("rate-limit, budget and unavailable metrics", () => {
  it("records a 429 with its scope for each limiter", async () => {
    // poll-ip: the first check denies.
    const ip = stubContext();
    ip.rateLimiter.deny = true;
    expect((await route(poll(), ip)).status).toBe(429);
    expect(ip.metrics.events).toEqual([{ kind: "rate-limited", scope: "poll-ip" }]);

    // poll-hash: only the hash check denies.
    const hash = stubContext();
    hash.rateLimiter.allow = async (scope) => scope !== "poll-hash";
    expect((await route(poll(), hash)).status).toBe(429);
    expect(hash.metrics.events).toEqual([{ kind: "rate-limited", scope: "poll-hash" }]);

    const reg = stubContext();
    reg.rateLimiter.deny = true;
    expect((await route(registration("PUT"), reg)).status).toBe(429);
    expect(reg.metrics.events).toEqual([{ kind: "rate-limited", scope: "registration-ip" }]);
  });

  it("records a registration refused because the day's budget is spent", async () => {
    for (const method of ["PUT", "DELETE"] as const) {
      const ctx = stubContext();
      ctx.storage.budgetUsed = async () => ({ writes: Number.MAX_SAFE_INTEGER, reads: 0 });
      const response = await route(registration(method), ctx);
      expect(response.status).toBe(503);
      expect(ctx.metrics.events).toEqual([{ kind: "over-capacity" }]);
    }
  });

  it("records 503 unavailable with its cause", async () => {
    const noIp = { ...stubContext(), clientIp: null };
    await route(poll(), noIp);
    expect(noIp.metrics.events).toEqual([{ kind: "unavailable", cause: "missing-client-ip" }]);

    const broken = stubContext();
    broken.rateLimiter.allow = async () => {
      throw new Error("limiter down");
    };
    expect((await route(poll(), broken)).status).toBe(503);
    expect(broken.metrics.events).toEqual([{ kind: "unavailable", cause: "dependency" }]);
  });

  it("records nothing for an ordinary request", async () => {
    const ctx = stubContext();
    expect((await route(poll(), ctx)).status).toBe(200);
    await ctx.settle();
    expect((await route(registration("PUT"), ctx)).status).toBe(204);
    expect(ctx.metrics.events).toEqual([]);
  });
});

describe("Analytics Engine data points", () => {
  it("lays out a fan-out as kind, outcome and eight counts", () => {
    const counts: FanOutCounts = {
      devices: 40,
      capped: true,
      sent: 30,
      failed: 6,
      invalid: 4,
      notForTopic: 2,
      held: 1,
      refused: 5,
    };
    expect(dataPoint({ kind: "fan-out", outcome: "pushed", counts })).toEqual({
      indexes: ["fan-out"],
      blobs: ["fan-out", "pushed"],
      doubles: [40, 1, 30, 6, 4, 2, 1, 5],
    });
  });

  it("lays out the other kinds with their detail and zero counts", () => {
    const zeros = [0, 0, 0, 0, 0, 0, 0, 0];
    expect(dataPoint({ kind: "rate-limited", scope: "poll-hash" })).toEqual({
      indexes: ["rate-limited"],
      blobs: ["rate-limited", "poll-hash"],
      doubles: zeros,
    });
    expect(dataPoint({ kind: "over-capacity" })).toEqual({
      indexes: ["over-capacity"],
      blobs: ["over-capacity", ""],
      doubles: zeros,
    });
    expect(dataPoint({ kind: "unavailable", cause: "dependency" })).toEqual({
      indexes: ["unavailable"],
      blobs: ["unavailable", "dependency"],
      doubles: zeros,
    });
  });

  it("never carries a hash, token, poll ID or IP", async () => {
    // Drive every kind through a real request path, then look at what would be written.
    const ctx = stubContext();
    await register(ctx, MAX_DEVICES_PER_POLL + 1);
    await fanOut(ctx, HASH, POLL_ID);
    ctx.rateLimiter.deny = true;
    await route(poll(), ctx);
    await route(registration("PUT"), ctx);
    await route(poll(), { ...ctx, clientIp: null });

    const written = JSON.stringify(ctx.metrics.events.map((e: MetricEvent) => dataPoint(e)));
    expect(ctx.metrics.events.length).toBeGreaterThanOrEqual(4);
    for (const secret of [HASH, POLL_ID, TOKEN, device(0).token, ctx.clientIp]) {
      expect(written).not.toContain(secret);
    }
  });

  it("writes through the binding, and never throws when the write does", () => {
    const points: AnalyticsEngineDataPoint[] = [];
    new AnalyticsEngineMetrics({ writeDataPoint: (p) => void points.push(p!) }).record({
      kind: "over-capacity",
    });
    expect(points).toEqual([dataPoint({ kind: "over-capacity" })]);

    const throwing = new AnalyticsEngineMetrics({
      writeDataPoint: () => {
        throw new Error("over quota");
      },
    });
    expect(() => throwing.record({ kind: "over-capacity" })).not.toThrow();
    expect(() => new AnalyticsEngineMetrics(undefined).record({ kind: "over-capacity" })).not.toThrow();
  });

  it("is bound in the Worker", async () => {
    expect(env.METRICS).toBeDefined();
    // A request that records an event still answers normally through the real binding.
    const response = await exports.default.fetch(
      new Request(`${BASE}/${HASH}`, { method: "POST", headers: { "x-poll-id": POLL_ID } }),
    );
    expect(response.status).toBe(503);
  });
});
