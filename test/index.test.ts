import { env, exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { D1Storage, PING_SQL } from "../src/cloudflare/d1-storage.ts";
import { apnsPayload } from "../src/core/payload.ts";
import { route, UNAVAILABLE_RETRY_AFTER } from "../src/core/router.ts";
import { stubContext } from "./stubs.ts";

const BASE = "https://relay.test";
const HASH = "a".repeat(64);
const TOKEN = "ab".repeat(32);

/** Sends `CF-Connecting-IP` as Cloudflare would, unless `init` sets its own headers. */
function fetchWorker(path: string, init?: RequestInit): Promise<Response> {
  const headers = init?.headers ?? { "cf-connecting-ip": "198.51.100.7" };
  return exports.default.fetch(new Request(BASE + path, { ...init, headers }));
}

async function expectUnavailable(response: Response) {
  expect(response.status).toBe(503);
  expect(response.headers.get("retry-after")).toBe(String(UNAVAILABLE_RETRY_AFTER));
  expect(response.headers.get("content-type")).toContain("application/json");
  expect(await response.json()).toEqual({ error: "unavailable", message: "Temporarily unavailable." });
}

describe("missing client IP (#12)", () => {
  it("is refused with 503, never rate-limited under a shared key", async () => {
    for (const ip of [undefined, null, "", "  "]) {
      const ctx = { ...stubContext(), clientIp: ip };
      const request = new Request(`${BASE}/${HASH}`, {
        method: "POST",
        headers: { "x-poll-id": "abcDEF123456" },
      });
      await expectUnavailable(await route(request, ctx));
      expect(ctx.rateLimiter.calls, String(ip)).toEqual([]);
    }
  });

  it("is refused by the Workers entry point when CF-Connecting-IP is absent", async () => {
    await expectUnavailable(
      await fetchWorker("/" + HASH, { method: "POST", headers: { "x-poll-id": "abcDEF123456" } }),
    );
    await expectUnavailable(await fetchWorker("/health", { headers: {} }));
  });
});

describe("dependency failures (#12)", () => {
  function registration(): Request {
    return new Request(`${BASE}/v1/registrations`, {
      method: "PUT",
      body: JSON.stringify({ token: TOKEN, platform: "ios", env: "production", hashes: [HASH] }),
    });
  }

  it("answers 503 unavailable when the rate limiter throws, and logs the error type only", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const ctx = stubContext();
      ctx.rateLimiter.allow = async () => {
        throw new TypeError(`limiter down for ${ctx.clientIp}`);
      };
      const request = new Request(`${BASE}/${HASH}`, {
        method: "POST",
        headers: { "x-poll-id": "abcDEF123456" },
      });
      await expectUnavailable(await route(request, ctx));
      expect(log.mock.calls).toEqual([["route: error=TypeError"]]);
    } finally {
      log.mockRestore();
    }
  });

  it("answers 503 unavailable when storage throws", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const ctx = stubContext();
      for (const key of Object.getOwnPropertyNames(Object.getPrototypeOf(ctx.storage))) {
        if (key === "constructor") continue;
        Object.defineProperty(ctx.storage, key, {
          value: async () => {
            throw new Error(`D1_ERROR: SELECT ... WHERE token = '${TOKEN}'`);
          },
        });
      }
      await expectUnavailable(await route(registration(), ctx));
      expect(log.mock.calls).toEqual([["route: error=Error"]]);
    } finally {
      log.mockRestore();
    }
  });

  it("keeps HEAD bodiless on a failure", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const ctx = stubContext();
      const failing = { ...ctx, clientIp: undefined };
      const response = await route(new Request(`${BASE}/health`, { method: "HEAD" }), failing);
      expect(response.status).toBe(503);
      expect(await response.text()).toBe("");
    } finally {
      log.mockRestore();
    }
  });
});

describe("GET /health", () => {
  it("returns ok after probing D1, and reports the APNs key missing in tests", async () => {
    const response = await fetchWorker("/health");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(await response.json()).toEqual({ status: "ok", api: "v1", apns: "missing" });
  });

  it("reports a configured APNs sender", async () => {
    const response = await route(new Request(`${BASE}/health`), stubContext());
    expect(await response.json()).toEqual({ status: "ok", api: "v1", apns: "configured" });
  });

  it("answers 503 unavailable when the storage probe fails (#11)", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const ctx = stubContext();
      ctx.storage.ping = async () => {
        throw new Error("D1_ERROR: no such table: registrations");
      };
      await expectUnavailable(await route(new Request(`${BASE}/health`), ctx));
      expect(log.mock.calls).toEqual([["route: error=Error"]]);
    } finally {
      log.mockRestore();
    }
  });

  it("probes D1 with a query that reads no rows and fails on a missing table", async () => {
    const { meta } = await env.DB.prepare(PING_SQL).run();
    expect(meta.rows_read).toBe(0);
    await new D1Storage(env.DB).ping();
    await env.DB.exec("ALTER TABLE write_budget RENAME TO write_budget_gone");
    try {
      await expect(new D1Storage(env.DB).ping()).rejects.toThrow();
    } finally {
      await env.DB.exec("ALTER TABLE write_budget_gone RENAME TO write_budget");
    }
  });

  it("answers HEAD without a body", async () => {
    const response = await fetchWorker("/health", { method: "HEAD" });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("");
  });
});

describe("routing", () => {
  it("returns 404 with an error body for unknown paths", async () => {
    const response = await fetchWorker("/nope");
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: "not_found" });
  });

  it("only matches 64 lowercase hex characters as a topic hash", async () => {
    for (const path of ["/" + "A".repeat(64), "/" + "a".repeat(63), "/" + "a".repeat(65)]) {
      const response = await fetchWorker(path, { method: "POST" });
      expect(response.status, path).toBe(404);
    }
  });

  it("returns 405 with Allow for a known path and the wrong method", async () => {
    const response = await fetchWorker("/v1/registrations", { method: "GET" });
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("PUT, DELETE");
    expect(await response.json()).toMatchObject({ error: "method_not_allowed" });
  });

  it("routes the poll endpoint, POST only", async () => {
    const response = await fetchWorker("/" + HASH, {
      method: "POST",
      headers: { "x-poll-id": "abcDEF123456", "cf-connecting-ip": "198.51.100.200" },
    });
    expect(response.status).toBe(200);
    const get = await fetchWorker("/" + HASH);
    expect(get.status).toBe(405);
    expect(get.headers.get("allow")).toBe("POST");
  });
});

describe("APNs payload", () => {
  it("matches docs/API.md", () => {
    expect(apnsPayload(HASH, "abcDEF123456")).toEqual({
      aps: {
        alert: { title: "Pondping", body: "New message" },
        "mutable-content": 1,
        sound: "default",
      },
      hash: HASH,
      poll_id: "abcDEF123456",
    });
  });
});
