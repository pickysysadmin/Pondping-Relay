import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { apnsPayload } from "../src/core/payload.ts";

const BASE = "https://relay.test";
const HASH = "a".repeat(64);

function fetchWorker(path: string, init?: RequestInit): Promise<Response> {
  return exports.default.fetch(new Request(BASE + path, init));
}

describe("GET /health", () => {
  it("returns ok", async () => {
    const response = await fetchWorker("/health");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(await response.json()).toEqual({ status: "ok", api: "v1" });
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
