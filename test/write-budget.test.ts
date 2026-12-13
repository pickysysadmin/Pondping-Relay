// The D1 write budget, the unchanged-PUT skip and the /64 registration key (#10).

import { createExecutionContext, createScheduledController } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import worker from "../src/index.ts";
import { D1Storage } from "../src/cloudflare/d1-storage.ts";
import { registrationRateKey } from "../src/core/client-key.ts";
import {
  BUDGET_CHECK_READS,
  REGISTRATION_REFRESH_SECONDS,
  REGISTRATION_WRITE_BUDGET_PER_DAY,
  WRITE_COST,
} from "../src/core/limits.ts";
import { apnsPayload } from "../src/core/payload.ts";
import { pushToDevice } from "../src/core/push.ts";
import { expireStaleRegistrations } from "../src/core/registrations.ts";
import { route } from "../src/core/router.ts";
import { utcDay } from "../src/core/write-budget.ts";
import { stubContext } from "./stubs.ts";

const BASE = "https://relay.test";
const TOKEN = "ab".repeat(32);
const H1 = "1".repeat(64);
const H2 = "2".repeat(64);
const H3 = "3".repeat(64);
const NOW = 1_800_000_000; // stubContext's default clock
const TODAY = utcDay(NOW);
const CAP = REGISTRATION_WRITE_BUDGET_PER_DAY;

function registration(method: "PUT" | "DELETE", body: object): Request {
  return new Request(BASE + "/v1/registrations", {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function put(body: object = {}) {
  return registration("PUT", { token: TOKEN, platform: "ios", env: "production", hashes: [H1, H2], ...body });
}

describe("PUT skips writes when nothing changed", () => {
  it("writes nothing for the same set, platform and env within the refresh interval", async () => {
    const ctx = stubContext();
    expect((await route(put(), ctx)).status).toBe(204);
    const charged = ctx.storage.budget.get(TODAY)!;

    // Order and duplicates don't make it a change.
    expect((await route(put({ hashes: [H2, H1, H1] }), ctx)).status).toBe(204);
    expect(ctx.storage.writes).toBe(1);
    // Only the budget counter is written, to charge the rows read (#16).
    expect(ctx.storage.budget.get(TODAY)).toBe(charged + WRITE_COST.call);
  });

  it("refreshes the rows once the oldest is REGISTRATION_REFRESH_SECONDS old", async () => {
    const ctx = stubContext();
    await route(put(), ctx);
    ctx.storage.rows[0]!.updated_at = NOW - REGISTRATION_REFRESH_SECONDS + 1;
    await route(put(), ctx);
    expect(ctx.storage.writes).toBe(1);

    ctx.storage.rows[0]!.updated_at = NOW - REGISTRATION_REFRESH_SECONDS;
    await route(put(), ctx);
    expect(ctx.storage.writes).toBe(2);
    expect(ctx.storage.rows.every((r) => r.updated_at === NOW)).toBe(true);
  });

  it.each([
    ["a hash added", { hashes: [H1, H2, H3] }],
    ["a hash removed", { hashes: [H1] }],
    ["a hash swapped", { hashes: [H1, H3] }],
    ["the platform", { platform: "macos" }],
    ["the env", { env: "sandbox" }],
  ])("writes when %s changes", async (_name, change) => {
    const ctx = stubContext();
    await route(put(), ctx);
    expect((await route(put(change), ctx)).status).toBe(204);
    expect(ctx.storage.writes).toBe(2);
  });

  it("writes nothing for an empty set on a token with no rows", async () => {
    const ctx = stubContext();
    expect((await route(put({ hashes: [] }), ctx)).status).toBe(204);
    expect(ctx.storage.writes).toBe(0);
    expect(ctx.storage.budget.size).toBe(0);
  });
});

describe("the daily write budget", () => {
  it("charges each write by rows added, kept and removed, plus the counter", async () => {
    const ctx = stubContext();
    await route(put({ hashes: [H1, H2] }), ctx);
    const first = 2 * WRITE_COST.newRow + WRITE_COST.call;
    expect(ctx.storage.budget.get(TODAY)).toBe(first);

    await route(put({ hashes: [H2, H3] }), ctx); // H2 kept, H3 added, H1 removed
    const second = WRITE_COST.keptRow + WRITE_COST.newRow + WRITE_COST.deletedRow + WRITE_COST.call;
    expect(ctx.storage.budget.get(TODAY)).toBe(first + second);

    await route(registration("DELETE", { token: TOKEN }), ctx);
    const third = 2 * WRITE_COST.deletedRow + WRITE_COST.call;
    expect(ctx.storage.budget.get(TODAY)).toBe(first + second + third);
  });

  it("refuses a PUT that would pass the cap with 503 before writing, until 00:00 UTC", async () => {
    const ctx = stubContext();
    ctx.storage.budget.set(TODAY, CAP - 2 * WRITE_COST.newRow); // one short of this PUT
    const response = await route(put(), ctx);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: "over_capacity" });
    expect(Number(response.headers.get("retry-after"))).toBe((TODAY + 1) * 86400 - NOW);
    expect(ctx.storage.writes).toBe(0);
    expect(ctx.storage.rows).toEqual([]);
    expect(ctx.storage.budget.get(TODAY)).toBe(CAP - 2 * WRITE_COST.newRow);

    // Exactly at the cap is allowed.
    ctx.storage.budget.set(TODAY, CAP - 2 * WRITE_COST.newRow - WRITE_COST.call);
    expect((await route(put(), ctx)).status).toBe(204);
    expect(ctx.storage.budget.get(TODAY)).toBe(CAP);
  });

  it("starts afresh on the next UTC day", async () => {
    const ctx = stubContext(NOW + 86400);
    ctx.storage.budget.set(TODAY, CAP);
    expect((await route(put(), ctx)).status).toBe(204);
  });

  it("refuses a DELETE past the cap and keeps the rows", async () => {
    const ctx = stubContext();
    await route(put(), ctx);
    ctx.storage.budget.set(TODAY, CAP - WRITE_COST.call); // room for the counter, not the delete

    const refused = await route(registration("DELETE", { token: TOKEN }), ctx);
    expect(refused.status).toBe(503);
    expect(ctx.storage.rows).toHaveLength(2);
    // The rows it read are still charged (#16).
    expect(ctx.storage.budget.get(TODAY)).toBe(CAP);
  });

  it("answers an unknown token's DELETE without charging it, while the budget has room", async () => {
    const ctx = stubContext();
    expect((await route(registration("DELETE", { token: "cd".repeat(32) }), ctx)).status).toBe(204);
    expect(ctx.storage.budget.size).toBe(0);
  });

  it("refuses even an unchanged PUT, without reading the token's rows, once the budget is spent (#16)", async () => {
    const ctx = stubContext();
    await route(put(), ctx);
    ctx.storage.budget.set(TODAY, CAP);
    const before = ctx.storage.tokenReads;
    const response = await route(put(), ctx);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: "over_capacity" });
    expect(ctx.storage.tokenReads).toBe(before);
  });

  it("skips a dead token's delete past the cap, and charges it within", async () => {
    let now = NOW;
    const ctx = { ...stubContext(), now: () => now };
    await route(put(), ctx);
    now += 1; // the delete spares rows written in the second of the send (#25)
    ctx.apns.result = { kind: "invalid-token" };
    const device = { token: TOKEN, platform: "ios", env: "production" } as const;

    ctx.storage.budget.set(TODAY, CAP);
    expect(await pushToDevice(ctx, device, apnsPayload(H1, "abcdefghijkl"))).toEqual({
      kind: "invalid-token",
    });
    expect(ctx.storage.rows).toHaveLength(2);

    ctx.storage.budget.set(TODAY, 0);
    await pushToDevice(ctx, device, apnsPayload(H1, "abcdefghijkl"));
    expect(ctx.storage.rows).toEqual([]);
    expect(ctx.storage.budget.get(TODAY)).toBe(2 * WRITE_COST.deletedRow + WRITE_COST.call);
  });

  it("the expiry job drops past days' counts and keeps today's", async () => {
    const ctx = stubContext();
    ctx.storage.budget.set(TODAY - 2, 5).set(TODAY - 1, 6).set(TODAY, 7);
    await expireStaleRegistrations(ctx);
    expect([...ctx.storage.budget]).toEqual([[TODAY, 7]]);
  });
});

describe("D1Storage write budget", () => {
  const storage = () => new D1Storage(env.DB);

  beforeEach(async () => {
    await env.DB.exec("DELETE FROM write_budget");
    await env.DB.exec("DELETE FROM registrations");
  });

  async function budgetRows() {
    const { results } = await env.DB.prepare("SELECT day, rows, reads FROM write_budget ORDER BY day").run();
    return results;
  }

  const cost = (writes: number, reads = 0) => ({ writes, reads });

  it("adds up to the cap, refuses past it without writing, and keeps days apart", async () => {
    const s = storage();
    expect(await s.reserveWrites(1, cost(60, 7), 100)).toBe(true);
    expect(await s.reserveWrites(1, cost(40, 3), 100)).toBe(true);
    expect(await s.reserveWrites(1, cost(1, 1000), 100)).toBe(false);
    expect(await s.reserveWrites(2, cost(101), 100)).toBe(false);
    expect(await s.reserveWrites(2, cost(5, 2), 100)).toBe(true);
    expect(await budgetRows()).toEqual([
      { day: 1, rows: 100, reads: 10 },
      { day: 2, rows: 5, reads: 2 },
    ]);
  });

  it("charges without a cap, and reports what a day has used", async () => {
    const s = storage();
    expect(await s.budgetUsed(1)).toEqual({ writes: 0, reads: 0 });
    await s.chargeBudget(1, cost(1, 201));
    await s.reserveWrites(1, cost(99), 100);
    await s.chargeBudget(1, cost(1, 5)); // past the write cap: charged anyway
    expect(await s.budgetUsed(1)).toEqual({ writes: 101, reads: 206 });
  });

  it("deletes past days only", async () => {
    const s = storage();
    for (const day of [1, 2, 3]) await s.reserveWrites(day, cost(1), 100);
    await s.deleteWriteBudgetBefore(3);
    expect(await budgetRows()).toEqual([{ day: 3, rows: 1, reads: 0 }]);
  });

  it("returns a token's rows from registrationsOf", async () => {
    const s = storage();
    await s.replaceRegistrations({ token: TOKEN, platform: "macos", env: "sandbox" }, [H1, H2], 42);
    const rows = await s.registrationsOf(TOKEN);
    expect(rows.sort((a, b) => a.hash.localeCompare(b.hash))).toEqual([
      { hash: H1, platform: "macos", env: "sandbox", updatedAt: 42 },
      { hash: H2, platform: "macos", env: "sandbox", updatedAt: 42 },
    ]);
    expect(await s.registrationsOf("cd".repeat(32))).toEqual([]);
  });

  it("through the Worker: an unchanged PUT leaves updated_at alone, a spent budget gives 503", async () => {
    const fetchWorker = (request: Request, ip: string) => {
      request.headers.set("cf-connecting-ip", ip);
      return exports.default.fetch(request);
    };
    expect((await fetchWorker(put(), "198.51.100.201")).status).toBe(204);
    const day = utcDay(Math.floor(Date.now() / 1000));
    const first = 2 * WRITE_COST.newRow + WRITE_COST.call;
    expect(await budgetRows()).toEqual([{ day, rows: first, reads: BUDGET_CHECK_READS }]);

    const earlier = Math.floor(Date.now() / 1000) - 3600;
    await env.DB.prepare("UPDATE registrations SET updated_at = ?1").bind(earlier).run();
    expect((await fetchWorker(put(), "198.51.100.202")).status).toBe(204);
    const { results } = await env.DB.prepare("SELECT DISTINCT updated_at FROM registrations").run();
    expect(results).toEqual([{ updated_at: earlier }]);
    // The unchanged PUT is charged its reads: the check and the token's 2 rows (#16).
    expect(await budgetRows()).toEqual([
      { day, rows: first + WRITE_COST.call, reads: 2 * BUDGET_CHECK_READS + 2 },
    ]);

    await env.DB.prepare("UPDATE write_budget SET rows = ?1").bind(CAP).run();
    const refused = await fetchWorker(put({ hashes: [H3] }), "198.51.100.203");
    expect(refused.status).toBe(503);
    expect(await refused.json()).toMatchObject({ error: "over_capacity" });
  });

  it("through the cron: drops past days' counts", async () => {
    const s = storage();
    await s.reserveWrites(TODAY - 1, cost(9), 100);
    await s.reserveWrites(TODAY, cost(3), 100);
    await worker.scheduled(
      createScheduledController({ scheduledTime: NOW * 1000, cron: "7 0 * * *" }),
      env,
      createExecutionContext(),
    );
    expect(await budgetRows()).toEqual([{ day: TODAY, rows: 3, reads: 0 }]);
  });
});

describe("registration rate-limit key", () => {
  it.each([
    ["2001:db8:1:2:3:4:5:6", "2001:db8:1:2::/64"],
    ["2001:0DB8:0001:0002:aaaa::1", "2001:db8:1:2::/64"],
    ["2001:db8::1", "2001:db8:0:0::/64"],
    ["2001:db8:1:2::", "2001:db8:1:2::/64"],
    ["64:ff9b::192.0.2.1", "64:ff9b:0:0::/64"],
    ["192.0.2.1", "192.0.2.1"],
    ["::ffff:192.0.2.1", "::ffff:192.0.2.1"],
    ["::1", "::1"],
    ["unknown", "unknown"],
    ["1:2:3:4:5:6:7:8:9", "1:2:3:4:5:6:7:8:9"],
    ["1::2::3", "1::2::3"],
    ["2001:db8:zz::1", "2001:db8:zz::1"],
  ])("keys %s as %s", (ip, key) => {
    expect(registrationRateKey(ip)).toBe(key);
  });

  it("is what the registration limiter is called with", async () => {
    const ctx = stubContext();
    ctx.clientIp = "2001:db8:1:2:aaaa:bbbb:cccc:dddd";
    await route(put(), ctx);
    expect(ctx.rateLimiter.calls).toEqual([["registration-ip", "2001:db8:1:2::/64"]]);
  });
});
