// D1 rows read (#16): the poll query's index, the registration read budget, and dead-token
// deletes on the poll path. The D1 blocks count `meta.rows_read` on local D1.

import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { D1Storage } from "../src/cloudflare/d1-storage.ts";
import {
  BUDGET_CHECK_READS,
  MAX_DEVICES_PER_POLL,
  MAX_HASHES,
  REGISTRATION_READ_BUDGET_PER_DAY,
  REGISTRATION_WRITE_BUDGET_PER_DAY,
  WRITE_COST,
} from "../src/core/limits.ts";
import { fanOut } from "../src/core/poll.ts";
import type { Device } from "../src/core/ports.ts";
import { route } from "../src/core/router.ts";
import { utcDay } from "../src/core/write-budget.ts";
import { stubContext } from "./stubs.ts";

const BASE = "https://relay.test";
const TOKEN = "ab".repeat(32);
const H1 = "1".repeat(64);
const H2 = "2".repeat(64);
const NOW = 1_800_000_000; // stubContext's default clock
const TODAY = utcDay(NOW);
const READ_CAP = REGISTRATION_READ_BUDGET_PER_DAY;
/** Reads used when a PUT can still read a full token, but one more would be too many. */
const LAST_ROOM = READ_CAP - BUDGET_CHECK_READS - MAX_HASHES;
/** Writes used when a call has room for the counter's own write, and nothing more. */
const LAST_WRITE = REGISTRATION_WRITE_BUDGET_PER_DAY - WRITE_COST.call;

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

function device(n: number): Device {
  return { token: n.toString(16).padStart(64, "0"), platform: "ios", env: "production" };
}

/** `env.DB`, counting the rows every query reads, as D1 reports them in `meta.rows_read`. */
function countingDb() {
  const counter = { read: 0 };
  const statement = (s: D1PreparedStatement): D1PreparedStatement =>
    new Proxy(s, {
      get(target, prop) {
        if (prop === "bind") return (...values: unknown[]) => statement(target.bind(...values));
        if (prop === "run" || prop === "all" || prop === "first") {
          return async (...args: unknown[]) => {
            // `first` has no meta, so it goes through `run` and picks the first row.
            const result = await target.run();
            counter.read += result.meta.rows_read;
            if (prop !== "first") return result;
            const row = result.results[0] ?? null;
            return row && typeof args[0] === "string" ? (row as Record<string, unknown>)[args[0]] : row;
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  const db = new Proxy(env.DB, {
    get(target, prop) {
      if (prop === "prepare") return (sql: string) => statement(target.prepare(sql));
      if (prop === "batch") {
        return async (statements: D1PreparedStatement[]) => {
          const results = await target.batch(statements);
          for (const r of results) counter.read += r.meta.rows_read;
          return results;
        };
      }
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { db, counter };
}

describe("the poll query on D1", () => {
  beforeEach(async () => {
    await env.DB.exec("DELETE FROM registrations");
    await env.DB.exec("DELETE FROM write_budget");
  });

  /** Inserts `count` rows for `hash`: every third verified, updated_at rising with n. */
  async function stuff(hash: string, count: number) {
    const tokens = JSON.stringify(Array.from({ length: count }, (_, i) => device(i).token));
    await env.DB.prepare(
      `INSERT INTO registrations (token, env, platform, hash, updated_at, verified)
       SELECT value, 'production', 'ios', ?1, 1000 + key, key % 3 = 0 FROM json_each(?2)`,
    )
      .bind(hash, tokens)
      .run();
  }

  /** fanOut on D1, counting rows read; APNs fails every send, so nothing is written. */
  async function pollOnD1(random: number) {
    const { db, counter } = countingDb();
    const ctx = { ...stubContext(), storage: new D1Storage(db), random: () => random };
    ctx.apns.result = { kind: "failed", status: 500 };
    const counts = await fanOut(ctx, H1, "abcDEF123456");
    // APNs gets no verified bit (#8); in `stuff`, it's every third key.
    const pushed = ctx.apns.sent.map(([d]) => ({ ...d, verified: parseInt(d.token, 16) % 3 === 0 }));
    return { counts, read: counter.read, pushed };
  }

  /**
   * The most a poll's lookup reads (#20): one row from each end of both groups, the
   * devices plus one to tell the cap was reached, and one row past the end of each of
   * the (at most 4) slices that run out before their limit. Measured on local D1: 45-46
   * for the 1,001-row hash, 47 for a mixed one.
   */
  const POLL_LOOKUP_READS = 4 + MAX_DEVICES_PER_POLL + 1 + 4;

  it.each([1001, 41, 60])(
    "reads at most POLL_LOOKUP_READS rows for a capped hash with %i rows, wherever the pivot falls",
    async (count) => {
      await stuff(H1, count);
      for (const random of [0, 0.1, 0.5, 0.9, 0.999]) {
        const { counts, read } = await pollOnD1(random);
        expect(counts).toMatchObject({ devices: MAX_DEVICES_PER_POLL, capped: true });
        // Before #16 a poll read the whole hash, twice over, to sort it.
        expect(read, `random ${random}`).toBeLessThanOrEqual(POLL_LOOKUP_READS);
      }
    },
  );

  it("holds only verified devices when more than the cap are verified (#8), newest first at random 0", async () => {
    await stuff(H1, 1001); // 334 verified rows
    for (const random of [0, 0.5, 0.999]) {
      const { pushed } = await pollOnD1(random);
      expect(pushed.every((d) => d.verified), `random ${random}`).toBe(true);
    }
    const { pushed } = await pollOnD1(0); // the window before #20
    expect(pushed[0]!.token).toBe(device(999).token); // 999 % 3 === 0
    expect(pushed[1]!.token).toBe(device(996).token);
  });

  it("pushes verified devices, then unverified ones, whole when they fit", async () => {
    await stuff(H1, 4); // keys 0 and 3 verified
    const { counts, pushed } = await pollOnD1(0.5);
    expect(counts).toMatchObject({ devices: 4, capped: false });
    expect(pushed.map((d) => [d.token, d.verified])).toEqual([
      [device(0).token, true], // older than the pivot, then wrapping round to the newest
      [device(3).token, true],
      [device(1).token, false],
      [device(2).token, false],
    ]);
  });

  // The moving window of a poll (#20) reads from the same index.
  it("reads one row from each end of each group for the updated_at ranges", async () => {
    await stuff(H1, 1001); // verified: keys 0, 3, …, 999
    const { db, counter } = countingDb();
    const storage = new D1Storage(db);
    expect(await storage.updatedAtRanges(H1)).toEqual({
      verified: { oldest: 1000, newest: 1999 },
      unverified: { oldest: 1001, newest: 2000 },
    });
    expect(counter.read).toBeLessThanOrEqual(4);
    expect(await storage.updatedAtRanges("f".repeat(64))).toEqual({});
  });

  it("reads only the rows a window slice returns, newest first on either side of the pivot", async () => {
    await stuff(H1, 1001);
    const { db, counter } = countingDb();
    const storage = new D1Storage(db);
    const older = await storage.devicesForHashSlice(H1, true, "older", 1500, MAX_DEVICES_PER_POLL);
    expect(older).toHaveLength(MAX_DEVICES_PER_POLL);
    expect(older[0]).toEqual({ ...device(498), verified: true }); // t = 1498
    expect(older[1]!.token).toBe(device(495).token);
    const newer = await storage.devicesForHashSlice(H1, false, "newer", 1500, 2);
    expect(newer.map((d) => [d.token, d.verified])).toEqual([
      [device(1000).token, false],
      [device(998).token, false],
    ]);
    expect(counter.read).toBeLessThanOrEqual(MAX_DEVICES_PER_POLL + 2);
  });

  it.each(["<=", ">"])("slices the ranked index without a sort (updated_at %s pivot)", async (op) => {
    const { results } = await env.DB.prepare(
      `EXPLAIN QUERY PLAN SELECT token, platform, env FROM registrations
       WHERE hash = ?1 AND verified = ?2 AND updated_at ${op} ?3 ORDER BY updated_at DESC LIMIT ?4`,
    )
      .bind(H1, 1, 1500, 40)
      .run<{ detail: string }>();
    const plan = results.map((r) => r.detail).join("\n");
    expect(plan).toContain("registrations_hash_rank");
    expect(plan).not.toContain("TEMP B-TREE");
  });
});

describe("the registration read budget", () => {
  it("charges an unchanged PUT the rows it read, plus the budget check", async () => {
    const ctx = stubContext();
    await route(put(), ctx);
    expect(ctx.storage.reads.get(TODAY)).toBe(BUDGET_CHECK_READS); // a new token: no rows
    await route(put(), ctx);
    expect(ctx.storage.reads.get(TODAY)).toBe(2 * BUDGET_CHECK_READS + 2);
  });

  it("charges a changing PUT its reads in the same reservation as its writes", async () => {
    const ctx = stubContext();
    await route(put(), ctx);
    const writes = ctx.storage.budget.get(TODAY)!;
    await route(put({ hashes: [H1] }), ctx);
    expect(ctx.storage.reads.get(TODAY)).toBe(2 * BUDGET_CHECK_READS + 2);
    expect(ctx.storage.budget.get(TODAY)).toBe(
      writes + WRITE_COST.keptRow + WRITE_COST.deletedRow + WRITE_COST.call,
    );
  });

  it("lets a PUT through while a full token's reads still fit, and refuses one past that", async () => {
    const ctx = stubContext();
    await route(put(), ctx);
    ctx.storage.reads.set(TODAY, LAST_ROOM);
    expect((await route(put(), ctx)).status).toBe(204);

    ctx.storage.reads.set(TODAY, LAST_ROOM + 1);
    const before = ctx.storage.tokenReads;
    const response = await route(put(), ctx);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: "over_capacity" });
    expect(Number(response.headers.get("retry-after"))).toBe((TODAY + 1) * 86400 - NOW);
    expect(ctx.storage.tokenReads).toBe(before);
    expect(ctx.storage.reads.get(TODAY)).toBe(LAST_ROOM + 1);
  });

  it("refuses a DELETE, even of an unknown token, without reading, once spent", async () => {
    const ctx = stubContext();
    await route(put(), ctx);
    ctx.storage.reads.set(TODAY, READ_CAP);
    const before = ctx.storage.tokenReads;
    for (const token of [TOKEN, "cd".repeat(32)]) {
      expect((await route(registration("DELETE", { token }), ctx)).status).toBe(503);
    }
    expect(ctx.storage.tokenReads).toBe(before);
    expect(ctx.storage.rows).toHaveLength(2);
  });

  it("charges the reads of a PUT whose writes the write budget refused", async () => {
    const ctx = stubContext();
    await route(put(), ctx);
    const reads = ctx.storage.reads.get(TODAY)!;
    ctx.storage.budget.set(TODAY, LAST_WRITE);
    expect((await route(put({ hashes: [H1, H2, "3".repeat(64)] }), ctx)).status).toBe(503);
    expect(ctx.storage.reads.get(TODAY)).toBe(reads + BUDGET_CHECK_READS + 2);
    // ...and once the counter's write fills the cap, the next one isn't even read.
    const before = ctx.storage.tokenReads;
    expect((await route(put({ hashes: [H1] }), ctx)).status).toBe(503);
    expect(ctx.storage.tokenReads).toBe(before);
  });
});

describe("a refused PUT on D1", () => {
  beforeEach(async () => {
    await env.DB.exec("DELETE FROM registrations");
    await env.DB.exec("DELETE FROM write_budget");
  });

  it("reads only the budget row, however many rows the token has", async () => {
    const { db, counter } = countingDb();
    const ctx = { ...stubContext(), storage: new D1Storage(db) };
    const hashes = Array.from({ length: MAX_HASHES }, (_, i) => i.toString(16).padStart(64, "0"));
    expect((await route(put({ hashes }), ctx)).status).toBe(204);

    // An unchanged PUT reads the token's 200 rows, and is charged them.
    counter.read = 0;
    expect((await route(put({ hashes }), ctx)).status).toBe(204);
    expect(counter.read).toBe(BUDGET_CHECK_READS + MAX_HASHES + 1); // + the charge's upsert
    expect(await ctx.storage.budgetUsed(TODAY)).toMatchObject({
      reads: 2 * BUDGET_CHECK_READS + MAX_HASHES,
    });

    await env.DB.prepare("UPDATE write_budget SET reads = ?1").bind(READ_CAP).run();
    counter.read = 0;
    expect((await route(put({ hashes }), ctx)).status).toBe(503);
    expect(counter.read).toBe(BUDGET_CHECK_READS);
  });
});

describe("dead tokens on the poll path", () => {
  /** `count` made-up tokens registered for H1 with `perToken` hashes each, a second before the poll. */
  function junk(ctx: ReturnType<typeof stubContext>, count: number, perToken: number) {
    for (let n = 0; n < count; n++) {
      for (let h = 0; h < perToken; h++) {
        const hash = h === 0 ? H1 : (n * 1000 + h).toString(16).padStart(64, "f");
        ctx.storage.rows.push({ ...device(n), hash, updated_at: NOW - 1, verified: false });
      }
    }
  }

  it("checks a spent budget once per poll and reads no token's rows", async () => {
    const ctx = stubContext();
    junk(ctx, 30, 50);
    ctx.apns.result = { kind: "invalid-token" };
    ctx.storage.reads.set(TODAY, READ_CAP);
    const checks = vi.spyOn(ctx.storage, "budgetUsed");

    expect(await fanOut(ctx, H1, "abcdefghijkl")).toMatchObject({ devices: 30, invalid: 30 });
    expect(checks).toHaveBeenCalledTimes(1);
    expect(ctx.storage.tokenReads).toBe(0);
    expect(ctx.storage.rows).toHaveLength(30 * 50);
  });

  it("stops after the write budget refuses one, and charges what that one read", async () => {
    const ctx = stubContext();
    junk(ctx, 10, 50);
    ctx.apns.result = { kind: "invalid-token" };
    ctx.storage.budget.set(TODAY, LAST_WRITE);

    await fanOut(ctx, H1, "abcdefghijkl");
    // Up to one read per concurrent worker before the gate closes, not one per token.
    expect(ctx.storage.tokenReads).toBeLessThanOrEqual(6);
    expect(ctx.storage.reads.get(TODAY)).toBe(ctx.storage.tokenReads * (BUDGET_CHECK_READS + 50));
    expect(ctx.storage.rows).toHaveLength(10 * 50);
  });

  it("deletes dead tokens and charges their reads while the budget has room", async () => {
    const ctx = stubContext();
    junk(ctx, 3, 4);
    ctx.apns.result = { kind: "invalid-token" };
    await fanOut(ctx, H1, "abcdefghijkl");
    expect(ctx.storage.rows).toEqual([]);
    expect(ctx.storage.reads.get(TODAY)).toBe(3 * (BUDGET_CHECK_READS + 4));
    expect(ctx.storage.budget.get(TODAY)).toBe(3 * (4 * WRITE_COST.deletedRow + WRITE_COST.call));
  });

  // #13, #25: rows rewritten in or after the poll's second survive, and only the older
  // ones are priced.
  it("deletes and charges only the rows older than the poll's read", async () => {
    const ctx = stubContext();
    junk(ctx, 1, 4);
    ctx.storage.rows[0]!.updated_at = NOW; // one row re-registered in the poll's second
    ctx.apns.result = { kind: "invalid-token" };
    await fanOut(ctx, H1, "abcdefghijkl");
    expect(ctx.storage.rows).toHaveLength(1);
    expect(ctx.storage.reads.get(TODAY)).toBe(BUDGET_CHECK_READS + 4);
    expect(ctx.storage.budget.get(TODAY)).toBe(3 * WRITE_COST.deletedRow + WRITE_COST.call);
  });
});
