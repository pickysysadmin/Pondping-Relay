import { createExecutionContext, createScheduledController } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import worker from "../src/index.ts";
import { D1Storage } from "../src/cloudflare/d1-storage.ts";
import { REGISTRATION_TTL_SECONDS } from "../src/core/limits.ts";
import { route } from "../src/core/router.ts";
import { stubContext } from "./stubs.ts";

const BASE = "https://relay.test";
const TOKEN = "ab".repeat(32);
const H1 = "1".repeat(64);
const H2 = "2".repeat(64);
const H3 = "3".repeat(64);
const DAY = 24 * 60 * 60;

interface Row {
  token: string;
  env: string;
  platform: string;
  hash: string;
  updated_at: number;
}

async function rows(): Promise<Row[]> {
  const { results } = await env.DB.prepare(
    "SELECT token, env, platform, hash, updated_at FROM registrations ORDER BY token, hash",
  ).run<Row>();
  return results;
}

function registration(method: "PUT" | "DELETE", body: unknown, headers?: HeadersInit): Request {
  return new Request(BASE + "/v1/registrations", {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function put(body: unknown) {
  return registration("PUT", { token: TOKEN, platform: "ios", env: "production", ...(body as object) });
}

// Each worker-level request gets its own IP so the real rate limiter (10/min) doesn't trip.
let ipCounter = 0;
function fetchWorker(request: Request, ip = `198.51.100.${++ipCounter % 250}`): Promise<Response> {
  request.headers.set("cf-connecting-ip", ip);
  return exports.default.fetch(request);
}

beforeEach(async () => {
  await env.DB.exec("DELETE FROM registrations");
  await env.DB.exec("DELETE FROM write_budget");
});

describe("PUT /v1/registrations through the Worker and D1", () => {
  it("stores exactly the given hashes, and nothing beyond the six columns", async () => {
    const response = await fetchWorker(put({ hashes: [H1, H2] }));
    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");

    const { results } = await env.DB.prepare("SELECT * FROM registrations").run();
    for (const row of results) {
      expect(Object.keys(row).sort()).toEqual(
        ["env", "hash", "platform", "token", "updated_at", "verified"],
      );
      expect(row.verified).toBe(0);
    }

    const stored = await rows();
    expect(stored.map((r) => r.hash)).toEqual([H1, H2]);
    for (const row of stored) {
      expect(row).toMatchObject({ token: TOKEN, platform: "ios", env: "production" });
      expect(Math.abs(row.updated_at - Date.now() / 1000)).toBeLessThan(60);
    }
  });

  it("replaces the previous set, platform and env", async () => {
    await fetchWorker(put({ hashes: [H1, H2] }));
    const response = await fetchWorker(put({ hashes: [H2, H3], platform: "macos", env: "sandbox" }));
    expect(response.status).toBe(204);

    const stored = await rows();
    expect(stored.map((r) => r.hash)).toEqual([H2, H3]);
    expect(stored.every((r) => r.platform === "macos" && r.env === "sandbox")).toBe(true);
  });

  it("leaves other tokens alone", async () => {
    const other = "cd".repeat(32);
    await fetchWorker(put({ token: other, hashes: [H1] }));
    await fetchWorker(put({ hashes: [H1, H2] }));
    await fetchWorker(put({ hashes: [H3] }));

    expect((await rows()).map((r) => [r.token, r.hash])).toEqual([
      [TOKEN, H3],
      [other, H1],
    ]);
  });

  it("lowercases the token and collapses duplicate hashes", async () => {
    const response = await fetchWorker(put({ token: TOKEN.toUpperCase(), hashes: [H1, H1, H2] }));
    expect(response.status).toBe(204);
    expect((await rows()).map((r) => [r.token, r.hash])).toEqual([
      [TOKEN, H1],
      [TOKEN, H2],
    ]);
  });

  it("removes every registration when hashes is empty", async () => {
    await fetchWorker(put({ hashes: [H1, H2] }));
    expect((await fetchWorker(put({ hashes: [] }))).status).toBe(204);
    expect(await rows()).toEqual([]);
  });

  // Within the refresh interval an unchanged PUT writes nothing (#10, write-budget.test.ts).
  it("refreshes updated_at on a PUT once the rows are old enough", async () => {
    await fetchWorker(put({ hashes: [H1] }));
    await env.DB.prepare("UPDATE registrations SET updated_at = 1").run();
    await fetchWorker(put({ hashes: [H1] }));
    expect((await rows())[0]!.updated_at).toBeGreaterThan(1);
  });

  it("accepts 200 hashes and leaves the old set untouched when it rejects", async () => {
    const many = Array.from({ length: 200 }, (_, i) => i.toString(16).padStart(64, "0"));
    expect((await fetchWorker(put({ hashes: many }))).status).toBe(204);
    expect(await rows()).toHaveLength(200);

    const tooMany = [...many, "f".repeat(64)];
    const response = await fetchWorker(put({ hashes: tooMany }));
    expect(response.status).toBe(400);
    expect(await rows()).toHaveLength(200);
  });
});

describe("DELETE /v1/registrations through the Worker and D1", () => {
  it("removes the token and is idempotent", async () => {
    await fetchWorker(put({ hashes: [H1, H2] }));
    for (let i = 0; i < 2; i++) {
      const response = await fetchWorker(registration("DELETE", { token: TOKEN }));
      expect(response.status).toBe(204);
    }
    expect(await rows()).toEqual([]);
  });
});

describe("rate limiting through the Worker", () => {
  it("limits registration calls per IP with 429 and Retry-After", async () => {
    const ip = "203.0.113.7";
    const statuses: number[] = [];
    let last: Response | undefined;
    for (let i = 0; i < 15; i++) {
      last = await fetchWorker(put({ hashes: [H1] }), ip);
      statuses.push(last.status);
    }
    expect(statuses).toContain(204);
    expect(statuses).toContain(429);
    expect(last!.status).toBe(429);
    expect(last!.headers.get("retry-after")).toBe("60");
    expect(await last!.json()).toMatchObject({ error: "rate_limited" });
  });
});

describe("validation", () => {
  async function status(request: Request) {
    const ctx = stubContext();
    const response = await route(request, ctx);
    const body = response.status === 204 ? null : await response.json<{ error: string }>();
    return { status: response.status, error: body?.error, ctx };
  }

  const valid = { token: TOKEN, platform: "ios", env: "sandbox", hashes: [H1] };

  it.each([
    ["not JSON", "{", "invalid_json"],
    ["an empty body", "", "invalid_json"],
    ["a JSON array", "[]", "invalid_json"],
    ["JSON null", "null", "invalid_json"],
    ["a missing token", { ...valid, token: undefined }, "invalid_token"],
    ["a numeric token", { ...valid, token: 1234 }, "invalid_token"],
    ["a short token", { ...valid, token: "ab".repeat(31) }, "invalid_token"],
    ["a long token", { ...valid, token: "a".repeat(201) }, "invalid_token"],
    ["a non-hex token", { ...valid, token: "zz".repeat(32) }, "invalid_token"],
    ["an unknown platform", { ...valid, platform: "ipados" }, "invalid_platform"],
    ["a missing platform", { ...valid, platform: undefined }, "invalid_platform"],
    ["an unknown env", { ...valid, env: "development" }, "invalid_env"],
    ["missing hashes", { ...valid, hashes: undefined }, "invalid_hash"],
    ["hashes as a string", { ...valid, hashes: H1 }, "invalid_hash"],
    ["an uppercase hash", { ...valid, hashes: [H1.toUpperCase().replace(/1/g, "A")] }, "invalid_hash"],
    ["a short hash", { ...valid, hashes: ["a".repeat(63)] }, "invalid_hash"],
    ["a non-string hash", { ...valid, hashes: [42] }, "invalid_hash"],
  ])("rejects %s on PUT", async (_name, body, code) => {
    const result = await status(registration("PUT", body));
    expect(result.status).toBe(400);
    expect(result.error).toBe(code);
    expect(result.ctx.storage.rows).toEqual([]);
  });

  it("rejects more than 200 distinct hashes, counting after de-duplication", async () => {
    const distinct = (n: number) => Array.from({ length: n }, (_, i) => i.toString(16).padStart(64, "0"));
    expect((await status(registration("PUT", { ...valid, hashes: distinct(201) }))).error).toBe(
      "too_many_hashes",
    );
    const withDupes = [...distinct(200), ...distinct(50)];
    expect((await status(registration("PUT", { ...valid, hashes: withDupes }))).status).toBe(204);
  });

  it("ignores unknown fields", async () => {
    expect((await status(registration("PUT", { ...valid, extra: "x" }))).status).toBe(204);
  });

  it.each([
    ["not JSON", "nope", "invalid_json"],
    ["a missing token", {}, "invalid_token"],
    ["a bad token", { token: "xyz" }, "invalid_token"],
  ])("rejects %s on DELETE", async (_name, body, code) => {
    const result = await status(registration("DELETE", body));
    expect(result.status).toBe(400);
    expect(result.error).toBe(code);
  });

  it("rejects a body over 32 KiB with 413, by Content-Length or by size read", async () => {
    const big = JSON.stringify({ ...valid, padding: "x".repeat(33 * 1024) });
    const declared = await status(registration("PUT", big));
    expect(declared).toMatchObject({ status: 413, error: "payload_too_large" });

    // A streamed body has no Content-Length, so the cap applies while reading.
    const stream = new Blob([big]).stream();
    const undeclared = await status(
      new Request(BASE + "/v1/registrations", { method: "PUT", body: stream, duplex: "half" } as RequestInit),
    );
    expect(undeclared).toMatchObject({ status: 413, error: "payload_too_large" });
  });

  it("checks the rate limit before reading the body, keyed by IP", async () => {
    const ctx = stubContext();
    ctx.rateLimiter.deny = true;
    const response = await route(registration("DELETE", "not even JSON"), ctx);
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("60");
    expect(ctx.rateLimiter.calls).toEqual([["registration-ip", "192.0.2.1"]]);
  });
});

describe("stale cleanup", () => {
  const now = 1_800_000_000;

  async function seed(token: string, hash: string, updatedAt: number) {
    await env.DB.prepare(
      "INSERT INTO registrations (token, env, platform, hash, updated_at) VALUES (?1, 'production', 'ios', ?2, ?3)",
    )
      .bind(token, hash, updatedAt)
      .run();
  }

  it("the daily cron deletes registrations not refreshed for 60 days", async () => {
    const fresh = "cd".repeat(32);
    await seed(TOKEN, H1, now - REGISTRATION_TTL_SECONDS - 1);
    await seed(TOKEN, H2, now - 61 * DAY);
    await seed(fresh, H1, now - REGISTRATION_TTL_SECONDS); // exactly 60 days: kept
    await seed(fresh, H2, now - DAY);

    await worker.scheduled(
      createScheduledController({ scheduledTime: now * 1000, cron: "7 0 * * *" }),
      env,
      createExecutionContext(),
    );

    expect((await rows()).map((r) => [r.token, r.hash])).toEqual([
      [fresh, H1],
      [fresh, H2],
    ]);
  });

  it("deleteStale reports how many rows it removed", async () => {
    await seed(TOKEN, H1, 10);
    await seed(TOKEN, H2, 20);
    await seed(TOKEN, H3, 30);
    expect(await new D1Storage(env.DB).deleteStale(25)).toBe(2);
  });
});

describe("D1Storage.devicesForHash", () => {
  it("returns a hash's devices from one side of a pivot, most recently registered first, up to the limit", async () => {
    const storage = new D1Storage(env.DB);
    const tokens = ["01", "02", "03"].map((t) => t.repeat(32));
    for (const [i, token] of tokens.entries()) {
      await storage.replaceRegistrations({ token, platform: "ios", env: "sandbox" }, [H1, H2], 100 + i);
    }
    await storage.replaceRegistrations({ token: "04".repeat(32), platform: "macos", env: "production" }, [H3], 200);

    expect(await storage.devicesForHashSlice(H1, false, "older", 102, 2)).toEqual([
      { token: tokens[2], platform: "ios", env: "sandbox", verified: false },
      { token: tokens[1], platform: "ios", env: "sandbox", verified: false },
    ]);
    expect(await storage.devicesForHashSlice(H1, false, "older", 101, 40)).toEqual([
      { token: tokens[1], platform: "ios", env: "sandbox", verified: false },
      { token: tokens[0], platform: "ios", env: "sandbox", verified: false },
    ]);
    expect(await storage.devicesForHashSlice(H1, false, "newer", 101, 40)).toEqual([
      { token: tokens[2], platform: "ios", env: "sandbox", verified: false },
    ]);
    expect(await storage.devicesForHashSlice(H1, true, "older", 200, 40)).toEqual([]);
    expect(await storage.devicesForHashSlice("9".repeat(64), false, "older", 200, 40)).toEqual([]);
    expect(await storage.updatedAtRanges(H1)).toEqual({ unverified: { oldest: 100, newest: 102 } });
    expect(await storage.updatedAtRanges("9".repeat(64))).toEqual({});
  });
});

// #13, #25: the poll path deletes a dead token's rows only if they're older than its read.
describe("Storage.deleteToken compare-and-delete", () => {
  it.each([
    ["D1Storage", () => new D1Storage(env.DB)],
    ["MemoryStorage", () => stubContext().storage],
  ] as const)("%s keeps rows written at or after before", async (_name, make) => {
    const storage = make();
    const other = "cd".repeat(32);
    const ios = (token: string) => ({ token, platform: "ios", env: "production" }) as const;
    await storage.replaceRegistrations(ios(TOKEN), [H1, H2], 100);
    await storage.replaceRegistrations(ios(other), [H1], 100);
    await storage.replaceRegistrations(ios(TOKEN), [H1, H3], 200); // H1 and H3 now at 200

    await storage.deleteToken(TOKEN, 150);
    expect((await storage.registrationsOf(TOKEN)).map((r) => r.hash).sort()).toEqual([H1, H3]);

    await storage.deleteToken(TOKEN, 200); // in the same second counts as newer (#25)
    expect(await storage.registrationsOf(TOKEN)).toHaveLength(2);

    await storage.deleteToken(TOKEN, 201);
    expect(await storage.registrationsOf(TOKEN)).toEqual([]);
    expect(await storage.registrationsOf(other)).toHaveLength(1);

    await storage.deleteToken(other);
    expect(await storage.registrationsOf(other)).toEqual([]);
  });
});

describe("D1Storage verified bit (#8)", () => {
  const ios = (token: string, env: "sandbox" | "production" = "production") =>
    ({ token, platform: "ios", env }) as const;

  async function verifiedRows() {
    const { results } = await env.DB.prepare(
      "SELECT token, env, hash, verified FROM registrations ORDER BY token, hash",
    ).run<{ token: string; env: string; hash: string; verified: number }>();
    return results.map((r) => [r.token.slice(0, 2), r.env, r.hash.slice(0, 1), r.verified]);
  }

  it("keeps verified devices in a group of their own, apart from newer unverified ones", async () => {
    const storage = new D1Storage(env.DB);
    await storage.replaceRegistrations(ios("01".repeat(32)), [H1], 100);
    await storage.replaceRegistrations(ios("02".repeat(32)), [H1], 200);
    await storage.replaceRegistrations(ios("03".repeat(32)), [H1], 300);
    await storage.markVerified(ios("01".repeat(32)));

    expect(await storage.updatedAtRanges(H1)).toEqual({
      verified: { oldest: 100, newest: 100 },
      unverified: { oldest: 200, newest: 300 },
    });
    const slice = async (verified: boolean) =>
      (await storage.devicesForHashSlice(H1, verified, "older", 300, 40)).map((d) => [
        d.token.slice(0, 2),
        d.verified,
      ]);
    expect(await slice(true)).toEqual([["01", true]]);
    expect(await slice(false)).toEqual([
      ["03", false],
      ["02", false],
    ]);
  });

  it("marks only the token's rows in the env APNs accepted", async () => {
    const storage = new D1Storage(env.DB);
    await storage.replaceRegistrations(ios("01".repeat(32)), [H1, H2], 100);
    await storage.replaceRegistrations(ios("02".repeat(32)), [H1], 100);
    await storage.markVerified(ios("01".repeat(32), "sandbox"));
    await storage.markVerified(ios("09".repeat(32)));
    expect((await verifiedRows()).every(([, , , v]) => v === 0)).toBe(true);

    await storage.markVerified(ios("01".repeat(32)));
    expect(await verifiedRows()).toEqual([
      ["01", "production", "1", 1],
      ["01", "production", "2", 1],
      ["02", "production", "1", 0],
    ]);
  });

  it("keeps the bit through a PUT, on old and new hashes, and refreshes updated_at", async () => {
    const storage = new D1Storage(env.DB);
    await storage.replaceRegistrations(ios("01".repeat(32)), [H1, H2], 100);
    await storage.markVerified(ios("01".repeat(32)));
    await storage.replaceRegistrations({ token: "01".repeat(32), platform: "macos", env: "production" }, [H2, H3], 500);

    expect(await verifiedRows()).toEqual([
      ["01", "production", "2", 1],
      ["01", "production", "3", 1],
    ]);
    expect((await rows()).map((r) => [r.platform, r.updated_at])).toEqual([
      ["macos", 500],
      ["macos", 500],
    ]);
  });

  it("clears the bit when a PUT changes the token's env", async () => {
    const storage = new D1Storage(env.DB);
    await storage.replaceRegistrations(ios("01".repeat(32)), [H1, H2], 100);
    await storage.markVerified(ios("01".repeat(32)));
    await storage.replaceRegistrations(ios("01".repeat(32), "sandbox"), [H2, H3], 500);

    expect(await verifiedRows()).toEqual([
      ["01", "sandbox", "2", 0],
      ["01", "sandbox", "3", 0],
    ]);
  });

  it("keeps the bit through a PUT whose hash set shares no hash with the old one (#23)", async () => {
    const storage = new D1Storage(env.DB);
    await storage.replaceRegistrations(ios("01".repeat(32)), [H1, H2], 100);
    await storage.markVerified(ios("01".repeat(32)));
    await storage.replaceRegistrations(ios("01".repeat(32)), [H3], 500);

    expect(await verifiedRows()).toEqual([["01", "production", "3", 1]]);
  });

  it("clears the bit when a PUT with a disjoint hash set changes the env (#23)", async () => {
    const storage = new D1Storage(env.DB);
    await storage.replaceRegistrations(ios("01".repeat(32)), [H1, H2], 100);
    await storage.markVerified(ios("01".repeat(32)));
    await storage.replaceRegistrations(ios("01".repeat(32), "sandbox"), [H3], 500);

    expect(await verifiedRows()).toEqual([["01", "sandbox", "3", 0]]);
  });

  it("removes every row when a verified token PUTs an empty set", async () => {
    const storage = new D1Storage(env.DB);
    await storage.replaceRegistrations(ios("01".repeat(32)), [H1], 100);
    await storage.markVerified(ios("01".repeat(32)));
    await storage.replaceRegistrations(ios("01".repeat(32)), [], 500);
    expect(await rows()).toEqual([]);
  });
});
