import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { apnsPayload } from "../src/core/payload.ts";
import { route } from "../src/core/router.ts";
import { stubContext } from "./stubs.ts";

const SECRET = "s3cret-for-tests";
const TOKEN = "AB".repeat(32);

function context() {
  return { ...stubContext(), testPushSecret: SECRET };
}

function request(body: unknown, auth: string | null = `Bearer ${SECRET}`, method = "POST") {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (auth !== null) headers.authorization = auth;
  return new Request("https://relay.test/v1/test-push", {
    method,
    headers,
    body: method === "GET" ? undefined : JSON.stringify(body),
  });
}

describe("POST /v1/test-push", () => {
  it("doesn't exist on a Worker without TEST_PUSH_SECRET", async () => {
    // The test Worker, like production, has no secret set.
    for (const method of ["POST", "GET"]) {
      const req = request({}, null, method);
      req.headers.set("cf-connecting-ip", "198.51.100.7");
      const response = await exports.default.fetch(req);
      expect(response.status, method).toBe(404);
    }
    const ctx = stubContext();
    expect((await route(request({ token: TOKEN, env: "sandbox" }), ctx)).status).toBe(404);
    expect(ctx.apns.sent).toHaveLength(0);
  });

  it("needs the bearer secret", async () => {
    for (const auth of [null, "Bearer wrong", SECRET, `Bearer ${SECRET}x`]) {
      const ctx = context();
      const response = await route(request({ token: TOKEN, env: "sandbox" }, auth), ctx);
      expect(response.status, String(auth)).toBe(401);
      expect(await response.json()).toMatchObject({ error: "unauthorized" });
      expect(ctx.apns.sent).toHaveLength(0);
    }
  });

  it("answers 503 when the APNs key isn't configured", async () => {
    const ctx = { ...context(), apns: undefined };
    const response = await route(request({ token: TOKEN, env: "sandbox" }), ctx);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: "apns_unavailable" });
  });

  it("sends the docs/API.md payload and reports the result", async () => {
    const ctx = context();
    const hash = "c".repeat(64);
    const response = await route(
      request({ token: TOKEN, env: "production", hash, poll_id: "abcDEF123456" }),
      ctx,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ result: { kind: "sent" } });
    expect(ctx.apns.sent).toEqual([
      [
        { token: TOKEN.toLowerCase(), platform: "ios", env: "production" },
        apnsPayload(hash, "abcDEF123456"),
      ],
    ]);
  });

  it("uses placeholder hash and poll ID when they're left out", async () => {
    const ctx = context();
    await route(request({ token: TOKEN, env: "sandbox" }), ctx);
    expect(ctx.apns.sent[0]![1]).toEqual(apnsPayload("0".repeat(64), "testpush0000"));
  });

  it("deletes the token's registrations when APNs says it's dead", async () => {
    const ctx = context();
    const token = TOKEN.toLowerCase();
    await ctx.storage.replaceRegistrations(
      { token, platform: "ios", env: "sandbox" },
      ["d".repeat(64)],
      0,
    );
    ctx.apns.result = { kind: "invalid-token" };
    const response = await route(request({ token: TOKEN, env: "sandbox" }), ctx);
    expect(await response.json()).toEqual({ result: { kind: "invalid-token" } });
    expect(ctx.storage.rows).toHaveLength(0);
  });

  // #13: one send can't tell a foreign token from a wrong APNS_TOPIC.
  it("keeps registrations on DeviceTokenNotForTopic", async () => {
    const ctx = context();
    const token = TOKEN.toLowerCase();
    await ctx.storage.replaceRegistrations(
      { token, platform: "ios", env: "sandbox" },
      ["d".repeat(64)],
      0,
    );
    ctx.apns.result = { kind: "invalid-token", reason: "DeviceTokenNotForTopic" };
    const response = await route(request({ token: TOKEN, env: "sandbox" }), ctx);
    expect(await response.json()).toEqual({
      result: { kind: "invalid-token", reason: "DeviceTokenNotForTopic" },
    });
    expect(ctx.storage.rows).toHaveLength(1);
  });

  it("keeps registrations when a send just fails", async () => {
    const ctx = context();
    const token = TOKEN.toLowerCase();
    await ctx.storage.replaceRegistrations(
      { token, platform: "ios", env: "sandbox" },
      ["d".repeat(64)],
      0,
    );
    ctx.apns.result = { kind: "failed", status: 503, reason: "ServiceUnavailable" };
    const response = await route(request({ token: TOKEN, env: "sandbox" }), ctx);
    expect(await response.json()).toEqual({
      result: { kind: "failed", status: 503, reason: "ServiceUnavailable" },
    });
    expect(ctx.storage.rows).toHaveLength(1);
  });

  it.each([
    [{ env: "sandbox" }, "invalid_token"],
    [{ token: "xyz", env: "sandbox" }, "invalid_token"],
    [{ token: TOKEN, env: "dev" }, "invalid_env"],
    [{ token: TOKEN, env: "sandbox", hash: "A".repeat(64) }, "invalid_hash"],
    [{ token: TOKEN, env: "sandbox", poll_id: "short" }, "invalid_poll_id"],
  ])("rejects %j with %s", async (body, code) => {
    const ctx = context();
    const response = await route(request(body), ctx);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: code });
    expect(ctx.apns.sent).toHaveLength(0);
  });
});
